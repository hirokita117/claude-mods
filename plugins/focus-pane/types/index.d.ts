/** 次のやり取り候補の1件: 見出し、Claude Code に貼れる指示文、向いていそうなモデル */
export type Step = { task: string; prompt: string; model: 'Haiku' | 'Sonnet' | 'Opus'; why: string }

/** 次にやることの1件: Claude への指示ではなく、人がとる行動（Issue を作る、レビューを頼む など） */
export type Action = { action: string; why: string }

/** これまでの流れの1コマ。done: 済んだこと、decision: 決めたこと、now: いまやっていること */
export type Milestone = { label: string; kind: 'done' | 'decision' | 'now' }

/** AI が会話から書き起こした、今のセッションの見取り図 */
export type Focus = {
  topic: string
  summary: string
  history: Milestone[]
  actions: Action[]
  prompts: Step[]
  updatedAt: number
}

/** ToDo の1件 */
export type Todo = { id: string; text: string; isDone: boolean; createdAt: number }

declare module 'claude-code' {
  interface PluginState {
    'focus-pane': {
      focus: Shaped<Focus | null>
      isThinking: boolean
      todos: Shaped<Todo[]>
      todoDraft: string
    }
  }
}
