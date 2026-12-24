const { createHash } = require('crypto')
const { existsSync, readFileSync, writeFileSync } = require('fs')
const { join, resolve } = require('path')

// 两处原生组件把到期时间硬编码在二进制中：wcdb_api.dll 为 2026-09-30 23:59:59 UTC，
// welive.exe 为 2026-07-31 16:00:00 UTC。这里将两处期限统一延长到 2037-09-30 23:59:59 UTC，
// 不改变比较逻辑，也不改变文件格式或节表。修改前会严格校验原始字节，重复执行安全。
const TARGET_UNIX_SECONDS = 2137967999 // 2037-09-30 23:59:59 UTC
const TARGET_FILETIME = (BigInt(TARGET_UNIX_SECONDS) + 11644473600n) * 10000000n
const TARGET_YEAR = 2037 - 1900 // tm_year

function u32le(value) {
  const buffer = Buffer.alloc(4)
  buffer.writeUInt32LE(value >>> 0)
  return buffer
}

function u64le(value) {
  const buffer = Buffer.alloc(8)
  buffer.writeBigUInt64LE(BigInt(value))
  return buffer
}

const projectRoot = resolve(__dirname, '..')
const resourcesRoot = process.env.WEFLOW_RESOURCES_ROOT
  ? resolve(process.env.WEFLOW_RESOURCES_ROOT)
  : join(projectRoot, 'resources')

const TARGETS = [
  {
    file: join('wcdb', 'win32', 'x64', 'wcdb_api.dll'),
    knownOriginalSha256: '6397760da70de8062829fbe6a2ec01cf0616d6f2b334e6fe54873898f38f7ad7',
    patches: [
      {
        rva: 0x819c1,
        from: Buffer.from('7fa2bd6a', 'hex'),
        to: u32le(TARGET_UNIX_SECONDS)
      },
      {
        rva: 0xe918d,
        from: Buffer.from('7e000000', 'hex'),
        to: u32le(TARGET_YEAR)
      }
    ]
  },
  {
    file: join('wcdb', 'win32', 'arm64', 'wcdb_api.dll'),
    knownOriginalSha256: '1c6e4ad8ee06db3a439b3a39d9e776dc7c9ea14e203a10a759ab63ee85351aa9',
    patches: [
      {
        rva: 0x766c4,
        from: Buffer.from('e84f94d2', 'hex'),
        to: Buffer.from('e8af99d2', 'hex')
      },
      {
        rva: 0x766c8,
        from: Buffer.from('a857adf2', 'hex'),
        to: Buffer.from('c8edaff2', 'hex')
      },
      {
        rva: 0xc7b04,
        from: Buffer.from('c80fc0f2', 'hex'),
        to: Buffer.from('2811c0f2', 'hex')
      }
    ]
  },
  {
    file: join('welive', 'win32', 'x64', 'welive.exe'),
    knownOriginalSha256: '1c73c5cf710468f6bc400f5eb4680e1eeab149dabdba83852f493f4c5ef07bcf',
    patches: [
      {
        rva: 0xf3091,
        from: Buffer.from('00c0f0a30521dd01', 'hex'),
        to: u64le(TARGET_FILETIME)
      },
      {
        rva: 0x1b1508,
        from: Buffer.from('80c66c6a', 'hex'),
        to: u32le(TARGET_UNIX_SECONDS)
      }
    ]
  },
  {
    file: join('welive', 'win32', 'arm64', 'welive.exe'),
    knownOriginalSha256: '01af760ebffa9155455f1a1f362443b6c936e2a2667419aab019c9c395526022',
    patches: [
      {
        rva: 0xc800c,
        from: Buffer.from('090098d2', 'hex'),
        to: Buffer.from('093095d2', 'hex')
      },
      {
        rva: 0xc8010,
        from: Buffer.from('097eb4f2', 'hex'),
        to: Buffer.from('a98eaff2', 'hex')
      },
      {
        rva: 0xc8014,
        from: Buffer.from('a920c4f2', 'hex'),
        to: Buffer.from('69d2d4f2', 'hex')
      },
      {
        rva: 0xc8018,
        from: Buffer.from('a93be0f2', 'hex'),
        to: Buffer.from('293de0f2', 'hex')
      },
      {
        rva: 0x16fdf8,
        from: Buffer.from('80c66c6a', 'hex'),
        to: u32le(TARGET_UNIX_SECONDS)
      }
    ]
  }
]

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

