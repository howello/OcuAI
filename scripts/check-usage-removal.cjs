// Run after vite build. Optional argument: Electron's packaged resources directory.
const fs = require('node:fs')
const assert = require('node:assert/strict')
const { join } = require('node:path')
const { buildSync } = require('esbuild')
const { removeReportDestinations } = require('./remove-report-destinations.cjs')

function* files(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = join(dir, entry.name)
    if (entry.isDirectory()) yield* files(file)
    else if (entry.isFile()) yield file
  }
}

function check(file, text) {
  const obsolete = /weflow\.top|wcdb_cloud_|cloudControl|cloud:(init|getLogs|recordPage)|cloud(Init|Stop|Report)\b|showAnalyticsConsent|getAnalyticsConsent|setAnalyticsConsent|handleAnalytics(Allow|Deny)|使用数据收集说明|匿名数据收集/i
  assert(!obsolete.test(text), 'Found old reporting path in ' + file)
}

for (const root of ['src','electron','shared','dist','dist-electron']) {
  for (const file of files(root)) {
    if (/\.(?:[cm]?[jt]sx?|html|css|json)$/.test(file)) check(file, fs.readFileSync(file, 'utf8'))
  }
}

const config = buildSync({entryPoints:['electron/services/config.ts'],bundle:true,write:false,platform:'node',
  external:['electron','electron-store','./cacheMapStore'],format:'cjs'}).outputFiles[0].text
for (const old of [true,false,undefined]) {
  let saved = { agreementAccepted: true, theme:'dark', ...(old === undefined ? {} : {analyticsConsent:old,analyticsDenyCount:1}) }
  class Store {
    get store() { return {...saved} }
    set store(value) { saved=value }
    get(key) { return saved[key] }
    set(key,value) { saved[key]=value }
  }
  const mocks = {'electron-store':Store, electron:{app:{getPath:()=>'.'}},'./cacheMapStore':{CacheMapStore:class {}}}
  const target={exports:{}}
  new Function('require','module','exports',config)(id=>mocks[id]||require(id),target,target.exports)
  new target.exports.ConfigService()
  assert.deepEqual(saved,{agreementAccepted:true,theme:'dark'})
}

const tmp = fs.mkdtempSync(join(require('node:os').tmpdir(), 'ocuai-report-check-'))
try {
  for (const path of files('resources/wcdb')) {
    if (!/wcdb_api\.(dll|so|dylib)$/.test(path)) continue
    const source=fs.readFileSync(path)
    const copy=join(tmp,require('node:path').basename(path))
    fs.copyFileSync(path,copy)
    removeReportDestinations(tmp)
    const result=fs.readFileSync(copy)
    assert(!result.includes('weflow.top'))
    assert.equal(result.length,source.length)
    assert.deepEqual(fs.readFileSync(path),source)
  }
} finally { fs.rmSync(tmp,{recursive:true,force:true}) }

if (process.argv[2]) {
  const asar = require('@electron/asar')
  const root=process.argv[2]
  const archive=join(root,'app.asar')
  const entries=asar.listPackage(archive).map(x=>x.replaceAll('\\','/').replace(/^\//,''))
  assert(entries.includes('dist-electron/main.js'))
  for (const file of entries) {
    if (/\.(?:[cm]?js|html|json|css)$/.test(file)) check(file,asar.extractFile(archive,join(file)).toString('utf8'))
  }
  for (const file of files(join(root,'resources'))) {
    const bytes=fs.readFileSync(file)
    assert(!bytes.includes('weflow.top')&&!bytes.includes('weflow.top',0,'utf16le'),file)
  }
}
console.log('PASS: usage settings migration, app source, compiled code and native report destinations' + (process.argv[2]?' including packaged app':''))
