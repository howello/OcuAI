import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { app, clipboard } from 'electron'
import { requestChatPaste, type PasteResult } from './assistantChatPaste'
import type { ChatProbe } from './assistantContextService'

function helper(name: string) {
  const dir = app.isPackaged ? join(process.resourcesPath, 'app.asar.unpacked', 'dist-electron') : __dirname
  return join(dir, name)
}

export async function pasteCurrentChat(signal: AbortSignal, current: () => boolean, copied: string): Promise<PasteResult> {
  if (process.platform !== 'win32') return 'manual'
  return requestChatPaste(helper('AssistantChatPaste.exe'), signal, current,
    () => clipboard.readText().replace(/\r\n/g, '\n') === copied.replace(/\r\n/g, '\n'))
}

export const readChatWindow: ChatProbe = signal => new Promise(resolve => {
  if (process.platform !== 'win32' || signal.aborted) return resolve([])
  execFile(helper('AssistantChatProbe.exe'), [String(process.pid)], {
    encoding: 'utf8', windowsHide: true, timeout: 1800, maxBuffer: 8192, signal
  }, (_error, output) => {
    const labels = output.split(/[\r\n]+/).map(line => line.trim()).filter(label => label && label.length <= 100)
    resolve(signal.aborted ? [] : [...new Set(labels)])
  })
})