function rvaToFileOffset(buffer, rva) {
  if (buffer.length < 0x40 || buffer.readUInt16LE(0) !== 0x5a4d) {
    throw new Error('not a PE file')
  }
  const peOffset = buffer.readUInt32LE(0x3c)
  const sectionCount = buffer.readUInt16LE(peOffset + 6)
  const optionalHeaderSize = buffer.readUInt16LE(peOffset + 20)
  const sectionOffset = peOffset + 24 + optionalHeaderSize
  for (let index = 0; index < sectionCount; index++) {
    const entry = sectionOffset + index * 40
    const virtualSize = buffer.readUInt32LE(entry + 8)
    const virtualAddress = buffer.readUInt32LE(entry + 12)
    const rawSize = buffer.readUInt32LE(entry + 16)
    const rawOffset = buffer.readUInt32LE(entry + 20)
    if (rva >= virtualAddress && rva < virtualAddress + Math.max(virtualSize, rawSize)) {
      return rawOffset + (rva - virtualAddress)
    }
  }
  throw new Error(`RVA 0x${rva.toString(16)} is outside all PE sections`)
}

function applyTarget(target) {
  const filePath = join(resourcesRoot, target.file)
  if (!existsSync(filePath)) {
    return { status: 'missing', filePath }
  }

  const original = readFileSync(filePath)
  const currentSha = sha256(original)
  const buffer = Buffer.from(original)
  const patches = target.patches.map((patch) => ({
    ...patch,
    offset: rvaToFileOffset(buffer, patch.rva)
  }))

  const matchesFrom = patches.every((patch) =>
    buffer.subarray(patch.offset, patch.offset + patch.from.length).equals(patch.from)
  )
  const matchesTo = patches.every((patch) =>
    buffer.subarray(patch.offset, patch.offset + patch.to.length).equals(patch.to)
  )

  if (matchesTo && !matchesFrom) {
    return { status: 'already-patched', filePath, sha256: currentSha }
  }
  if (!matchesFrom) {
    throw new Error(
      `${target.file}: target bytes do not match this component build (sha256=${currentSha}); refusing to patch`
    )
  }

  for (const patch of patches) {
    patch.to.copy(buffer, patch.offset)
  }
  writeFileSync(filePath, buffer)
  const patchedSha = sha256(buffer)
  const warning = target.knownOriginalSha256 && currentSha !== target.knownOriginalSha256
    ? ` (original sha256 differs from recorded build: ${currentSha})`
    : ''
  return { status: 'patched', filePath, sha256: patchedSha, warning }
}

function main() {
  let patched = 0
  let alreadyPatched = 0
  let missing = 0
  const errors = []

  for (const target of TARGETS) {
    try {
      const result = applyTarget(target)
      if (result.status === 'patched') {
        patched += 1
        console.log(`[patch] ${target.file} sha256=${result.sha256}${result.warning || ''}`)
      } else if (result.status === 'already-patched') {
        alreadyPatched += 1
        console.log(`[skip] ${target.file} already patched sha256=${result.sha256}`)
      } else {
        missing += 1
        console.log(`[skip] ${target.file} not found`)
      }
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error))
    }
  }

  if (errors.length > 0) {
    for (const error of errors) console.error(`[error] ${error}`)
    process.exitCode = 1
    return
  }
  console.log(`[done] patched=${patched} alreadyPatched=${alreadyPatched} missing=${missing}`)
}

if (require.main === module) {
  main()
}
