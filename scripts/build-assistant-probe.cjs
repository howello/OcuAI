const { execFileSync } = require('node:child_process')
const { existsSync, mkdirSync, statSync } = require('node:fs')
const { join, resolve } = require('node:path')

if (process.platform === 'win32') {
  const framework = join(process.env.SystemRoot, 'Microsoft.NET', 'Framework', 'v4.0.30319')
  const src = resolve(__dirname, '../electron/windows/AssistantChatProbe.cs')
  const dir = resolve(__dirname, '../dist-electron')
  mkdirSync(dir, { recursive: true })
  const out = join(dir, 'AssistantChatProbe.exe')
  function compile(output, extra = []) {
    const references = ['UIAutomationClient', 'UIAutomationTypes', 'WindowsBase']
      .map(name => '/reference:' + join(framework, 'WPF', name + '.dll'))
    execFileSync(join(framework, 'csc.exe'), [
      '/nologo', '/target:exe', '/optimize+', '/codepage:65001', '/out:' + output, ...references, src, ...extra
    ], { windowsHide: true, stdio: 'inherit' })
  }
  if (process.argv.includes('--fixture')) {
    const fixture = resolve(__dirname, '../node_modules/.cache/assistant-probe-fixture.exe')
    compile(fixture, ['/main:AssistantProbeFixture', resolve(__dirname, '../tests/AssistantProbeFixture.cs')])
    execFileSync(fixture, [], { windowsHide: true, stdio: 'inherit', timeout: 10000 })
  } else if (!existsSync(out) || statSync(src).mtimeMs > statSync(out).mtimeMs || statSync(__filename).mtimeMs > statSync(out).mtimeMs) {
    compile(out)
  }
}
