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
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

test('空のパネルが、どの画面でも描ける', async $ => {
  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: /Claude が最初に返事をすると/ })) !== undefined).toBe(true)
    expect((await ui.find({ key: 'todo-input' })) !== undefined).toBe(true)
    await ui.unmount()
  }
})

test('本題と次にやることが出る', async ($, on) => {
  on('state.get', (_, e, next) =>
    e.key === 'focus'
      ? {
          value: {
            value: {
              shape: 'focus-2',
              value: {
                topic: 'mod を作る',
                steps: [{ task: '型を確認する', prompt: 'register.tsx を tsc で型チェックしてください', model: 'Haiku', why: '定型' }],
                updatedAt: 1,
              },
            },
            version: 1,
          },
        }
      : next(e),
  )
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /mod を作る/ })) !== undefined).toBe(true)
  expect((await ui.find({ type: 'Text', text: /型を確認する/ })) !== undefined).toBe(true)
  expect((await ui.find({ type: 'Text', text: /tsc で型チェックしてください/ })) !== undefined).toBe(true)
  expect((await ui.find({ key: 'copy-0' })) !== undefined).toBe(true)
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
