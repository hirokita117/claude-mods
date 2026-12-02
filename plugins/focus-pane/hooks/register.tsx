import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderChildren, RenderInput } from 'claude-code'

import type { Focus, Step, Todo } from '../types'

const PANE = 'focus'
const TITLE = '本題'
const STORE_KEY = 'todos'

// 保存する形を変えたら tag を変える。古い値は読み捨てられる。
const focus = atom({ plugin: 'focus-pane', key: 'focus' } as const, null as Focus | null, { shape: 'focus-2' })
const isThinking = atom({ plugin: 'focus-pane', key: 'isThinking' } as const, false)
const todos = atom({ plugin: 'focus-pane', key: 'todos' } as const, [] as Todo[], { shape: 'todos-1' })
const todoDraft = atom({ plugin: 'focus-pane', key: 'todoDraft' } as const, '')

// デジタル庁デザインシステムの色（ライト・ダークどちらの背景でも読める段を選ぶ）
const DA = {
  key: '#3460FB', // Blue-600: アクセント
  border: '#949497', // Solid Gray-420: 区切り線
  haiku: '#259D63', // Green-600
  sonnet: '#3460FB', // Blue-600
  opus: '#8843E1', // Purple-600
}
const MODEL_COLORS: Record<Step['model'], string> = { Haiku: DA.haiku, Sonnet: DA.sonnet, Opus: DA.opus }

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
          prompt: { type: 'string' },
          model: { type: 'string', enum: ['Haiku', 'Sonnet', 'Opus'] },
          why: { type: 'string' },
        },
        required: ['task', 'prompt', 'model', 'why'],
        additionalProperties: false,
      },
    },
  },
  required: ['topic', 'steps'],
  additionalProperties: false,
} as const

const FOCUS_SYSTEM = `あなたは開発セッションの進行役です。会話の抜粋を読み、次の JSON だけを返してください。
{"topic": string, "steps": [{"task": string, "prompt": string, "model": "Haiku"|"Sonnet"|"Opus", "why": string}]}
- topic: このセッションでユーザーが最初から一貫して達成したいこと（本題）を、日本語40字以内で。脇道の話題に引きずられないこと。
- steps: 本題を進めるために次にやることを、小さく分けて最大5件。task は日本語30字以内の見出し。
- prompt: その作業を Claude Code に頼むとき、そのまま貼って送れる指示文。日本語120字以内。対象のファイル名や機能名など、会話に出た具体的な名前を入れ、何をすれば終わりかが分かるように書く。「〜してください」で終える。
- model: その作業に向いていそうなモデル。定型作業・検索・軽い修正は Haiku、ふつうの実装や調査は Sonnet、設計判断・難しいデバッグ・広い影響のある変更は Opus。
- why: そのモデルを選んだ理由を日本語20字以内で。`

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s)

let isAsking = false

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
      .filter(
        s => typeof s?.task === 'string' && typeof s?.prompt === 'string' && ['Haiku', 'Sonnet', 'Opus'].includes(s.model),
      )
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

// ---- ToDo: モデルは呼ばない。~/.claude/claude-mods/todos.json に保存し、セッション間で共有する ----

function isTodoList(v: unknown): v is Todo[] {
  return (
    Array.isArray(v) &&
    v.every(t => typeof t?.id === 'string' && typeof t?.text === 'string' && typeof t?.isDone === 'boolean')
  )
}

async function todoPath($: EngineInterface) {
  const home = await $.env.get('HOME')
  if (home === undefined || home === '') throw new Error('HOME が分かりません')
  return `${home}/.claude/claude-mods/todos.json`
}

/** ファイルを読む。無ければ、0.2.0 が $.store に置いた分を引き継ぐ */
async function readTodoFile($: EngineInterface): Promise<Todo[] | undefined> {
  const path = await todoPath($)
  if (await $.fs.exists(path)) {
    const parsed: unknown = JSON.parse(await $.fs.read(path))
    return isTodoList(parsed) ? parsed : undefined
  }
  const legacy = await $.store.get(STORE_KEY).catch(() => undefined)
  return isTodoList(legacy) ? legacy : []
}

async function writeTodoFile($: EngineInterface, list: Todo[]) {
  await $.fs.write(await todoPath($), `${JSON.stringify(list, null, 2)}\n`)
}

async function loadTodos($: EngineInterface) {
  try {
    const saved = await readTodoFile($)
    if (saved !== undefined) await update($, todos, () => saved)
  } catch {
    // 読めなければ今の表示のまま
  }
}

/** ほかのセッションや手での編集を取りこぼさないよう、ファイルを読み直してから変更して書く */
async function changeTodos($: EngineInterface, fn: (prev: Todo[]) => Todo[]) {
  await loadTodos($)
  await update($, todos, fn)
  try {
    await writeTodoFile($, await read($, todos))
  } catch (err) {
    $.ui.toast(`ToDo を保存できませんでした: ${err instanceof Error ? err.message : String(err)}`)
  }
}

