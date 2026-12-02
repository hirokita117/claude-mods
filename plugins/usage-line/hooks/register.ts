import type { EngineInterface, Register, SessionRateLimit } from 'claude-code'

// 表示する枠と並び順。ここにない枠（今後 Fable などの枠が届いたとき）は後ろに足す
const LABELS: Record<string, string> = {
  five_hour: '5時間',
  seven_day: '週',
  seven_day_overage_included: 'Fable',
  seven_day_opus: 'Opus',
  seven_day_sonnet: 'Sonnet',
}
const ORDER = Object.keys(LABELS)
const HIDDEN = new Set(['spend_limit'])

const pct = (n: number) => `${Math.max(0, Math.round(n))}%`

/** 5時間枠は時刻だけ、それ以外は日付と時刻 */
function fmtReset(kind: string, iso?: string) {
  if (iso === undefined) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const hm = `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`
  return kind === 'five_hour' ? `${hm}まで` : `${d.getMonth() + 1}/${d.getDate()} ${hm}まで`
}

function label(kind: string) {
  return LABELS[kind] ?? kind.replace(/^seven_day_/, '週 ')
}

async function draw($: EngineInterface, limits?: SessionRateLimit[]) {
  const current = (limits ?? (await $.session.usage()).rateLimits).filter(l => !HIDDEN.has(l.kind))
  if (current.length === 0) {
    $.ui.status(undefined)
    return
  }
  const rank = (k: string) => (ORDER.includes(k) ? ORDER.indexOf(k) : ORDER.length)
  const parts = [...current]
    .sort((a, b) => rank(a.kind) - rank(b.kind))
    .map(l => {
      const reset = fmtReset(l.kind, l.resetsAt)
      return `${label(l.kind)} ${pct(l.percentUsed)}${reset === '' ? '' : `（${reset}）`}`
    })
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
}
