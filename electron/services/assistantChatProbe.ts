import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { app } from 'electron'
import type { ChatProbe } from './assistantContextService'

export const readChatWindow: ChatProbe = signal => new Promise(resolve => {
  if (process.platform !== 'win32' || signal.aborted) return resolve([])
  const dir = app.isPackaged ? join(process.resourcesPath, 'app.asar.unpacked', 'dist-electron') : __dirname
  execFile(join(dir, 'AssistantChatProbe.exe'), [String(process.pid)], {
    encoding: 'utf8', windowsHide: true, timeout: 1800, maxBuffer: 8192, signal
  }, (_error, output) => {
    const labels = output.split(/[\r\n]+/).map(line => line.trim()).filter(label => label && label.length <= 100)
    resolve(signal.aborted ? [] : [...new Set(labels)])
  })
})
