const { execFileSync } = require('node:child_process')
const { existsSync, mkdirSync, statSync } = require('node:fs')
const { join, resolve } = require('node:path')

if (process.platform === 'win32') {
  const framework = join(process.env.SystemRoot, 'Microsoft.NET', 'Framework', 'v4.0.30319')
  const dir = resolve(__dirname, '../dist-electron')
  const surface = resolve(__dirname, '../electron/windows/AssistantChatSurface.cs')
  const ocr = resolve(__dirname, '../electron/windows/AssistantChatOcr.cs')
  const target = resolve(__dirname, '../electron/windows/AssistantChatTarget.cs')
  const probe = resolve(__dirname, '../electron/windows/AssistantChatProbe.cs')
  mkdirSync(dir, { recursive: true })
  function compile(src, output, extra = []) {
    const references = ['UIAutomationClient', 'UIAutomationTypes', 'WindowsBase']
      .map(name => '/reference:' + join(framework, 'WPF', name + '.dll'))
    execFileSync(join(framework, 'csc.exe'), [
      '/nologo', '/target:exe', '/optimize+', '/codepage:65001', '/out:' + output, ...references, src,
      ...(src.endsWith('AssistantChatPaste.cs') ? [
        surface, ocr, probe, target, '/reference:System.Drawing.dll',
        ...['System.Runtime', 'System.Runtime.WindowsRuntime', 'System.Runtime.InteropServices.WindowsRuntime'].map(n => '/reference:' + join(framework, n + '.dll')),
        ...['Foundation', 'Globalization', 'Media', 'Graphics', 'Storage'].map(n =>
          '/reference:' + join(process.env.SystemRoot, 'System32', 'WinMetadata', 'Windows.' + n + '.winmd')),
        ...(extra.length ? [] : ['/main:AssistantChatPaste'])
      ] : []), ...extra
    ], { windowsHide: true, stdio: 'inherit' })
  }
  if (process.argv.includes('--fixture') || process.argv.includes('--paste-fixture')) {
    const name = process.argv.includes('--paste-fixture') ? 'Paste' : 'Probe'
    const cache = resolve(__dirname, '../node_modules/.cache')
    mkdirSync(cache, { recursive: true })
    const fixture = join(cache, 'assistant-' + name.toLowerCase() + '-fixture.exe')
    compile(resolve(__dirname, '../electron/windows/AssistantChat' + name + '.cs'), fixture,
      ['/main:Assistant' + name + 'Fixture', resolve(__dirname, '../tests/Assistant' + name + 'Fixture.cs')])
    execFileSync(fixture, [], { windowsHide: true, stdio: 'inherit', timeout: 10000 })
  } else {
    for (const name of ['AssistantChatProbe', 'AssistantChatPaste']) {
      const src = resolve(__dirname, '../electron/windows', name + '.cs')
      const out = join(dir, name + '.exe')
      const dependencies = name === 'AssistantChatPaste' ? [src, surface, ocr, probe, target, __filename] : [src, __filename]
      if (!existsSync(out) || dependencies.some(file => statSync(file).mtimeMs > statSync(out).mtimeMs)) {
        compile(src, out)
      }
    }
  }
}
