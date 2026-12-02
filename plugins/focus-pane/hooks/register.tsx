import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderChildren, RenderInput } from 'claude-code'

import type { Action, Busy, Focus, History, Milestone, Prompts, Step, Todo } from '../types'

const PANE = 'focus'
const TITLE = '本題'
const STORE_KEY = 'todos'

// 保存する形を変えたら tag を変える。古い値は読み捨てられる。
const focus = atom({ plugin: 'focus-pane', key: 'focus' } as const, null as Focus | null, { shape: 'focus-5' })
const history = atom({ plugin: 'focus-pane', key: 'history' } as const, null as History | null, { shape: 'history-1' })
const prompts = atom({ plugin: 'focus-pane', key: 'prompts' } as const, null as Prompts | null, { shape: 'prompts-1' })
const busy = atom(
  { plugin: 'focus-pane', key: 'busy' } as const,
  { focus: false, history: false, prompts: false } as Busy,
  { shape: 'busy-1' },
)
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
const MAX_MILESTONES = 8

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s)
const isStr = (v: unknown): v is string => typeof v === 'string'
const arr = (v: unknown) => (Array.isArray(v) ? (v as Record<string, unknown>[]) : [])

// ---- AI に書いてもらう部分 ----

/** 会話の抜粋。最初のユーザー発言と、最近の流れ */
async function excerpt($: EngineInterface, last: number, budget: number) {
  const msgs = await $.session.messages({ last })
  if ('deny' in msgs) return undefined
  const firstUser = (await $.session.messages()).find(m => m.role === 'user' && m.text.trim() !== '')
  const body = msgs
    .filter(m => m.text.trim() !== '')
    .map(m => `${m.role === 'user' ? 'ユーザー' : 'Claude'}: ${clip(m.text.trim(), 1500)}`)
    .join('\n\n')
  if (body === '') return undefined
  return [
    firstUser ? `セッション最初のユーザー発言:\n${clip(firstUser.text.trim(), 1500)}` : '',
    `最近の会話:\n${clip(body, budget)}`,
  ]
    .filter(s => s !== '')
    .join('\n\n')
}

/** Haiku に JSON で答えてもらう。読めなければ undefined */
async function ask(
  $: EngineInterface,
  system: string,
  schema: Record<string, unknown>,
  prompt: string,
  maxTokens: number,
): Promise<Record<string, unknown> | undefined> {
  const r = await $.model.complete({ model: 'haiku', effort: 'low', system, prompt, schema, maxTokens })
  if (!r.isAnswered) return undefined
  return JSON.parse(r.text.slice(r.text.indexOf('{'), r.text.lastIndexOf('}') + 1)) as Record<string, unknown>
}

/** 同じ種類の書き直しを重ねないための印。モジュールの変数なので reload で消えるが、busy は $.state に残る */
const running = new Set<keyof Busy>()

async function withBusy($: EngineInterface, kind: keyof Busy, work: () => Promise<void>) {
  if (running.has(kind)) return
  running.add(kind)
  await update($, busy, b => ({ ...b, [kind]: true }))
  try {
    await work()
  } catch {
    // 読めない返事のときは前の表示を残す
  } finally {
    running.delete(kind)
    await update($, busy, b => ({ ...b, [kind]: false }))
  }
}

// 毎回: 本題と次にやること。短く、軽く。

const FOCUS_SCHEMA = {
  type: 'object',
  properties: {
    topic: { type: 'string' },
    summary: { type: 'string' },
    actions: {
      type: 'array',
      items: {
        type: 'object',
        properties: { action: { type: 'string' }, why: { type: 'string' } },
        required: ['action', 'why'],
        additionalProperties: false,
      },
    },
  },
  required: ['topic', 'summary', 'actions'],
  additionalProperties: false,
} as const

