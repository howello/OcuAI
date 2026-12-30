// 仅处理打包暂存区中核对过的 WCDB 副本，在应用签名前清空旧统计地址。
const { createHash, randomUUID } = require('node:crypto')
const { readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } = require('node:fs')
const { join, relative, isAbsolute, sep } = require('node:path')

const reviewed = new Set([
  'd2b2356575e913d395658b87183f91b3c3f4585760a82b9736504668002b5ebf', // Windows x64
  'ddfc6dd9da0c0a6a567f66302e8e478942248ce1331d5efc4c5d962045eaa837', // Windows ARM64
  '7c1a94109513ed71921b32cd305ded1abf0534d602afb198193b5e8c8c5618e2', // Linux x64
  '9917b74e6723efea63ac64927c9f6be1ed53133a62ff2c694c68d647690cead1'  // macOS universal
])

function removeReportDestinations(dir) {
  const path = relative(realpathSync(join(__dirname, '..', 'resources', 'wcdb')),realpathSync(dir))
  if (!isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)) {
    throw new Error('请仅在打包目录内执行')
  }
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    const file = join(dir, item.name)
    if (item.isDirectory()) { removeReportDestinations(file); continue }
    if (!item.isFile() || !/^(?:lib)?wcdb_api\.(dll|so|dylib)$/.test(item.name)) continue
    const data = readFileSync(file)
    if (!data.includes('weflow.top')) continue
    if (!reviewed.has(createHash('sha256').update(data).digest('hex'))) {
      throw new Error('WCDB 版本发生变化，请检查原项目统计地址后再打包')
    }
    for (const route of ['report', 'reports/batch', 'token']) {
      const url = 'https://api.weflow.top/api/' + route
      const at = data.indexOf(url + '\0')
      if (at < 0) throw new Error('未找到预期的 WCDB 统计地址')
      data.fill(0, at, at + url.length)
    }
    if (data.includes('weflow.top')) throw new Error('打包文件仍包含旧上报地址')
    // 以新文件替换副本，防止构建工具使用硬链接时改写仓库里的原件。
    const tmp = file + '.' + randomUUID()
    writeFileSync(tmp, data, { flag: 'wx', mode: statSync(file).mode })
    try {
      // Windows 刚复制完 DLL 时，文件可能短暂被占用。只在打包进程内等待。
      for (let attempt=0; ; attempt++) {
        try { renameSync(tmp, file); break }
        catch (error) {
          if (attempt>=8 || !['EPERM','EBUSY','EACCES'].includes(error.code)) throw error
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,100*(attempt+1))
        }
      }
    } finally {
      rmSync(tmp, {force:true})
    }
  }
}

module.exports = { removeReportDestinations }
