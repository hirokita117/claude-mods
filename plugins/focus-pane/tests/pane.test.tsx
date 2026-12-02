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
    expect((await ui.find({ key: 'timer-start' })) !== undefined).toBe(true)
    await ui.unmount()
  }
})

test('本題と次にやることが出る', async ($, on) => {
  on('state.get', (_, e, next) =>
    e.key === 'focus'
      ? {
          value: {
            value: {
              shape: 'focus-1',
              value: { topic: 'mod を作る', steps: [{ task: '型を確認する', model: 'Haiku', why: '定型' }], updatedAt: 1 },
            },
            version: 1,
          },
        }
      : next(e),
  )
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /mod を作る/ })) !== undefined).toBe(true)
  expect((await ui.find({ type: 'Text', text: /型を確認する/ })) !== undefined).toBe(true)
  await ui.unmount()
})
