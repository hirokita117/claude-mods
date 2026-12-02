/** セッション開始時点の、ウィンドウごとの使用率 */
export type Baseline = { percentUsed: number; resetsAt?: string }

declare module 'claude-code' {
  interface PluginState {
    'usage-line': {
      baselines: Shaped<Record<string, Baseline>>
      roundTrips: number
    }
  }
}
