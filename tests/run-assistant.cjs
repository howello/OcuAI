const { buildSync } = require('esbuild')
const { execFileSync, spawnSync } = require('node:child_process')
const { resolve } = require('node:path')

async function run() {
  const desktop = process.argv.includes('--desktop')
  const name = desktop ? 'assistant.desktop' : 'assistant.test'
  const outfile = resolve('node_modules/.cache', name + '.cjs')
  const root = resolve('node_modules/.cache/assistant-build')
  const dist = resolve(root, 'dist-electron')
  if (desktop) {
    if (process.platform === 'win32') {
      execFileSync(process.execPath, ['scripts/build-assistant-probe.cjs', '--fixture'], { stdio: 'inherit', windowsHide: true })
    }
    // 构建与应用输出隔离的渲染端和两个 preload。测试主进程只装配助手和合成服务。
    const { build } = await import('vite')
    const { default: react } = await import('@vitejs/plugin-react')
    await build({
      configFile: false, base: './', logLevel: 'error', plugins: [react()],
      resolve: { alias: { '@': resolve('src') } },
      build: { outDir: resolve(root, 'dist'), emptyOutDir: true }
    })
    buildSync({
      entryPoints: ['electron/preload.ts', 'electron/assistantPreload.ts'],
      platform: 'node', bundle: true, outdir: dist, external: ['electron']
    })
  }
  buildSync({
    entryPoints: ['tests/' + name + '.ts'],
    bundle: true, platform: 'node', outfile, external: ['electron'],
    define: { __dirname: JSON.stringify(dist) }
  })
  const result = spawnSync(desktop ? require('electron') : process.execPath, desktop ? [outfile] : ['--test', outfile], {
    stdio: 'inherit', windowsHide: true
  })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
}
run().catch(error => { console.error(error); process.exitCode = 1 })
