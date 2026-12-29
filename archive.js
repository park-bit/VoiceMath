import { createReadStream, createWriteStream } from 'node:fs'
import { lstat, mkdir, open, readdir, rename, rm } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { createInflateRaw } from 'node:zlib'

const runFile = promisify(execFile)
const MB = 1024 * 1024
const metaFileLimit = 4 * MB
const allowedExts = new Set([
  'svg', 'wav', 'mp3', 'ogg', 'opus', 'flac', 'm4a', 'aac', 'weba',
  'jpg', 'jpeg', 'png', 'webp', 'gif', 'avif',
  'mp4', 'webm', 'ogv', 'mov', 'txt', 'ini', 'json'
])
const textExts = new Set(['txt', 'ini', 'json'])
const extOf = name => {
  const dot = name.lastIndexOf('.')
  return dot === -1 ? '' : name.slice(dot + 1).toLowerCase()
}

export function isUnsafePath(name) {
  if (!name || name.length > 512 || /[\x00-\x1f\x7f]/.test(name)) return true
  if (name.startsWith('/') || name.startsWith('\\') || /^[a-zA-Z]:/.test(name)) return true
  return name.split(/[/\\]/).some(part => part === '..')
}

export function isPackEntry(name) {
  if (isUnsafePath(name)) return false
  if (/(^|[/\\])(\.|__MACOSX)/.test(name)) return false
  return allowedExts.has(extOf(name))
}

let cachedTool
export async function detectArchiveTool() {
  if (cachedTool !== undefined) return cachedTool
  const candidates = [
    { cmd: 'bsdtar', args: ['--version'], kind: 'bsdtar', match: /bsdtar|libarchive/i },
    { cmd: 'tar', args: ['--version'], kind: 'bsdtar', match: /bsdtar|libarchive/i },
    { cmd: '7z', args: [], kind: '7z', match: /7-zip/i }
  ]
  for (const candidate of candidates) {
    try {
      const { stdout, stderr } = await runFile(candidate.cmd, candidate.args, { timeout: 3000 })
      if (candidate.match.test(stdout + stderr)) {
        cachedTool = { cmd: candidate.cmd, kind: candidate.kind }
        return cachedTool
      }
    } catch {}
  }
  cachedTool = null
  return null
}

function byteCounter(limit, totalState, totalLimit) {
  let entryBytes = 0
  return new Transform({
    transform(chunk, _encoding, callback) {
      entryBytes += chunk.byteLength
      totalState.bytes += chunk.byteLength
      if (entryBytes > limit || totalState.bytes > totalLimit) {
        callback(Object.assign(new Error('This pack expands beyond the import size limit.'), { status: 413 }))
        return
      }
      callback(null, chunk)
    }
  })
}

async function readAt(handle, length, position) {
  const buffer = Buffer.allocUnsafe(length)
  let offset = 0
  while (offset < length) {
    const { bytesRead } = await handle.read(buffer, offset, length - offset, position + offset)
    if (!bytesRead) throw new Error('Unexpected end of ZIP archive.')
    offset += bytesRead
  }
  return buffer
}

function parseZip64Extra(extra, entry) {
  let offset = 0
  while (offset + 4 <= extra.length) {
    const id = extra.readUInt16LE(offset)
    const size = extra.readUInt16LE(offset + 2)
    offset += 4
    if (offset + size > extra.length) break
    if (id === 0x0001) {
      let cursor = offset
      if (entry.uncompressedSize === 0xffffffff && cursor + 8 <= offset + size) {
        entry.uncompressedSize = Number(extra.readBigUInt64LE(cursor))
        cursor += 8
      }
      if (entry.compressedSize === 0xffffffff && cursor + 8 <= offset + size) {
        entry.compressedSize = Number(extra.readBigUInt64LE(cursor))
        cursor += 8
      }
      if (entry.localOffset === 0xffffffff && cursor + 8 <= offset + size) {
        entry.localOffset = Number(extra.readBigUInt64LE(cursor))
      }
      break
    }
    offset += size
  }
}

