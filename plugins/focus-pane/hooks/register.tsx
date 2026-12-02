import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderChildren, RenderInput } from 'claude-code'

import type { Action, Focus, Milestone, Step, Todo } from '../types'

const PANE = 'focus'
const TITLE = '本題'
const STORE_KEY = 'todos'

// 保存する形を変えたら tag を変える。古い値は読み捨てられる。
const focus = atom({ plugin: 'focus-pane', key: 'focus' } as const, null as Focus | null, { shape: 'focus-3' })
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

const MAX_ITEMS = 3
const MAX_HISTORY = 6

const FOCUS_SCHEMA = {
  type: 'object',
  properties: {
    topic: { type: 'string' },
    summary: { type: 'string' },
    history: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          label: { type: 'string' },
          kind: { type: 'string', enum: ['done', 'decision', 'now'] },
        },
        required: ['label', 'kind'],
        additionalProperties: false,
      },
    },
    actions: {
      type: 'array',
      items: {
        type: 'object',
        properties: { action: { type: 'string' }, why: { type: 'string' } },
        required: ['action', 'why'],
        additionalProperties: false,
      },
    },
    prompts: {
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
  required: ['topic', 'summary', 'history', 'actions', 'prompts'],
  additionalProperties: false,
} as const

const FOCUS_SYSTEM = `あなたは開発セッションの進行役です。会話の抜粋を読み、次の JSON だけを返してください。
{"topic": string, "summary": string, "history": [{"label": string, "kind": "done"|"decision"|"now"}], "actions": [{"action": string, "why": string}], "prompts": [{"task": string, "prompt": string, "model": "Haiku"|"Sonnet"|"Opus", "why": string}]}
- topic: このセッションでユーザーが最初から一貫して達成したいこと（本題）を、日本語40字以内で。脇道の話題に引きずられないこと。
- summary: これまでの流れを日本語120字以内の文章で。何を作り、何を決め、いまどこにいるか。
- history: これまでの流れを、古い順に最大${MAX_HISTORY}コマ。label は日本語16字以内。kind は、済んだ作業が done、方針を決めたことが decision、いま取り組んでいることが now（最後の1コマだけ）。
- actions: 会話を踏まえて、ユーザー自身が次にとるべき行動を最大${MAX_ITEMS}件。Claude への指示文ではなく、GitHub の Issue を作る、PR のレビューを頼む、チームに共有する、動作を自分の手で確かめる、といった行動。action は日本語30字以内、why はその理由を日本語30字以内。
- prompts: 本題を進めるために、次に Claude Code へ送るとよいやり取りの候補を最大${MAX_ITEMS}件。task は日本語30字以内の見出し。
- prompt: その作業を Claude Code に頼むとき、そのまま貼って送れる指示文。日本語120字以内。対象のファイル名や機能名など、会話に出た具体的な名前を入れ、何をすれば終わりかが分かるように書く。「〜してください」で終える。
- model: その作業に向いていそうなモデル。定型作業・検索・軽い修正は Haiku、ふつうの実装や調査は Sonnet、設計判断・難しいデバッグ・広い影響のある変更は Opus。
- why: そのモデルを選んだ理由を日本語20字以内で。`

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s)
const isStr = (v: unknown): v is string => typeof v === 'string'

/** AI の返事を、表示できる形だけに絞る */
function parseFocus(text: string, at: number): Focus | undefined {
  const parsed = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)) as Record<string, unknown>
  if (!isStr(parsed.topic)) return undefined
  const arr = (v: unknown) => (Array.isArray(v) ? (v as Record<string, unknown>[]) : [])
  return {
    topic: parsed.topic,
    summary: isStr(parsed.summary) ? parsed.summary : '',
    history: arr(parsed.history)
      .filter(m => isStr(m?.label) && ['done', 'decision', 'now'].includes(m.kind as string))
      .slice(-MAX_HISTORY) as Milestone[],
    actions: arr(parsed.actions)
      .filter(a => isStr(a?.action) && isStr(a.why))
      .slice(0, MAX_ITEMS) as Action[],
    prompts: arr(parsed.prompts)
      .filter(s => isStr(s?.task) && isStr(s.prompt) && ['Haiku', 'Sonnet', 'Opus'].includes(s.model as string))
      .slice(0, MAX_ITEMS) as Step[],
    updatedAt: at,
  }
}

let isAsking = false

/** 会話の最近の流れから、本題・これまでの流れ・次にやること・次のやり取り候補を AI に書いてもらう */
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
      prev && prev.history.length > 0 ? `前回までの流れ: ${prev.history.map(m => m.label).join(' → ')}` : '',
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
      maxTokens: 2048,
    })
    if (!r.isAnswered) return
    const next = parseFocus(r.text, await $.clock.now())
    if (next !== undefined) await update($, focus, () => next)
  } catch {
    // 読めない返事のときは前の表示を残す
  } finally {
    isAsking = false
    await update($, isThinking, () => false)
  }
}

// ---- これまでの流れの図: Mermaid は描けないので、SVG を自分で組む ----

