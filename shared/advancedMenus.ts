export const hiddenSettings = new Set<string>(['antiRevoke','database','models','autoDownload','cache','api','analytics'])
export const hiddenPages = new Set(['/sns', '/contacts', '/resources', '/backup'])
export function matchesMenuCode(input: unknown, now = new Date()) {
  if (typeof input !== 'string' || !/^\d{13}$/.test(input)) return false
  const fields = [now.getMonth() + 1, now.getDate(), now.getHours(), now.getMinutes()]
  return input === String(now.getFullYear()) + fields.map(n => String(n).padStart(2,'0')).join('') + '1'
}
