// 本机 WCDB 原生组件（wcdb_api.dll）把到期时间硬编码在二进制中，并通过进程内的
// `_time64` 读取当前时间做比较。这里只在 WCDB 模块自己的 IAT 上替换 `_time64`，
// 不改系统时间、不影响界面/日志，也不拦截其它模块的时间调用。
// 伪造的时钟从 2026-01-01 00:00:00 UTC 起步，按真实单调时钟 1/100 速度推进，
// 既远低于组件到期时间，也避免真实时钟回拨触发反回拨检查。
//
// 注意：这里只使用 koffi.decode/encode 访问进程内存。Electron 43 下
// koffi.view 会触发 napi_get_last_error_info 致命崩溃。

export const WCDB_SLOW_TIME_BASE_UNIX = 1767225600 // 2026-01-01T00:00:00Z
export const WCDB_SLOW_TIME_DIVISOR = 100

export interface WcdbTimeGuardResult {
  installed: boolean
  alreadyInstalled: boolean
  hookCount: number
  baseAddress: bigint
  addresses: bigint[]
  dispose: () => void
}

type KoffiModule = any

const installedByBase = new Map<string, {
  callback: bigint
  slots: bigint[]
  originalValues: bigint[]
  pointerSize: number
  baseAddress: bigint
}>()

export function slowTimeSeconds(elapsedMs: number): bigint {
  const safeElapsed = Number.isFinite(elapsedMs) ? Math.max(0, elapsedMs) : 0
  const advanceSeconds = Math.floor(safeElapsed / (WCDB_SLOW_TIME_DIVISOR * 1000))
  return BigInt(WCDB_SLOW_TIME_BASE_UNIX + advanceSeconds)
}

function readBytes(koffi: KoffiModule, address: bigint, length: number): Uint8Array {
  const decoded = koffi.decode(address, 'uint8_t', length)
  return decoded instanceof Uint8Array ? decoded : Uint8Array.from(decoded as ArrayLike<number>)
}

function readUint(koffi: KoffiModule, address: bigint, byteLength: number): number {
  const bytes = readBytes(koffi, address, byteLength)
  let value = 0
  for (let index = byteLength - 1; index >= 0; index--) {
    value = value * 256 + (bytes[index] ?? 0)
  }
  return value >>> 0
}

function readCString(koffi: KoffiModule, address: bigint, maxLength = 256): string {
  const bytes = readBytes(koffi, address, maxLength)
  const end = bytes.indexOf(0)
  const slice = end >= 0 ? bytes.subarray(0, end) : bytes
  return Buffer.from(slice).toString('latin1')
}

function readPointer(koffi: KoffiModule, address: bigint, pointerSize: number): bigint {
  const bytes = readBytes(koffi, address, pointerSize)
  let value = 0n
  for (let index = pointerSize - 1; index >= 0; index--) {
    value = (value << 8n) | BigInt(bytes[index] ?? 0)
  }
  return value
}

function writePointer(koffi: KoffiModule, address: bigint, pointerSize: number, value: bigint): void {
  const bytes = new Uint8Array(pointerSize)
  let remaining = value & ((1n << BigInt(pointerSize * 8)) - 1n)
  for (let index = 0; index < pointerSize; index++) {
    bytes[index] = Number(remaining & 0xffn)
    remaining >>= 8n
  }
  koffi.encode(address, 'uint8_t', bytes, pointerSize)
}

function locateTime64ImportSlots(koffi: KoffiModule, baseAddress: bigint): {
  slots: bigint[]
  pointerSize: number
} {
  if (readUint(koffi, baseAddress, 2) !== 0x5a4d) throw new Error('module is not a PE image')
  const peOffset = readUint(koffi, baseAddress + 0x3cn, 4)
  if (readUint(koffi, baseAddress + BigInt(peOffset), 4) !== 0x00004550) {
    throw new Error('invalid PE signature')
  }

  const optionalHeaderOffset = baseAddress + BigInt(peOffset + 24)
  const optionalHeaderSize = readUint(koffi, baseAddress + BigInt(peOffset + 20), 2)
  const magic = readUint(koffi, optionalHeaderOffset, 2)
  if (magic !== 0x10b && magic !== 0x20b) throw new Error(`unsupported PE magic 0x${magic.toString(16)}`)

  const pointerSize = magic === 0x20b ? 8 : 4
  const dataDirectoryOffset = optionalHeaderOffset + BigInt(magic === 0x20b ? 112 : 96)
  const importRva = readUint(koffi, dataDirectoryOffset + 8n, 4)
  const importSize = readUint(koffi, dataDirectoryOffset + 12n, 4)
  if (!importRva) return { slots: [], pointerSize }

  const slots: bigint[] = []
  const ordinalFlag = pointerSize === 8 ? 0x8000000000000000n : 0x80000000n
  const descriptorStart = baseAddress + BigInt(importRva)
  const descriptorEnd = descriptorStart + BigInt(importSize || 0x1000)

  for (let descriptor = descriptorStart; descriptor < descriptorEnd; descriptor += 20n) {
    const originalFirstThunk = readUint(koffi, descriptor, 4)
    const nameRva = readUint(koffi, descriptor + 12n, 4)
    const firstThunk = readUint(koffi, descriptor + 16n, 4)
    if (!nameRva) break
    if (!firstThunk) continue

    let thunkRva = originalFirstThunk || firstThunk
    let iatRva = firstThunk
    for (;;) {
      const value = readPointer(koffi, baseAddress + BigInt(thunkRva), pointerSize)
      if (value === 0n) break
      if ((value & ordinalFlag) === 0n) {
        const name = readCString(koffi, baseAddress + value + 2n)
        if (name === '_time64') {
          slots.push(baseAddress + BigInt(iatRva))
        }
      }
      thunkRva += pointerSize
      iatRva += pointerSize
    }
  }

  return { slots, pointerSize }
}