export async function extractZipStream(archivePath, outDir, { expandedLimit, maxEntries = 2048, onProgress }) {
  const handle = await open(archivePath, 'r')
  const files = []
  try {
    const fileSize = (await handle.stat()).size
    if (fileSize < 22) throw new Error('Invalid ZIP archive.')
    const tailLen = Math.min(fileSize, 65557)
    const tailStart = fileSize - tailLen
    const tail = await readAt(handle, tailLen, tailStart)
    let eocdPos = -1
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50 && i + 22 + tail.readUInt16LE(i + 20) === tail.length) {
        eocdPos = i
        break
      }
    }
    if (eocdPos === -1) throw new Error('ZIP directory not found.')

    let entryCount = tail.readUInt16LE(eocdPos + 10)
    let cdSize = tail.readUInt32LE(eocdPos + 12)
    let cdOffset = tail.readUInt32LE(eocdPos + 16)

    if ((entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) && eocdPos >= 20) {
      const locPos = eocdPos - 20
      if (tail.readUInt32LE(locPos) === 0x07064b50) {
        const zip64Offset = Number(tail.readBigUInt64LE(locPos + 8))
        if (zip64Offset + 56 <= fileSize) {
          const z64 = await readAt(handle, 56, zip64Offset)
          if (z64.readUInt32LE(0) === 0x06064b50) {
            entryCount = Number(z64.readBigUInt64LE(32))
            cdSize = Number(z64.readBigUInt64LE(40))
            cdOffset = Number(z64.readBigUInt64LE(48))
          }
        }
      }
    }

    if (!Number.isSafeInteger(cdSize) || !Number.isSafeInteger(cdOffset) || cdSize > 64 * MB || cdOffset + cdSize > fileSize) {
      throw new Error('Invalid ZIP central directory.')
    }

    const cd = await readAt(handle, cdSize, cdOffset)
    const entries = []
    let pos = 0
    let declaredBytes = 0
    for (let i = 0; i < entryCount && pos + 46 <= cd.length; i++) {
      if (cd.readUInt32LE(pos) !== 0x02014b50) throw new Error('Corrupt ZIP central directory entry.')
      const flags = cd.readUInt16LE(pos + 8)
      const method = cd.readUInt16LE(pos + 10)
      const compressedSize = cd.readUInt32LE(pos + 20)
      const uncompressedSize = cd.readUInt32LE(pos + 24)
      const nameLen = cd.readUInt16LE(pos + 28)
      const extraLen = cd.readUInt16LE(pos + 30)
      const commentLen = cd.readUInt16LE(pos + 32)
      const localOffset = cd.readUInt32LE(pos + 42)
      const next = pos + 46 + nameLen + extraLen + commentLen
      if (next > cd.length) throw new Error('Truncated ZIP central directory entry.')
      const rawName = cd.subarray(pos + 46, pos + 46 + nameLen)
      const name = rawName.toString('utf8').replaceAll('\\', '/')
      const extra = cd.subarray(pos + 46 + nameLen, pos + 46 + nameLen + extraLen)
      pos = next
      if (name.endsWith('/') || !isPackEntry(name)) continue
      if (flags & 1) throw new Error('Encrypted ZIP archives are not supported.')
      if (method !== 0 && method !== 8) throw new Error('Unsupported ZIP compression method.')
      const entry = { name, method, compressedSize, uncompressedSize, localOffset }
      if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
        parseZip64Extra(extra, entry)
      }
      if (!Number.isSafeInteger(entry.compressedSize) || !Number.isSafeInteger(entry.uncompressedSize) ||
          !Number.isSafeInteger(entry.localOffset) || entry.compressedSize < 0 || entry.uncompressedSize < 0) {
        throw new Error('Invalid ZIP entry size.')
      }
      if (entries.length >= maxEntries) throw new Error('This pack contains too many files.')
      const isText = textExts.has(extOf(name))
      if (isText && entry.uncompressedSize > metaFileLimit) throw new Error('Oversized caption or manifest.')
      declaredBytes += entry.uncompressedSize
      if (declaredBytes > expandedLimit) throw new Error('This pack expands beyond the import size limit.')
      entries.push(entry)
    }

    await mkdir(outDir, { recursive: true })
    onProgress?.({ extractedFiles: 0, totalFiles: entries.length, extractedBytes: 0 })
    const totalState = { bytes: 0 }
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]
      if (entry.localOffset + 30 > fileSize) throw new Error('Invalid ZIP entry offset.')
      const lfh = await readAt(handle, 30, entry.localOffset)
      if (lfh.readUInt32LE(0) !== 0x04034b50) throw new Error('Invalid ZIP local file header.')
      const dataStart = entry.localOffset + 30 + lfh.readUInt16LE(26) + lfh.readUInt16LE(28)
      if (dataStart + entry.compressedSize > fileSize) throw new Error('Truncated ZIP entry data.')
      const outPath = join(outDir, String(i))
      const limit = textExts.has(extOf(entry.name)) ? metaFileLimit : expandedLimit
      const before = totalState.bytes
      if (entry.compressedSize === 0) {
        const out = await open(outPath, 'w')
        await out.close()
      } else {
        const input = createReadStream(archivePath, { start: dataStart, end: dataStart + entry.compressedSize - 1 })
        const counter = byteCounter(limit, totalState, expandedLimit)
        const output = createWriteStream(outPath)
        if (entry.method === 0) {
          await pipeline(input, counter, output)
        } else {
          await pipeline(input, createInflateRaw(), counter, output)
        }
      }
      files.push({ name: entry.name, size: totalState.bytes - before, path: outPath })
      onProgress?.({ extractedFiles: i + 1, totalFiles: entries.length, extractedBytes: totalState.bytes })
    }
    return files
  } finally {
    await handle.close()
  }
}

