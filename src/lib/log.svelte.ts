// Tanılama günlüğü: yalnızca bellekte tutulur, diske yazılmaz (log/telemetri yok).
// Kullanıcı Ayarlar → Tanılama'dan kopyalayıp paylaşabilir.

export interface LogLine {
  t: string
  msg: string
  level: 'info' | 'warn' | 'error'
}

const MAX = 500

export const logs = $state<LogLine[]>([])

export function log(msg: string, level: LogLine['level'] = 'info'): void {
  const d = new Date()
  const t = d.toLocaleTimeString('tr-TR', { hour12: false }) + '.' + String(d.getMilliseconds()).padStart(3, '0')
  logs.unshift({ t, msg, level })
  if (logs.length > MAX) logs.length = MAX
}

export function errText(e: unknown): string {
  if (e instanceof Error) return e.message
  return String(e)
}

export function logText(): string {
  return logs
    .slice()
    .reverse()
    .map((l) => `${l.t} [${l.level}] ${l.msg}`)
    .join('\n')
}
