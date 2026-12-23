import { expect, test } from 'claude-code/testing'

const PANE = {
  plugin: 'focus-pane',
  component: 'Pane',
  requestId: 'focus',
  props: {
    title: '本題',
    isFocused: false,
    bodyColumns: 40,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 60 },
    view: {},
  },
} as const

const has = async (ui: { find: (q: { type: 'Text'; text: RegExp }) => Promise<unknown> }, words: RegExp) =>
  (await ui.find({ type: 'Text', text: words })) !== undefined

test('空のパネルが、どの画面でも描ける', async $ => {
  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await has(ui, /Claude が最初に返事をすると/)).toBe(true)
    expect(await has(ui, /ここに流れの要約が出ます/)).toBe(true)
    expect(await has(ui, /「詳しく書く」を押すと/)).toBe(true)
    expect(await has(ui, /「出す」を押すと/)).toBe(true)
    for (const key of ['history-run', 'prompts-run', 'todo-input']) expect((await ui.find({ key })) !== undefined).toBe(true)
    await ui.unmount()
  }
})

const seeded = (values: Record<string, { shape: string; value: unknown }>) => (_: unknown, e: { key: string }, next: (e: never) => unknown) =>
  e.key in values ? { value: { value: values[e.key], version: 1 } } : next(e as never)

test('本題・次にやること・流れ・候補が出る', async ($, on) => {
  on(
    'state.get',
    seeded({
      focus: {
        shape: 'focus-5',
        value: { topic: 'mod を作る', summary: '使用量表示を簡単にし、いまは右パネルを整えている。', actions: [{ action: 'GitHub に Issue を立てる', why: '残りを忘れないため' }], updatedAt: 1 },
      },
      history: {
        shape: 'history-1',
        value: {
          paragraphs: ['最初に usage-line を簡単にした。', '次に ToDo をファイルに保存するようにした。'],
          milestones: [
            { label: 'usage-line を簡単にした', detail: '往復数を消した', kind: 'done' },
            { label: '右パネルを分けている', detail: 'ボタンで書く形に', kind: 'now' },
          ],
          updatedAt: 1,
        },
      },
      prompts: {
        shape: 'prompts-1',
        value: { items: [{ task: '型を確認する', prompt: 'tsc で型チェックしてください', model: 'Haiku', why: '定型' }], updatedAt: 1 },
      },
    }) as never,
  )
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    for (const words of [/mod を作る/, /右パネルを整えている/, /GitHub に Issue を立てる/, /usage-line を簡単にした。/, /ToDo をファイルに保存/, /右パネルを分けている/, /tsc で型チェック/]) {
      expect(await has(ui, words)).toBe(true)
    }
    expect((await ui.find({ key: 'copy-0' })) !== undefined).toBe(true)
    expect((await ui.find({ type: 'Link' })) === undefined).toBe(true)
    await ui.unmount()
  }
})

test('「更新」で本題・流れの要約・次にやることを書く', async ($, on) => {
  on('session.messages', () => ({ value: [{ role: 'user', text: 'mod を直して' }] }))
  on('model.complete', () => ({
    value: {
      isAnswered: true,
      text: JSON.stringify({
        topic: 'mod を直す',
        summary: 'usage-line を簡単にし、いまは右パネルを直している。',
        actions: [{ action: 'PR を出す', why: 'レビューを受けるため' }],
      }),
    },
  }))
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'refresh' })
  for (const words of [/mod を直す/, /いまは右パネルを直している/, /PR を出す/]) expect(await has(ui, words)).toBe(true)
  await ui.unmount()
})

