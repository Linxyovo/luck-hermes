import { deflateRawSync, inflateRawSync } from 'node:zlib'

export type ZipEntryInput = {
  name: string
  data: Buffer
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[i] = c >>> 0
  }
  return table
})()

export function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

export function assertSafeZipEntryName(rawName: string): string {
  if (!rawName || rawName.includes('\0') || rawName.includes('\\')) {
    throw Error('压缩包含非法路径分隔符，已拒绝')
  }
  if (rawName.startsWith('/') || /^[A-Za-z]:/.test(rawName)) {
    throw Error('压缩包含绝对路径，已拒绝')
  }
  const parts = rawName.split('/')
  if (parts.some((p) => !p || p === '.' || p === '..')) {
    throw Error('压缩包含路径穿越片段，已拒绝')
  }
  return parts.join('/')
}

/**
 * Pure-Node standard ZIP builder (Deflate / Store + UTF-8 flag + IEEE CRC-32).
 */
export function createZip(entries: readonly ZipEntryInput[]): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const cleanName = assertSafeZipEntryName(entry.name)
    const nameBuf = Buffer.from(cleanName, 'utf8')
    const raw = entry.data
    const sum = crc32(raw)
    const deflated = raw.length > 0 ? deflateRawSync(raw, { level: 6 }) : raw
    const useDeflate = raw.length > 0 && deflated.length < raw.length
    const method = useDeflate ? 8 : 0
    const body = useDeflate ? deflated : raw

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0) // local file header signature
    local.writeUInt16LE(20, 4) // version needed
    local.writeUInt16LE(0x0800, 6) // UTF-8 filename flag
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(0, 10) // mod time
    local.writeUInt16LE(0x5821, 12) // deterministic valid DOS date
    local.writeUInt32LE(sum, 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)

    localParts.push(local, nameBuf, body)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0) // central dir header signature
    central.writeUInt16LE(0x0314, 4) // version made by (Unix, 2.0)
    central.writeUInt16LE(20, 6) // version needed
    central.writeUInt16LE(0x0800, 8) // UTF-8 flag
    central.writeUInt16LE(method, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0x5821, 14)
    central.writeUInt32LE(sum, 16)
    central.writeUInt32LE(body.length, 20)
    central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38) // regular file mode
    central.writeUInt32LE(offset, 42)

    centralParts.push(central, nameBuf)
    offset += local.length + nameBuf.length + body.length
  }

  const centralBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...localParts, centralBuf, eocd])
}

/**
 * Pure-Node Fail-Closed ZIP reader with Zip-Slip, symlink, CRC-32, and zip-bomb checks.
 */
export function readZip(
  buf: Buffer,
  limits: { maxEntries?: number; maxTotalBytes?: number; maxEntryBytes?: number } = {},
): Map<string, Buffer> {
  const maxEntries = limits.maxEntries ?? 2000
  const maxTotalBytes = limits.maxTotalBytes ?? 512 * 1024 * 1024
  const maxEntryBytes = limits.maxEntryBytes ?? maxTotalBytes
  if (buf.length < 22) throw Error('数据包 ZIP 结构不完整')

  let eocdOffset = -1
  const minPos = Math.max(0, buf.length - 65557)
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(i + 20)
      if (i + 22 + commentLen === buf.length) {
        eocdOffset = i
        break
      }
    }
  }
  if (eocdOffset < 0) throw Error('数据包不是合法的 ZIP 归档')

  const totalEntries = buf.readUInt16LE(eocdOffset + 10)
  const cdSize = buf.readUInt32LE(eocdOffset + 12)
  const cdOffset = buf.readUInt32LE(eocdOffset + 16)
  if (totalEntries > maxEntries) throw Error('数据包内文件数量超过安全上限')
  if (cdOffset + cdSize > eocdOffset) throw Error('数据包目录区越界损坏')

  const result = new Map<string, Buffer>()
  let cursor = cdOffset
  let totalUncompressed = 0

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > cdOffset + cdSize || buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw Error('数据包中央目录损坏')
    }
    const method = buf.readUInt16LE(cursor + 10)
    const expectedCrc = buf.readUInt32LE(cursor + 16)
    const compSize = buf.readUInt32LE(cursor + 20)
    const uncompSize = buf.readUInt32LE(cursor + 24)
    const nameLen = buf.readUInt16LE(cursor + 28)
    const extraLen = buf.readUInt16LE(cursor + 30)
    const commentLen = buf.readUInt16LE(cursor + 32)
    const externalAttr = buf.readUInt32LE(cursor + 38)
    const localOffset = buf.readUInt32LE(cursor + 42)

    const nameEnd = cursor + 46 + nameLen
    if (nameEnd + extraLen + commentLen > cdOffset + cdSize) {
      throw Error('数据包条目元数据越界')
    }
    const rawName = buf.subarray(cursor + 46, nameEnd).toString('utf8')
    cursor = nameEnd + extraLen + commentLen

    const unixMode = (externalAttr >>> 16) & 0o170000
    if (unixMode === 0o120000) {
      throw Error('数据包包含符号链接条目，已拒绝')
    }
    if (rawName.endsWith('/')) continue

    const cleanName = assertSafeZipEntryName(rawName)
    if (result.has(cleanName)) {
      throw Error('数据包存在重复文件路径，已拒绝')
    }

    if (localOffset + 30 > cdOffset || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw Error('数据包本地文件头损坏')
    }
    const localNameLen = buf.readUInt16LE(localOffset + 26)
    const localExtraLen = buf.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    const dataEnd = dataStart + compSize
    if (dataEnd > cdOffset) {
      throw Error('数据包文件数据越界')
    }
    const compressed = buf.subarray(dataStart, dataEnd)

    if (uncompSize > maxEntryBytes) {
      throw Error(`压缩包单文件超过安全上限：${cleanName}`)
    }
    const maxAllowed = Math.min(maxEntryBytes, maxTotalBytes - totalUncompressed) + 1
    let data: Buffer
    if (method === 0) {
      data = Buffer.from(compressed)
    } else if (method === 8) {
      data = inflateRawSync(compressed, { maxOutputLength: maxAllowed })
    } else {
      throw Error(`不支持的数据包压缩方式：${method}`)
    }
    if (data.length > maxEntryBytes) {
      throw Error(`压缩包单文件解压超过安全上限：${cleanName}`)
    }

    if (data.length !== uncompSize) {
      throw Error('数据包解压长度与元数据不符')
    }
    totalUncompressed += data.length
    if (totalUncompressed > maxTotalBytes) {
      throw Error('数据包解压总体积超过安全上限')
    }
    if (crc32(data) !== expectedCrc) {
      throw Error(`数据包文件校验和失败：${cleanName}`)
    }
    result.set(cleanName, data)
  }

  return result
}
