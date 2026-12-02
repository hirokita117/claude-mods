/** 次のやり取り候補の1件: 見出し、Claude Code に貼れる指示文、向いていそうなモデル */
export type Step = { task: string; prompt: string; model: 'Haiku' | 'Sonnet' | 'Opus'; why: string }

/** 次にやることの1件: Claude への指示ではなく、人がとる行動（Issue を作る、レビューを頼む など） */
export type Action = { action: string; why: string }

/** 毎回の返事のあとに書き直す、軽い見取り図。summary はこれまでの流れの要約 */
export type Focus = { topic: string; summary: string; actions: Action[]; updatedAt: number }

/** これまでの流れの1コマ。done: 済んだこと、decision: 決めたこと、now: いまやっていること */
export type Milestone = { label: string; detail: string; kind: 'done' | 'decision' | 'now' }

/** ボタンで書く、これまでの流れ。artifactUrl は公開したアーティファクトのリンク */
export type History = { paragraphs: string[]; milestones: Milestone[]; updatedAt: number; artifactUrl?: string }

/** ボタンで出す、次のやり取り候補 */
export type Prompts = { items: Step[]; updatedAt: number }

/** ToDo の1件 */
export type Todo = { id: string; text: string; isDone: boolean; createdAt: number }

/** いま AI に書いてもらっているもの */
export type Busy = { focus: boolean; history: boolean; prompts: boolean }

declare module 'claude-code' {
  interface PluginState {
    'focus-pane': {
      focus: Shaped<Focus | null>
      history: Shaped<History | null>
      prompts: Shaped<Prompts | null>
      busy: Shaped<Busy>
      todos: Shaped<Todo[]>
      todoDraft: string
    }
  }
}