const FLOW = {
  width: 280,
  boxH: 44,
  gap: 20,
  lineWidth: 16, // 全角で何文字ぶんまで1行に置くか
  // 図は画像として描かれ、テーマに合わせられない。明暗どちらの背景でも読める塗りにする
  done: { fill: '#E8F1FE', stroke: '#3460FB', text: '#1A1A1A' }, // Blue-50 / Blue-600
  decision: { fill: '#FFF5C2', stroke: '#B78F00', text: '#1A1A1A' }, // Yellow-100 / Yellow-700
  now: { fill: '#0017C1', stroke: '#0017C1', text: '#FFFFFF' }, // Blue-900
  arrow: '#949497',
}
const KIND_MARK: Record<Milestone['kind'], string> = { done: '✓', decision: '◆', now: '▶' }
const KIND_NAME: Record<Milestone['kind'], string> = { done: '済', decision: '決定', now: 'いま' }

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** 全角1・半角0.55 として幅を数え、2行までに折り返す */
function wrap(label: string) {
  const w = (c: string) => (c.charCodeAt(0) < 0x2000 ? 0.55 : 1)
  const lines: string[] = []
  let line = ''
  let used = 0
  for (const c of label) {
    if (used + w(c) > FLOW.lineWidth) {
      lines.push(line)
      if (lines.length === 2) break
      line = ''
      used = 0
    }
    line += c
    used += w(c)
  }
  if (lines.length < 2) lines.push(line)
  else lines[1] = `${lines[1]!.slice(0, -1)}…`
  return lines.filter(l => l !== '')
}

/** 上から下へ流れる縦のフロー図 */
function flowSvg(history: Milestone[]) {
  const { width, boxH, gap } = FLOW
  const height = history.length * boxH + (history.length - 1) * gap + 4
  const parts = history.map((m, i) => {
    const y = 2 + i * (boxH + gap)
    const c = FLOW[m.kind]
    const lines = wrap(m.label)
    const textY = y + boxH / 2 - (lines.length - 1) * 8 + 5
    const shape =
      m.kind === 'decision'
        ? `<rect x="12" y="${y}" width="${width - 24}" height="${boxH}" rx="22" fill="${c.fill}" stroke="${c.stroke}" stroke-width="1.5"/>`
        : `<rect x="12" y="${y}" width="${width - 24}" height="${boxH}" rx="8" fill="${c.fill}" stroke="${c.stroke}" stroke-width="1.5"/>`
    const mark = `<text x="30" y="${y + boxH / 2 + 5}" font-size="13" fill="${c.stroke === c.fill ? c.text : c.stroke}" text-anchor="middle">${KIND_MARK[m.kind]}</text>`
    const text = lines
      .map((l, j) => `<text x="${width / 2 + 8}" y="${textY + j * 16}" font-size="12.5" fill="${c.text}" text-anchor="middle">${esc(l)}</text>`)
      .join('')
    const arrow =
      i < history.length - 1
        ? `<line x1="${width / 2}" y1="${y + boxH + 2}" x2="${width / 2}" y2="${y + boxH + gap - 6}" stroke="${FLOW.arrow}" stroke-width="1.5"/><path d="M${width / 2 - 4} ${y + boxH + gap - 8} L${width / 2} ${y + boxH + gap - 2} L${width / 2 + 4} ${y + boxH + gap - 8} Z" fill="${FLOW.arrow}"/>`
        : ''
    return shape + mark + text + arrow
  })
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" font-family="'Noto Sans JP', 'Hiragino Sans', system-ui, sans-serif">${parts.join('')}</svg>`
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
    const ui = $.ui.resolve(e)
    const { Box, Text, Button, Input } = ui
    // ターミナルの表は Svg を持たない。表に名前が残っていても描けないので、画面の種類で分ける
    const Svg = e.surface !== 'terminal' && 'Svg' in ui ? ui.Svg : undefined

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

        {/* これまでの流れ */}
        {f !== null && (f.summary !== '' || f.history.length > 0) && (
          <Box flexDirection="column" gap={1}>
            {heading('h-history', 'これまでの流れ')}
            {f.summary !== '' && <Text>{f.summary}</Text>}
            {f.history.length > 0 &&
              (Svg !== undefined ? (
                <Svg
                  source={flowSvg(f.history)}
                  alt={f.history.map(m => `${KIND_NAME[m.kind]}: ${m.label}`).join(' → ')}
                />
              ) : (
                <Box flexDirection="column">
                  {f.history.map((m, i) => (
                    <Box key={`hist-${i}`} flexDirection="column">
                      <Text
                        color={m.kind === 'now' ? DA.key : m.kind === 'decision' ? 'warning' : undefined}
                        weight={m.kind === 'now' ? 'bold' : undefined}
                      >
                        {`${KIND_MARK[m.kind]} ${m.label}`}
                      </Text>
                      {i < f.history.length - 1 && <Text color="subtle">│</Text>}
                    </Box>
                  ))}
                </Box>
              ))}
          </Box>
        )}

        {/* 次にやること: 人がとる行動 */}
        {f !== null && f.actions.length > 0 && (
          <Box flexDirection="column" gap={1}>
            {heading('h-actions', '次にやること')}
            {f.actions.map((a, i) => (
              <Box key={`act-${i}`} flexDirection="row" gap={1}>
                <Text color={DA.key} weight="bold" tabular>
                  {i + 1}.
                </Text>
                <Box flexDirection="column" flexShrink={1}>
                  <Text weight="semibold">{a.action}</Text>
                  <Text size="footnote" color="subtle">
                    {a.why}
                  </Text>
                </Box>
              </Box>
            ))}
          </Box>
        )}

        {/* 次のやり取り候補: Claude に送るプロンプト */}
        {f !== null && f.prompts.length > 0 && (
          <Box flexDirection="column" gap={1}>
            {heading('h-prompts', '次のやり取り候補')}
            {f.prompts.map((s, i) => (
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