test('「詳しく書く」で詳しい流れを書き、アーティファクトのリンクを載せる', async ($, on) => {
  const written = new Map<string, string>()
  const published: Record<string, unknown>[] = []
  on('session.messages', () => ({ value: [{ role: 'user', text: 'mod を直して' }, { role: 'assistant', text: '直しました' }] }))
  on('model.complete', () => ({
    value: {
      isAnswered: true,
      text: JSON.stringify({
        paragraphs: ['mod を直した。'],
        milestones: [{ label: 'mod を直した', detail: '<b>太字</b>は消える', kind: 'now' }],
      }),
    },
  }))
  on('tool.list', () => ({ value: [{ name: 'Artifact' }] }))
  on('session.info', () => ({ value: { scratchpadDir: '/scratch' } }))
  on('fs.write', (_, e) => {
    written.set(e.path, e.text)
    return { value: undefined }
  })
  on('tool.call', (_, e) => {
    published.push(e as unknown as Record<string, unknown>)
    return { result: 'Published https://claude.ai/code/artifact/abc-123 (private)' }
  })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'history-run' })
  const link = await ui.find({ type: 'Link' })
  expect(link?.props.href).toBe('https://claude.ai/code/artifact/abc-123')
  expect(await has(ui, /mod を直した。/)).toBe(true)
  const html = written.get('/scratch/focus-pane/flow.html') ?? ''
  expect(html.includes('<title>これまでの流れ</title>')).toBe(true)
  expect(html.includes('&lt;b&gt;太字&lt;/b&gt;')).toBe(true)
  expect(published[0]?.icon).toBe('map')

  // 2回目は同じリンクに描き直す
  await ui.press({ key: 'history-run' })
  expect(published[1]?.url).toBe('https://claude.ai/code/artifact/abc-123')
  await ui.unmount()
})

test('「出す」で候補を3件まで出す', async ($, on) => {
  on('session.messages', () => ({ value: [{ role: 'user', text: 'mod を直して' }] }))
  on('model.complete', () => ({
    value: {
      isAnswered: true,
      text: JSON.stringify({
        prompts: [0, 1, 2, 3, 4].map(i => ({ task: `候補${i}`, prompt: `候補${i}をしてください`, model: 'Sonnet', why: 'ふつう' })),
      }),
    },
  }))
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'prompts-run' })
  expect((await ui.find({ key: 'copy-2' })) !== undefined).toBe(true)
  expect((await ui.find({ key: 'copy-3' })) === undefined).toBe(true)
  await ui.unmount()
})

test('ToDo を足して、完了にして、片付けられる', async ($, on) => {
  const files = new Map<string, string>()
  on('env.get', () => ({ value: '/home/me' }))
  on('store.get', () => ({ value: undefined }))
  on('fs.exists', (_, e) => ({ value: files.has(e.path) }))
  on('fs.read', (_, e) => ({ value: files.get(e.path) ?? '' }))
  on('fs.write', (_, e) => {
    files.set(e.path, e.text)
    return { value: undefined }
  })
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    await ui.input({ key: 'todo-input', text: `牛乳を買う-${surface}` })
    const row = await ui.find({ type: 'Button', text: new RegExp(`☐ 牛乳を買う-${surface}`) })
    expect(row !== undefined).toBe(true)
    await ui.press({ key: row!.key! })
    expect((await ui.find({ type: 'Button', text: new RegExp(`☑ 牛乳を買う-${surface}`) })) !== undefined).toBe(true)
    const saved = JSON.parse(files.get('/home/me/.claude/claude-mods/todos.json') ?? '[]') as { text: string; isDone: boolean }[]
    expect(saved.find(t => t.text === `牛乳を買う-${surface}`)?.isDone).toBe(true)
    await ui.press({ key: 'todo-clear' })
    expect((await ui.find({ type: 'Button', text: new RegExp(`牛乳を買う-${surface}`) })) === undefined).toBe(true)
    await ui.unmount()
  }
})

test('セッション開始では開かず、/topic で開く', async ($, on) => {
  const opened: string[] = []
  on('ui.open', (_, e) => {
    opened.push(e.id)
    return { value: { isPlaced: true } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', () => ({ value: undefined }))
  on('env.get', () => ({ value: '/home/me' }))
  on('store.get', () => ({ value: undefined }))
  on('fs.exists', () => ({ value: false }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  expect(opened.length).toBe(0)
  await $.command.run({ command: 'topic', args: '' })
  expect(opened).toEqual(['focus'])
})