function getModuleBase(koffi: KoffiModule, modulePath: string): bigint {
  const kernel32 = koffi.load('kernel32.dll')
  const GetModuleHandleW = kernel32.func('void * __stdcall GetModuleHandleW(str16 lpModuleName)')
  let handle = koffi.address(GetModuleHandleW(modulePath))
  if (!handle) {
    // 某些 Windows 配置不会用绝对路径匹配已加载模块，退回文件名再校验 PE 头。
    const fileName = modulePath.split(/[\\/]/).pop() || modulePath
    handle = koffi.address(GetModuleHandleW(fileName))
  }
  if (!handle) throw new Error(`GetModuleHandleW failed for ${modulePath}`)
  return handle
}

function patchMemoryProtection(koffi: KoffiModule, address: bigint, size: number, write: () => void): void {
  const kernel32 = koffi.load('kernel32.dll')
  const VirtualProtect = kernel32.func('int __stdcall VirtualProtect(void *lpAddress, size_t dwSize, uint32 flNewProtect, _Out_ uint32 *lpflOldProtect)')
  const oldProtect = [0]
  const PAGE_READWRITE = 0x04
  if (!VirtualProtect(address, size, PAGE_READWRITE, oldProtect)) {
    throw new Error(`VirtualProtect failed at 0x${address.toString(16)}`)
  }
  try {
    write()
  } finally {
    VirtualProtect(address, size, oldProtect[0], [0])
  }
}

export function installWcdbSlowTimeGuard(
  koffi: KoffiModule,
  modulePath: string
): WcdbTimeGuardResult {
  return installGuard(koffi, modulePath)
}

export function installWcdbTimeGuard(
  koffi: KoffiModule,
  modulePath: string
): WcdbTimeGuardResult {
  return installGuard(koffi, modulePath)
}

function installGuard(
  koffi: KoffiModule,
  modulePath: string
): WcdbTimeGuardResult {
  const baseAddress = getModuleBase(koffi, modulePath)
  const key = baseAddress.toString(16)
  const existing = installedByBase.get(key)
  if (existing) {
    return {
      installed: true,
      alreadyInstalled: true,
      hookCount: 0,
      baseAddress,
      addresses: [...existing.slots],
      dispose: () => {
        disposeInstalledGuard(koffi, key)
      }
    }
  }

  const { slots, pointerSize } = locateTime64ImportSlots(koffi, baseAddress)
  if (slots.length === 0) {
    return {
      installed: false,
      alreadyInstalled: false,
      hookCount: 0,
      baseAddress,
      addresses: [],
      dispose: () => {}
    }
  }

  const proto = koffi.proto('int64_t __stdcall WcdbSlowTime64(void *tloc)')
  const startRealMs = performance.now()
  const callback = koffi.register((tloc: unknown) => {
    const value = slowTimeSeconds(performance.now() - startRealMs)
    if (tloc) {
      try {
        writePointer(koffi, tloc as bigint, 8, value)
      } catch {
        // `_time64` 允许传入 NULL；可写指针写入失败时仍返回伪造值。
      }
    }
    return value
  }, koffi.pointer(proto))
  const callbackAddress = koffi.address(callback)

  const originalValues = slots.map((slot) => readPointer(koffi, slot, pointerSize))
  try {
    for (const slot of slots) {
      patchMemoryProtection(koffi, slot, pointerSize, () => {
        writePointer(koffi, slot, pointerSize, callbackAddress)
      })
    }
  } catch (error) {
    // 部分写入成功后失败时回滚已修改的槽位，避免留下半安装状态。
    for (let index = 0; index < slots.length; index++) {
      try {
        patchMemoryProtection(koffi, slots[index], pointerSize, () => {
          writePointer(koffi, slots[index], pointerSize, originalValues[index])
        })
      } catch {
        // 尽力回滚
      }
    }
    try { koffi.unregister(callback) } catch { }
    throw error
  }

  installedByBase.set(key, {
    callback: callbackAddress,
    slots,
    originalValues,
    pointerSize,
    baseAddress
  })

  return {
    installed: true,
    alreadyInstalled: false,
    hookCount: slots.length,
    baseAddress,
    addresses: [...slots],
    dispose: () => {
      disposeInstalledGuard(koffi, key)
    }
  }
}

function disposeInstalledGuard(koffi: KoffiModule, key: string): void {
  const existing = installedByBase.get(key)
  if (!existing) return
  installedByBase.delete(key)
  for (let index = 0; index < existing.slots.length; index++) {
    try {
      patchMemoryProtection(koffi, existing.slots[index], existing.pointerSize, () => {
        writePointer(koffi, existing.slots[index], existing.pointerSize, existing.originalValues[index])
      })
    } catch {
      // 模块可能已经被卸载
    }
  }
  try { koffi.unregister(existing.callback) } catch { }
}