const FOCUS_SYSTEM = `あなたは開発セッションの進行役です。会話の抜粋を読み、次の JSON だけを返してください。
{"topic": string, "summary": string, "actions": [{"action": string, "why": string}]}
- topic: このセッションでユーザーが最初から一貫して達成したいこと（本題）を、日本語40字以内で。脇道の話題に引きずられないこと。
- summary: これまでの流れの要約を日本語120字以内の文章で。何を作り、何を決め、いまどこにいるか。
- actions: 会話を踏まえて、ユーザー自身が次にとるべき行動を最大${MAX_ITEMS}件。Claude への指示文ではなく、GitHub の Issue を作る、PR のレビューを頼む、チームに共有する、動作を自分の手で確かめる、といった行動。action は日本語30字以内、why はその理由を日本語30字以内。`

async function refreshFocus($: EngineInterface) {
  await withBusy($, 'focus', async () => {
    const text = await excerpt($, 20, 12000)
    if (text === undefined) return
    const prev = await read($, focus)
    const parsed = await ask($, FOCUS_SYSTEM, FOCUS_SCHEMA, [prev ? `前回の本題: ${prev.topic}` : '', text].join('\n\n'), 768)
    if (parsed === undefined || !isStr(parsed.topic)) return
    const actions = arr(parsed.actions)
      .filter(a => isStr(a?.action) && isStr(a.why))
      .slice(0, MAX_ITEMS) as Action[]
    const at = Date.now()
    const summary = isStr(parsed.summary) ? parsed.summary : ''
    await update($, focus, () => ({ topic: parsed.topic as string, summary, actions, updatedAt: at }))
  })
}

// ボタン: これまでの流れ。詳しめの文章と、図にするコマ。

const HISTORY_SCHEMA = {
  type: 'object',
  properties: {
    paragraphs: { type: 'array', items: { type: 'string' } },
    milestones: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          label: { type: 'string' },
          detail: { type: 'string' },
          kind: { type: 'string', enum: ['done', 'decision', 'now'] },
        },
        required: ['label', 'detail', 'kind'],
        additionalProperties: false,
      },
    },
  },
  required: ['paragraphs', 'milestones'],
  additionalProperties: false,
} as const

const HISTORY_SYSTEM = `あなたは開発セッションの記録係です。会話の抜粋を読み、これまでの流れを次の JSON だけで返してください。
{"paragraphs": string[], "milestones": [{"label": string, "detail": string, "kind": "done"|"decision"|"now"}]}
- paragraphs: これまでの流れを、あとから読み返した人が経緯を追えるように、日本語の文章で2〜4段落。1段落150字以内。何を頼まれ、何を作り・変え、どんな理由で何を決め、何が未解決で、いまどこにいるかを、会話に出た具体的なファイル名・機能名・数字を使って書く。推測で事実を足さない。
- milestones: 流れを古い順に最大${MAX_MILESTONES}コマ。label は日本語16字以内の見出し、detail はそのコマの中身を日本語50字以内で。kind は、済んだ作業が done、方針を決めたことが decision、いま取り組んでいることが now（最後の1コマだけ）。`

async function writeHistory($: EngineInterface) {
  await withBusy($, 'history', async () => {
    const text = await excerpt($, 60, 40000)
    if (text === undefined) {
      $.ui.toast('まだ会話がありません')
      return
    }
    const topic = (await read($, focus))?.topic
    const parsed = await ask($, HISTORY_SYSTEM, HISTORY_SCHEMA, [topic ? `本題: ${topic}` : '', text].join('\n\n'), 3000)
    if (parsed === undefined) return
    const paragraphs = (Array.isArray(parsed.paragraphs) ? parsed.paragraphs : []).filter(isStr).slice(0, 4)
    const milestones = arr(parsed.milestones)
      .filter(m => isStr(m?.label) && isStr(m.detail) && ['done', 'decision', 'now'].includes(m.kind as string))
      .slice(-MAX_MILESTONES) as Milestone[]
    const at = Date.now()
    const prevUrl = (await read($, history))?.artifactUrl
    const next: History = { paragraphs, milestones, updatedAt: at, artifactUrl: prevUrl }
    await update($, history, () => next)
    const url = await publishHistory($, next, topic)
    if (url !== undefined) await update($, history, h => (h === null ? h : { ...h, artifactUrl: url }))
  })
}

// ボタン: 次のやり取り候補。

