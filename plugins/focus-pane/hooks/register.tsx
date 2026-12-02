import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderInput, SessionRateLimit } from 'claude-code'

import type { Focus, Gauge, Step, Countdown, TimerDraft } from '../types'

const PANE = 'focus'
const TITLE = '本題'

// 保存する形を変えたら tag を変える。古い値は読み捨てられる。
const focus = atom({ plugin: 'focus-pane', key: 'focus' } as const, null as Focus | null, { shape: 'focus-1' })
const isThinking = atom({ plugin: 'focus-pane', key: 'isThinking' } as const, false)
const gauges = atom({ plugin: 'focus-pane', key: 'gauges' } as const, [] as Gauge[], { shape: 'gauges-1' })
const timer = atom({ plugin: 'focus-pane', key: 'timer' } as const, null as Countdown | null, { shape: 'timer-1' })
const draft = atom({ plugin: 'focus-pane', key: 'draft' } as const, { label: '', minutes: '25' } as TimerDraft, {
  shape: 'draft-1',
})
const now = atom({ plugin: 'focus-pane', key: 'now' } as const, 0)

const GAUGE_LABELS: Record<string, string> = { five_hour: '5時間', seven_day: '週' }
const MODEL_COLORS: Record<Step['model'], string> = { Haiku: 'green', Sonnet: 'blue', Opus: 'magenta' }

const FOCUS_SCHEMA = {
  type: 'object',
  properties: {
    topic: { type: 'string' },
    steps: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          task: { type: 'string' },
          model: { type: 'string', enum: ['Haiku', 'Sonnet', 'Opus'] },
          why: { type: 'string' },
        },
        required: ['task', 'model', 'why'],
        additionalProperties: false,
      },
    },
  },
  required: ['topic', 'steps'],
  additionalProperties: false,
} as const

const FOCUS_SYSTEM = `あなたは開発セッションの進行役です。会話の抜粋を読み、次の JSON だけを返してください。
{"topic": string, "steps": [{"task": string, "model": "Haiku"|"Sonnet"|"Opus", "why": string}]}
- topic: このセッションでユーザーが最初から一貫して達成したいこと（本題）を、日本語40字以内で。脇道の話題に引きずられないこと。
- steps: 本題を進めるために次にやることを、小さく分けて最大5件。task は日本語30字以内。
- model: その作業に向いていそうなモデル。定型作業・検索・軽い修正は Haiku、ふつうの実装や調査は Sonnet、設計判断・難しいデバッグ・広い影響のある変更は Opus。
- why: そのモデルを選んだ理由を日本語20字以内で。`

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s)

