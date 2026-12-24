import type { JSZipObject, JSZipStreamHelper } from 'jszip'
import { importLimit } from '../../shared/clinic'

export const importFormats = '.txt,.md,.csv,.tsv,.json,.docx,.xlsx'

// 只取文档正文或表格的纯文本，不执行宏、公式或外部链接。
async function officeText(file: File) {
  const { default: JSZip } = await import('jszip')
  const zip = await JSZip.loadAsync(await file.arrayBuffer())
  let remaining = 12 * 1024 * 1024
  async function xml(entry: JSZipObject) {
    // JSZip 提供逐块解压接口，但当前版本的对象类型没有声明它。
    const stream = (entry as JSZipObject & {
      internalStream(type: 'uint8array'): JSZipStreamHelper<Uint8Array>
    }).internalStream('uint8array')
    const decoder = new TextDecoder()
    let text = ''
    await new Promise<void>((resolve, reject) => {
      stream.on('data', chunk => {
        remaining -= chunk.length
        if (remaining < 0) { stream.pause(); reject(new Error()); return }
        text += decoder.decode(chunk, { stream: true })
      }).on('end', resolve).on('error', reject).resume()
    })
    text += decoder.decode()
    if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw new Error()
    const doc = new DOMParser().parseFromString(text, 'application/xml')
    if (doc.getElementsByTagName('parsererror').length) throw new Error()
    return doc
  }
  const nodes = (root: Document | Element, tag: string) => Array.from(root.getElementsByTagNameNS('*', tag))
  const strings = (root: Element) => nodes(root, 't').map(e => e.textContent).join('')
  if (/\.docx$/i.test(file.name)) {
    const entry = zip.file('word/document.xml')
    if (!entry) throw new Error()
    return nodes(await xml(entry), 'p').map(strings).join('\n')
  }
  const shared = zip.file('xl/sharedStrings.xml')
  const values = shared ? nodes(await xml(shared), 'si').map(strings) : []
  let text = ''
  for (const sheet of zip.file(/^xl\/worksheets\/sheet\d+\.xml$/)) {
    for (const row of nodes(await xml(sheet), 'row')) {
      for (const cell of nodes(row, 'c')) {
        const raw = nodes(cell, 'v')[0]?.textContent || ''
        const type = cell.getAttribute('t')
        const value = type === 's' ? values[Number(raw)] : type === 'inlineStr' ? strings(cell) : raw
        text += (value || '') + '\t'
        if (text.length > importLimit) throw new Error('too long')
      }
      text += '\n'
    }
  }
  return text
}

export async function readImportFile(file: File) {
  if (file.size > 5 * 1024 * 1024) throw new Error('单个文件请控制在 5 MB 以内。')
  if (!importFormats.split(',').some(ext => file.name.toLowerCase().endsWith(ext))) throw new Error('请选择支持的文本或 Office 文件。')
  const office = /\.(docx|xlsx)$/i.test(file.name)
  let text = ''
  if (office) {
    try { text = await officeText(file) }
    catch { throw new Error('无法提取文档，请检查文件大小和格式，或改为粘贴正文。') }
  } else {
    const bytes = await file.arrayBuffer()
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
    catch { text = new TextDecoder('gb18030').decode(bytes) }
  }
  if (!text.trim() || text.includes('\0')) throw new Error('文件中没有可读取的文字。')
  if (text.length > importLimit) throw new Error('文字超过 60000 字，请拆分文件。')
  return text.trim()
}