const PROMPTS_SCHEMA = {
  type: 'object',
  properties: {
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
  required: ['prompts'],
  additionalProperties: false,
} as const

const PROMPTS_SYSTEM = `あなたは開発セッションの進行役です。会話の抜粋を読み、次の JSON だけを返してください。
{"prompts": [{"task": string, "prompt": string, "model": "Haiku"|"Sonnet"|"Opus", "why": string}]}
- prompts: 本題を進めるために、次に Claude Code へ送るとよいやり取りの候補を最大${MAX_ITEMS}件。task は日本語30字以内の見出し。
- prompt: その作業を Claude Code に頼むとき、そのまま貼って送れる指示文。日本語120字以内。対象のファイル名や機能名など、会話に出た具体的な名前を入れ、何をすれば終わりかが分かるように書く。「〜してください」で終える。
- model: その作業に向いていそうなモデル。定型作業・検索・軽い修正は Haiku、ふつうの実装や調査は Sonnet、設計判断・難しいデバッグ・広い影響のある変更は Opus。
- why: そのモデルを選んだ理由を日本語20字以内で。`

async function writePrompts($: EngineInterface) {
  await withBusy($, 'prompts', async () => {
    const text = await excerpt($, 30, 20000)
    if (text === undefined) {
      $.ui.toast('まだ会話がありません')
      return
    }
    const topic = (await read($, focus))?.topic
    const parsed = await ask($, PROMPTS_SYSTEM, PROMPTS_SCHEMA, [topic ? `本題: ${topic}` : '', text].join('\n\n'), 1024)
    if (parsed === undefined) return
    const items = arr(parsed.prompts)
      .filter(s => isStr(s?.task) && isStr(s.prompt) && ['Haiku', 'Sonnet', 'Opus'].includes(s.model as string))
      .slice(0, MAX_ITEMS) as Step[]
    const at = Date.now()
    await update($, prompts, () => ({ items, updatedAt: at }))
  })
}

// ---- これまでの流れのアーティファクト ----

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')

const KIND_MARK: Record<Milestone['kind'], string> = { done: '✓', decision: '◆', now: '▶' }
const KIND_NAME: Record<Milestone['kind'], string> = { done: '済', decision: '決定', now: 'いま' }

function fmtTime(ms: number) {
  const d = new Date(ms)
  return `${d.getMonth() + 1}/${d.getDate()} ${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** デジタル庁デザインシステムの色・文字・余白に合わせた、1枚の HTML */
function historyHtml(h: History, topic: string | undefined) {
  const nodes = h.milestones
    .map(
      m => `<li class="node ${m.kind}">
  <span class="badge">${KIND_MARK[m.kind]} ${KIND_NAME[m.kind]}</span>
  <p class="label">${esc(m.label)}</p>
  <p class="detail">${esc(m.detail)}</p>
</li>`,
    )
    .join('\n')
  const paras = h.paragraphs.map(p => `<p>${esc(p)}</p>`).join('\n')
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>これまでの流れ</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Noto+Sans+JP:wght@400;700&display=swap">
<style>
:root {
  --bg: #FFFFFF; --surface: #F8F8FB; --text: #1A1A1A; --muted: #626264; --border: #D8D8DB; --key: #0017C1;
  --done-bg: #E8F1FE; --done-line: #3460FB; --dec-bg: #FFF5C2; --dec-line: #B78F00; --now-bg: #0017C1; --now-text: #FFFFFF;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --bg: #1A1A1C; --surface: #262628; --text: #F2F2F2; --muted: #B4B4B7; --border: #4D4D50; --key: #9DB7F9;
    --done-bg: #1B2A5C; --done-line: #7096F8; --dec-bg: #3D3300; --dec-line: #FFD43D; --now-bg: #3460FB; --now-text: #FFFFFF;
  }
}
:root[data-theme="dark"] {
  --bg: #1A1A1C; --surface: #262628; --text: #F2F2F2; --muted: #B4B4B7; --border: #4D4D50; --key: #9DB7F9;
  --done-bg: #1B2A5C; --done-line: #7096F8; --dec-bg: #3D3300; --dec-line: #FFD43D; --now-bg: #3460FB; --now-text: #FFFFFF;
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text);
  font-family: 'Noto Sans JP', 'Hiragino Sans', system-ui, sans-serif; font-size: 16px; line-height: 1.7; }
main { max-width: 720px; margin: 0 auto; padding: 40px 16px 64px; }
h1 { font-size: 28px; line-height: 1.5; margin: 0 0 8px; }
h2 { font-size: 20px; line-height: 1.5; margin: 40px 0 16px; padding-left: 12px; border-left: 4px solid var(--key); }
.meta { color: var(--muted); font-size: 14px; margin: 0; }
.topic { margin: 24px 0 0; padding: 16px 24px; background: var(--surface); border: 1px solid var(--border); border-radius: 8px; }
.topic b { display: block; color: var(--muted); font-size: 14px; font-weight: 400; }
.story p { margin: 0 0 16px; }
.flow { list-style: none; margin: 0; padding: 0; }
.node { position: relative; margin: 0 0 40px; padding: 16px 24px; border: 2px solid; border-radius: 8px; }
.node:last-child { margin-bottom: 0; }
.node:not(:last-child)::after { content: '↓'; position: absolute; left: 50%; bottom: -36px; transform: translateX(-50%);
  color: var(--muted); font-size: 20px; line-height: 1.5; }
.node.done { background: var(--done-bg); border-color: var(--done-line); }
.node.decision { background: var(--dec-bg); border-color: var(--dec-line); border-radius: 32px; }
.node.now { background: var(--now-bg); border-color: var(--now-bg); color: var(--now-text); }
.badge { font-size: 14px; font-weight: 700; }
.node.done .badge { color: var(--done-line); }
.node.decision .badge { color: var(--dec-line); }
.label { margin: 4px 0 0; font-size: 18px; font-weight: 700; line-height: 1.5; }
.detail { margin: 4px 0 0; font-size: 15px; }
.node.done .detail, .node.decision .detail { color: var(--muted); }
</style>
</head>
<body>
<main>
<h1>これまでの流れ</h1>
<p class="meta">${esc(fmtTime(h.updatedAt))} 時点</p>
${topic ? `<div class="topic"><b>本題</b>${esc(topic)}</div>` : ''}
<h2>流れ</h2>
<ol class="flow">
${nodes}
</ol>
<h2>くわしく</h2>
<div class="story">
${paras}
</div>
</main>
</body>
</html>
`
}

const ARTIFACT_URL = /https:\/\/claude\.ai\/[^\s"'\\)<>\]]*artifact[^\s"'\\)<>\]]*/

/** HTML をスクラッチパッドに書き、Artifact ツールで公開する。使えない画面や失敗のときは undefined */
async function publishHistory($: EngineInterface, h: History, topic: string | undefined) {
  try {
    if (!(await $.tool.list()).some(t => t.name === 'Artifact')) return undefined
    const scratch = (await $.session.info()).scratchpadDir
    if (scratch === undefined) return undefined
    const path = `${scratch}/focus-pane/flow.html`
    await $.fs.write(path, historyHtml(h, topic))
    const description = topic ? `本題「${clip(topic, 40)}」のこれまでの流れ` : 'このセッションのこれまでの流れ'
    const publish = async (extra: { url: string } | { icon: string }) => {
      const r = await $.tool.call({ tool: 'Artifact', action: 'publish', file_path: path, description, ...extra })
      if ('deny' in r && r.deny !== undefined) return undefined
      // リンクは、ツールの記録・モデル向けの文・内容ブロックのどこかに書かれている
      return JSON.stringify([r.text, r.result, r.content]).match(ARTIFACT_URL)?.[0]
    }
    // 一度公開したものは同じリンクのまま描き直す。断られたら新しく出す
    let url = h.artifactUrl !== undefined ? await publish({ url: h.artifactUrl }) : undefined
    url ??= await publish({ icon: 'map' })
    if (url === undefined) $.ui.toast('アーティファクトを公開できませんでした')
    return url
  } catch {
    $.ui.toast('アーティファクトを公開できませんでした')
    return undefined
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
    // サブエージェントのターンは見ない。メインの会話が返事をしたときだけ、軽い本題だけ書き直す
    if (e.agentId === undefined && e.reason === 'answer') void refreshFocus($)
    return result
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e: RenderInput) => {
    const { Box, Text, Button, Input, Link } = $.ui.resolve(e)

    const f = await read($, focus)
    const hist = await read($, history)
    const ps = await read($, prompts)
    const b = await read($, busy)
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
    const runLabel = (isBusy: boolean, hasValue: boolean, first: string) =>
      isBusy ? '書いています…' : hasValue ? '書き直す' : first

    return (
      <Box flexDirection="column" gap={2} paddingX={1} paddingY={1}>
        {/* 本題 */}
        <Box flexDirection="column" gap={1}>
          {heading(
            'h-topic',
            '本題',
            <Button key="refresh" label={b.focus ? '更新中…' : '更新'} dimColor onPress={() => void refreshFocus($)} />,
          )}
          <Box borderStyle="round" borderColor={DA.border} paddingX={2} paddingY={1}>
            {f === null ? (
              <Text color="subtle">{b.focus ? '会話を読んでいます…' : 'Claude が最初に返事をすると、ここに本題が出ます。'}</Text>
            ) : (
              <Text weight="medium">{f.topic}</Text>
            )}
          </Box>
        </Box>

        {/* これまでの流れ: 要約は毎回。詳しい文章と図解はボタンで */}
        <Box flexDirection="column" gap={1}>
          {heading(
            'h-history',
            'これまでの流れ',
            <Button
              key="history-run"
              label={runLabel(b.history, hist !== null, '詳しく書く')}
              variant="secondary"
              onPress={() => void writeHistory($)}
            />,
          )}
          {f !== null && f.summary !== '' ? (
            <Text>{f.summary}</Text>
          ) : (
            <Text size="footnote" color="subtle">
              Claude が返事をすると、ここに流れの要約が出ます。
            </Text>
          )}
          {hist === null ? (
            <Text size="footnote" color="subtle">
              「詳しく書く」を押すと、くわしい経緯を文章にまとめ、図解をアーティファクトとして公開してリンクをここに載せます。
            </Text>
          ) : (
            <Box flexDirection="column" gap={1} borderStyle="round" borderColor={DA.border} paddingX={2} paddingY={1}>
              <Box flexDirection="row" justifyContent="space-between" alignItems="center" gap={1}>
                <Text weight="semibold">くわしく</Text>
                <Text size="footnote" color="subtle">
                  {fmtTime(hist.updatedAt)} 時点
                </Text>
              </Box>
              {hist.artifactUrl !== undefined ? (
                <Link key="history-link" href={hist.artifactUrl} label="図解を開く（アーティファクト）" />
              ) : (
                <Box flexDirection="column">
                  {hist.milestones.map((m, i) => (
                    <Box key={`hist-${i}`} flexDirection="column">
                      <Text
                        color={m.kind === 'now' ? DA.key : m.kind === 'decision' ? 'warning' : undefined}
                        weight={m.kind === 'now' ? 'bold' : undefined}
                      >
                        {`${KIND_MARK[m.kind]} ${m.label}`}
                      </Text>
                      {i < hist.milestones.length - 1 && <Text color="subtle">│</Text>}
                    </Box>
                  ))}
                </Box>
              )}
              {hist.paragraphs.map((p, i) => (
                <Text key={`para-${i}`}>{p}</Text>
              ))}
            </Box>
          )}
        </Box>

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

        {/* 次のやり取り候補: ボタンで出す */}
        <Box flexDirection="column" gap={1}>
          {heading(
            'h-prompts',
            '次のやり取り候補',
            <Button
              key="prompts-run"
              label={runLabel(b.prompts, ps !== null, '出す')}
              variant="secondary"
              onPress={() => void writePrompts($)}
            />,
          )}
          {ps === null ? (
            <Text size="footnote" color="subtle">
              「出す」を押すと、次に Claude へ送るとよいプロンプトを3件まで出します。
            </Text>
          ) : (
            ps.items.map((s, i) => (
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
            ))
          )}
        </Box>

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