function fmtRemaining(ms: number) {
  const s = Math.max(0, Math.ceil(ms / 1000))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`
}

function fmtReset(iso?: string) {
  if (iso === undefined) return undefined
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return undefined
  return `${d.getMonth() + 1}/${d.getDate()} ${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')} リセット`
}

/** 円形リングの SVG。残りが減るほど弧が短くなる */
function ring(fraction: number, center: string) {
  const r = 42
  const c = 2 * Math.PI * r
  const left = Math.max(0, Math.min(1, fraction))
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="110" height="110">
  <circle cx="50" cy="50" r="${r}" fill="none" stroke="#8884" stroke-width="8"/>
  <circle cx="50" cy="50" r="${r}" fill="none" stroke="#d97757" stroke-width="8" stroke-linecap="round"
    stroke-dasharray="${(c * left).toFixed(2)} ${c.toFixed(2)}" transform="rotate(-90 50 50)"/>
  <text x="50" y="56" text-anchor="middle" font-family="system-ui, sans-serif" font-size="18" fill="#888">${center}</text>
</svg>`
}

function storeGauges($: EngineInterface, limits: SessionRateLimit[]) {
  return update($, gauges, () =>
    limits
      .filter(l => l.kind in GAUGE_LABELS)
      .map(l => ({ kind: l.kind, percentUsed: l.percentUsed, resetsAt: l.resetsAt })),
  )
}

// モジュールの変数は reload でリセットされる。タイマーの残り時間は $.state に残る。
let tick: { cancel: () => void } | undefined
let isAsking = false

/** 動いているタイマーがあれば、毎秒 now を進めて描き直す */
async function startTicking($: EngineInterface) {
  tick?.cancel()
  tick = undefined
  const running = await read($, timer)
  if (running === null) return
  await update($, now, () => Date.now())
  tick = $.clock.every(1000, () => {
    void (async () => {
      const t = await read($, timer)
      const at = await $.clock.now()
      if (t === null) {
        tick?.cancel()
        tick = undefined
        return
      }
      if (at >= t.endsAt) {
        tick?.cancel()
        tick = undefined
        await update($, timer, () => null)
        const label = t.label === '' ? 'タイマー' : t.label
        $.ui.toast(`${label} の時間です`, { timeoutMs: 15000 })
        void $.ui.notify(`${label} の時間です`, { title: 'タイマー' })
        return
      }
      await update($, now, () => at)
    })()
  })
}

/** 会話の最近の流れから、本題と次にやることを AI に書いてもらう */
async function refreshFocus($: EngineInterface) {
  if (isAsking) return
  isAsking = true
  await update($, isThinking, () => true)
  try {
    const msgs = await $.session.messages({ last: 30 })
    if ('deny' in msgs) return
    const firstUser = (await $.session.messages()).find(m => m.role === 'user' && m.text.trim() !== '')
    const excerpt = msgs
      .filter(m => m.text.trim() !== '')
      .map(m => `${m.role === 'user' ? 'ユーザー' : 'Claude'}: ${clip(m.text.trim(), 1200)}`)
      .join('\n\n')
    if (excerpt === '') return
    const prev = await read($, focus)
    const prompt = [
      firstUser ? `セッション最初のユーザー発言:\n${clip(firstUser.text.trim(), 1500)}` : '',
      prev ? `前回の本題: ${prev.topic}` : '',
      `最近の会話:\n${clip(excerpt, 20000)}`,
    ]
      .filter(s => s !== '')
      .join('\n\n')

    const r = await $.model.complete({
      model: 'haiku',
      effort: 'low',
      system: FOCUS_SYSTEM,
      prompt,
      schema: FOCUS_SCHEMA,
      maxTokens: 1024,
    })
    if (!r.isAnswered) return
    const json = r.text.slice(r.text.indexOf('{'), r.text.lastIndexOf('}') + 1)
    const parsed = JSON.parse(json) as { topic?: unknown; steps?: unknown }
    if (typeof parsed.topic !== 'string' || !Array.isArray(parsed.steps)) return
    const steps = (parsed.steps as Step[])
      .filter(s => typeof s?.task === 'string' && ['Haiku', 'Sonnet', 'Opus'].includes(s.model))
      .slice(0, 5)
    const at = await $.clock.now()
    await update($, focus, () => ({ topic: parsed.topic as string, steps, updatedAt: at }))
  } catch {
    // 読めない返事のときは前の表示を残す
  } finally {
    isAsking = false
    await update($, isThinking, () => false)
  }
}

async function startTimer($: EngineInterface) {
  const d = await read($, draft)
  const minutes = Number(d.minutes.replace(/[^\d.]/g, ''))
  if (!Number.isFinite(minutes) || minutes <= 0) {
    $.ui.toast('分数を数字で入れてください')
    return
  }
  const totalMs = Math.round(minutes * 60_000)
  const at = await $.clock.now()
  await update($, timer, () => ({ label: d.label.trim(), endsAt: at + totalMs, totalMs }))
  await startTicking($)
}

async function stopTimer($: EngineInterface) {
  tick?.cancel()
  tick = undefined
  await update($, timer, () => null)
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    await $.command.register({ name: 'topic', description: '本題パネルを開く（引数 refresh で本題を書き直す）' })
    void $.ui.open({ id: PANE, title: TITLE })
    await storeGauges($, (await $.session.usage()).rateLimits)
    await startTicking($)
    return result
  })

  on('command.run', { command: 'topic' }, async ($, e) => {
    await $.ui.open({ id: PANE, title: TITLE })
    if (e.args.trim() === 'refresh') {
      void refreshFocus($)
      return { text: '本題パネルを開き、本題を書き直しています。' }
    }
    return { text: '本題パネルを開きました。' }
  })

  on('session.measure', async ($, e, next) => {
    if (e.changed.includes('rateLimits')) await storeGauges($, e.rateLimits)
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    // サブエージェントのターンは見ない。メインの会話が返事をしたときだけ書き直す
    if (e.agentId === undefined && e.reason === 'answer') void refreshFocus($)
    return result
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e: RenderInput) => {
    const ui = $.ui.resolve(e)
    const { Box, Text, Button, Input, Progress } = ui
    const Svg = 'Svg' in ui ? ui.Svg : undefined

    const f = await read($, focus)
    const thinking = await read($, isThinking)
    const g = await read($, gauges)
    const t = await read($, timer)
    const d = await read($, draft)
    const at = t === null ? 0 : await read($, now)

    const remaining = t === null ? 0 : t.endsAt - at
    const fraction = t === null ? 0 : remaining / t.totalMs

    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          <Box flexDirection="row" justifyContent="space-between">
            <Text bold>本題</Text>
            <Button key="refresh" label={thinking ? '更新中…' : '更新'} dimColor onPress={() => void refreshFocus($)} />
          </Box>
          {f === null ? (
            <Text dimColor>{thinking ? '会話を読んでいます…' : 'Claude が最初に返事をすると、ここに本題が出ます。'}</Text>
          ) : (
            <Text>{f.topic}</Text>
          )}
        </Box>

        {f !== null && f.steps.length > 0 && (
          <Box flexDirection="column">
            <Text bold>次にやること</Text>
            {f.steps.map((s, i) => (
              <Box flexDirection="column">
                <Text>
                  {i + 1}. {s.task}
                </Text>
                <Text dimColor>
                  {'   '}
                  <Text color={MODEL_COLORS[s.model]}>{s.model}</Text> {s.why}
                </Text>
              </Box>
            ))}
          </Box>
        )}

        <Box flexDirection="column">
          <Text bold>タイマー</Text>
          {t !== null ? (
            <Box flexDirection="column">
              {Svg !== undefined ? (
                <Box flexDirection="row" alignItems="center" gap={1}>
                  <Svg source={ring(fraction, fmtRemaining(remaining))} alt={`${t.label} 残り ${fmtRemaining(remaining)}`} width={110} height={110} />
                  <Text>{t.label === '' ? 'タイマー' : t.label}</Text>
                </Box>
              ) : (
                <Text>
                  {t.label === '' ? 'タイマー' : t.label} あと {fmtRemaining(remaining)}
                </Text>
              )}
              <Button key="timer-stop" label="止める" onPress={() => void stopTimer($)} />
            </Box>
          ) : (
            <Box flexDirection="column">
              <Input
                key="timer-label"
                label="ラベル"
                placeholder="洗濯"
                value={d.label}
                submitLabel="開始"
                onInput={v => void update($, draft, prev => ({ ...prev, label: v }))}
                onSubmit={v => void update($, draft, prev => ({ ...prev, label: v })).then(() => startTimer($))}
              />
              <Input
                key="timer-minutes"
                label="分"
                placeholder="25"
                value={d.minutes}
                submitLabel="開始"
                onInput={v => void update($, draft, prev => ({ ...prev, minutes: v }))}
                onSubmit={v => void update($, draft, prev => ({ ...prev, minutes: v })).then(() => startTimer($))}
              />
              <Button key="timer-start" label="開始" variant="primary" onPress={() => void startTimer($)} />
            </Box>
          )}
        </Box>

        <Box flexDirection="column">
          <Text bold>使用量</Text>
          {g.length === 0 ? (
            <Text dimColor>最初の返事のあとに出ます。</Text>
          ) : (
            g.map(one => (
              <Box flexDirection="column">
                <Progress
                  label={GAUGE_LABELS[one.kind] ?? one.kind}
                  value={one.percentUsed}
                  max={100}
                  valueText={`${Math.round(one.percentUsed)}%`}
                  color={one.percentUsed >= 90 ? 'red' : one.percentUsed >= 70 ? 'yellow' : undefined}
                />
                {fmtReset(one.resetsAt) !== undefined && <Text dimColor>{fmtReset(one.resetsAt)}</Text>}
              </Box>
            ))
          )}
        </Box>
      </Box>
    )
  })
}
