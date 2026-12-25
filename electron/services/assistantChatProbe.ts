import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { app, clipboard } from 'electron'
import { requestChatPaste, type PasteResult } from './assistantChatPaste'
import type { ChatProbe } from './assistantContextService'
import type { QueueOptions } from '../../shared/assistantQueue'

function helper(name: string) {
  const dir = app.isPackaged ? join(process.resourcesPath, 'app.asar.unpacked', 'dist-electron') : __dirname
  return join(dir, name)
}

export async function pasteCurrentChat(signal: AbortSignal, current: () => boolean, copied: string,
  name?: string, options?: QueueOptions): Promise<PasteResult> {
  if (process.platform !== 'win32' || !name || !options?.autoPaste || options.draft === 'copy') return 'manual'
  let prefixed = false
  const stillCopied = () => clipboard.readText().replace(/\r\n/g, '\n') ===
    (prefixed ? '\n' : '') + copied.replace(/\r\n/g, '\n')
  try {
    return await requestChatPaste(helper('AssistantChatPaste.exe'), signal, current, stillCopied, undefined, {
      name, locate: options.locate, append: options.draft === 'append',
      prefix() { clipboard.writeText('\n' + copied); prefixed = true }
    })
  } finally {
    // 微信读取剪贴板略晚于键盘事件，只有仍为本次临时内容才恢复候选原文。
    if (prefixed) setTimeout(() => { if (stillCopied()) clipboard.writeText(copied) }, 600).unref()
  }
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
