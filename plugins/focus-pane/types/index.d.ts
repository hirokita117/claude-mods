/** 次にやることの1件と、向いていそうなモデル */
export type Step = { task: string; model: 'Haiku' | 'Sonnet' | 'Opus'; why: string }

/** AI が会話から書き起こした、今のセッションの見取り図 */
export type Focus = { topic: string; steps: Step[]; updatedAt: number }

/** 使用量ゲージの1本 */
export type Gauge = { kind: string; percentUsed: number; resetsAt?: string }

/** 動いているタイマー。止まっているときは null */
export type Countdown = { label: string; endsAt: number; totalMs: number }

/** タイマーの入力欄に打ちかけの値 */
export type TimerDraft = { label: string; minutes: string }

declare module 'claude-code' {
  interface PluginState {
    'focus-pane': {
      focus: Shaped<Focus | null>
      isThinking: boolean
      gauges: Shaped<Gauge[]>
      timer: Shaped<Countdown | null>
      draft: Shaped<TimerDraft>
      now: number
    }
  }
}
