/** 次にやることの1件: 見出し、Claude Code に貼れる指示文、向いていそうなモデル */
export type Step = { task: string; prompt: string; model: 'Haiku' | 'Sonnet' | 'Opus'; why: string }

/** AI が会話から書き起こした、今のセッションの見取り図 */
export type Focus = { topic: string; steps: Step[]; updatedAt: number }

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