async function addTodo($: EngineInterface, raw: string) {
  const text = raw.trim()
  if (text === '') return
  const at = Date.now()
  const id = `${at.toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  await changeTodos($, prev => [...prev, { id, text, isDone: false, createdAt: at }])
  await update($, todoDraft, () => '')
}

async function copyPrompt($: EngineInterface, text: string, surface: RenderInput['surface']) {
  const r = await $.ui.copy({ text, surface })
  $.ui.toast(r.isCopied ? 'プロンプトをコピーしました' : 'コピーできませんでした')
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    await $.command.register({ name: 'topic', description: '本題パネルを開く（引数 refresh で本題を書き直す）' })
    await loadTodos($)
    void $.ui.open({ id: PANE, title: TITLE })
    return result
  })

  on('command.run', { command: 'topic' }, async ($, e) => {
    await $.ui.open({ id: PANE, title: TITLE })
    await loadTodos($)
    if (e.args.trim() === 'refresh') {
      void refreshFocus($)
      return { text: '本題パネルを開き、本題を書き直しています。' }
    }
    return { text: '本題パネルを開きました。' }
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    // サブエージェントのターンは見ない。メインの会話が返事をしたときだけ書き直す
    if (e.agentId === undefined && e.reason === 'answer') void refreshFocus($)
    return result
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e: RenderInput) => {
    const { Box, Text, Button, Input } = $.ui.resolve(e)

    const f = await read($, focus)
    const thinking = await read($, isThinking)
    const list = await read($, todos)
    const draftText = await read($, todoDraft)

    const doneCount = list.filter(t => t.isDone).length
    const ordered = [...list.filter(t => !t.isDone), ...list.filter(t => t.isDone)]

    /** 見出し: 左に青い縦線、右に操作 */
    const heading = (key: string, text: string, side?: RenderChildren) => (
      <Box key={key} flexDirection="row" justifyContent="space-between" alignItems="center">
        <Box flexDirection="row" gap={1} alignItems="center">
          <Text color={DA.key} bold>
            ▍
          </Text>
          <Text size="heading" weight="bold">
            {text}
          </Text>
        </Box>
        {side}
      </Box>
    )

    return (
      <Box flexDirection="column" gap={2} paddingX={1} paddingY={1}>
        {/* 本題 */}
        <Box flexDirection="column" gap={1}>
          {heading(
            'h-topic',
            '本題',
            <Button key="refresh" label={thinking ? '更新中…' : '更新'} dimColor onPress={() => void refreshFocus($)} />,
          )}
          <Box borderStyle="round" borderColor={DA.border} paddingX={2} paddingY={1}>
            {f === null ? (
              <Text color="subtle">{thinking ? '会話を読んでいます…' : 'Claude が最初に返事をすると、ここに本題が出ます。'}</Text>
            ) : (
              <Text weight="medium">{f.topic}</Text>
            )}
          </Box>
        </Box>

        {/* 次にやること */}
        {f !== null && f.steps.length > 0 && (
          <Box flexDirection="column" gap={1}>
            {heading('h-steps', '次にやること')}
            {f.steps.map((s, i) => (
              <Box
                key={`step-${i}`}
                flexDirection="column"
                gap={1}
                borderStyle="round"
                borderColor={DA.border}
                paddingX={2}
                paddingY={1}
              >
                <Box flexDirection="row" justifyContent="space-between" alignItems="center" gap={1}>
                  <Box flexDirection="row" gap={1} flexShrink={1}>
                    <Text color="subtle" tabular>
                      {i + 1}.
                    </Text>
                    <Text weight="semibold">{s.task}</Text>
                  </Box>
                  <Button
                    key={`copy-${i}`}
                    label="コピー"
                    variant="secondary"
                    onPress={press => void copyPrompt($, s.prompt, press.surface)}
                  />
                </Box>
                <Text size="footnote" mono>
                  {s.prompt}
                </Text>
                <Text size="footnote" color="subtle">
                  <Text color={MODEL_COLORS[s.model]} weight="semibold">
                    {s.model}
                  </Text>
                  {'  '}
                  {s.why}
                </Text>
              </Box>
            ))}
          </Box>
        )}

        {/* ToDo */}
        <Box flexDirection="column" gap={1}>
          {heading(
            'h-todo',
            'ToDo',
            list.length > 0 ? (
              <Text size="footnote" color="subtle" tabular>
                完了 {doneCount} / {list.length}
              </Text>
            ) : undefined,
          )}
          <Input
            key="todo-input"
            label="やることを追加"
            placeholder="例: README を更新する"
            value={draftText}
            submitLabel="追加"
            onInput={v => void update($, todoDraft, () => v)}
            onSubmit={v => void addTodo($, v)}
          />
          {list.length === 0 ? (
            <Text size="footnote" color="subtle">
              まだありません。上の欄に入力して Enter で追加します。
            </Text>
          ) : (
            <Box flexDirection="column">
              {ordered.map(t => (
                <Box key={`row-${t.id}`} flexDirection="row" justifyContent="space-between" alignItems="center" gap={1}>
                  <Button
                    key={`todo-${t.id}`}
                    plain
                    label={`${t.isDone ? '☑' : '☐'} ${t.text}`}
                    dimColor={t.isDone}
                    onPress={() =>
                      void changeTodos($, prev => prev.map(x => (x.id === t.id ? { ...x, isDone: !x.isDone } : x)))
                    }
                  />
                  <Button
                    key={`del-${t.id}`}
                    plain
                    dimColor
                    label="削除"
                    onPress={() => void changeTodos($, prev => prev.filter(x => x.id !== t.id))}
                  />
                </Box>
              ))}
            </Box>
          )}
          {doneCount > 0 && (
            <Button
              key="todo-clear"
              label="完了したものを片付ける"
              variant="secondary"
              onPress={() => void changeTodos($, prev => prev.filter(x => !x.isDone))}
            />
          )}
        </Box>
      </Box>
    )
  })
}
