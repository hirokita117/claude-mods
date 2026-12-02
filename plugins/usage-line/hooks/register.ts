import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, SessionRateLimit } from 'claude-code'

import type { Baseline } from '../types'

// 保存する形を変えたら tag を変える。古い値は読み捨てられる。
const baselines = atom(
  { plugin: 'usage-line', key: 'baselines' } as const,
  {} as Record<string, Baseline>,
  { shape: 'baselines-1' },
)
const roundTrips = atom({ plugin: 'usage-line', key: 'roundTrips' } as const, 0)

const LABELS: Record<string, string> = { five_hour: '5時間', seven_day: '週' }
const ORDER = ['five_hour', 'seven_day']

const pct = (n: number) => `${Math.max(0, Math.round(n))}%`

/** 初めて見たウィンドウと、リセットされたウィンドウの基準値を記録する */
async function rememberBaselines($: EngineInterface, limits: SessionRateLimit[]) {
  await update($, baselines, prev => {
    const next = { ...prev }
    for (const l of limits) {
      const known = next[l.kind]
      if (known === undefined) {
        next[l.kind] = { percentUsed: l.percentUsed, resetsAt: l.resetsAt }
      } else if (l.resetsAt !== undefined && known.resetsAt !== l.resetsAt) {
        // ウィンドウが切り替わった: このセッションの分は 0 から数え直す
        next[l.kind] = { percentUsed: 0, resetsAt: l.resetsAt }
      }
    }
    return next
  })
}

async function draw($: EngineInterface, limits?: SessionRateLimit[]) {
  const current = limits ?? (await $.session.usage()).rateLimits
  await rememberBaselines($, current)
  const base = await read($, baselines)
  const trips = await read($, roundTrips)

  const shown = ORDER.map(kind => current.find(l => l.kind === kind)).filter(
    (l): l is SessionRateLimit => l !== undefined,
  )

  const parts: string[] = []
  if (shown.length > 0) {
    parts.push(shown.map(l => `${LABELS[l.kind]} ${pct(l.percentUsed)}`).join('・'))
    parts.push(
      '今回 ' +
        shown
          .map(l => `${LABELS[l.kind]} ${pct(l.percentUsed - (base[l.kind]?.percentUsed ?? l.percentUsed))}`)
          .join('・'),
    )
  }
  parts.push(`${trips}往復`)

  $.ui.status(parts.join(' ｜ '))
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    await draw($)
    return result
  })

  on('session.measure', async ($, e, next) => {
    if (e.changed.includes('rateLimits')) await draw($, e.rateLimits)
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    const result = await next(e)
    // スラッシュコマンドと、人が打っていないプロンプトは数えない
    if (e.command === undefined && e.isMeta === undefined && !('drop' in result)) {
      await update($, roundTrips, n => n + 1)
      await draw($)
    }
    return result
  })
}