async function listToolEntries(archivePath, tool) {
  if (tool.kind === 'bsdtar') {
    const { stdout } = await runFile(tool.cmd, ['-tf', archivePath], { timeout: 30000, maxBuffer: 8 * MB })
    return stdout.split(/\r?\n/).filter(Boolean).map(line => line.replaceAll('\\', '/'))
  }
  const { stdout } = await runFile(tool.cmd, ['l', '-slt', archivePath], { timeout: 30000, maxBuffer: 16 * MB })
  const names = []
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith('Path = ')) names.push(line.slice(7).replaceAll('\\', '/'))
  }
  return names.slice(1)
}

async function collectExtracted(root, prefix, outDir, state, files, onProgress) {
  const entries = await readdir(root)
  for (const name of entries) {
    const full = join(root, name)
    const rel = prefix ? prefix + '/' + name : name
    const info = await lstat(full)
    if (info.isSymbolicLink()) continue
    if (info.isDirectory()) {
      await collectExtracted(full, rel, outDir, state, files, onProgress)
      continue
    }
    if (!info.isFile() || !isPackEntry(rel)) continue
    if (files.length >= state.maxEntries) throw new Error('This pack contains too many files.')
    if (textExts.has(extOf(rel)) && info.size > metaFileLimit) throw new Error('Oversized caption or manifest.')
    state.bytes += info.size
    if (state.bytes > state.expandedLimit) throw new Error('This pack expands beyond the import size limit.')
    const outPath = join(outDir, String(files.length))
    await rename(full, outPath)
    files.push({ name: rel, size: info.size, path: outPath })
    onProgress?.({ extractedFiles: files.length, totalFiles: state.totalFiles, extractedBytes: state.bytes })
  }
}

async function extractWithTool(archivePath, outDir, tool, { expandedLimit, maxEntries = 2048, onProgress }) {
  const names = await listToolEntries(archivePath, tool)
  if (names.length > maxEntries * 4) throw new Error('This archive contains too many entries.')
  for (const name of names) {
    if (isUnsafePath(name)) throw new Error('This archive contains unsafe file paths.')
  }
  const totalFiles = names.filter(name => !name.endsWith('/') && isPackEntry(name)).length
  onProgress?.({ extractedFiles: 0, totalFiles, extractedBytes: 0 })
  const rawDir = join(outDir, '_raw')
  await mkdir(rawDir, { recursive: true })
  try {
    if (tool.kind === 'bsdtar') {
      await runFile(tool.cmd, ['-xf', archivePath, '-C', rawDir], { timeout: 120000, maxBuffer: 4 * MB })
    } else {
      await runFile(tool.cmd, ['x', '-y', '-bd', '-o' + rawDir, archivePath], { timeout: 120000, maxBuffer: 4 * MB })
    }
    const files = []
    await collectExtracted(rawDir, '', outDir, { bytes: 0, expandedLimit, maxEntries, totalFiles }, files, onProgress)
    return files
  } finally {
    await rm(rawDir, { recursive: true, force: true }).catch(() => {})
  }
}

export async function extractArchive(archivePath, outDir, ext, options) {
  if (ext === 'zip') return extractZipStream(archivePath, outDir, options)
  const tool = await detectArchiveTool()
  if (!tool) {
    throw Object.assign(new Error('This server only supports .zip archives. Install bsdtar or 7z to enable .' + ext + '.'), { status: 415 })
  }
  return extractWithTool(archivePath, outDir, tool, options)
}
