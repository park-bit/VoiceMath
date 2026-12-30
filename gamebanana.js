import { mkdir, open, readFile, rm, stat } from 'node:fs/promises'
import { createReadStream, createWriteStream } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { detectArchiveTool, extractArchive } from './archive.js'
import { createR2Cache } from './r2.js'
import { base, ext as pathExt, isBackingName, parseCueMeta, stem } from './packs.js'

const MB = 1024 * 1024
const metaLimit = 2 * MB
const cacheAge = 30 * 60 * 1000
const listCacheAge = 60 * 1000
const gameBanana = 'https://gamebanana.com'
const gameId = '20674'
export const categoryId = '44064'
export const categoryUrl = gameBanana + '/mods/cats/' + categoryId
const idPattern = /^[1-9]\d{0,9}$/
const sorts = new Map([
  ['new', 'Generic_Newest'],
  ['downloads', 'Generic_MostDownloaded'],
  ['likes', 'Generic_MostLiked'],
  ['views', 'Generic_MostViewed'],
  ['updated', 'Generic_LatestUpdated'],
  ['oldest', 'Generic_Oldest'],
  ['default', 'Generic_MostDownloaded']
])
const mimeByExt = {
  svg: 'image/svg+xml',
  wav: 'audio/wav', mp3: 'audio/mpeg', ogg: 'audio/ogg', opus: 'audio/ogg',
  flac: 'audio/flac', m4a: 'audio/mp4', aac: 'audio/aac', weba: 'audio/webm',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp',
  gif: 'image/gif', avif: 'image/avif', mp4: 'video/mp4', webm: 'video/webm',
  ogv: 'video/ogg', mov: 'video/quicktime', txt: 'text/plain; charset=utf-8',
  ini: 'text/plain; charset=utf-8', json: 'application/json; charset=utf-8'
}
const fail = (status,message) => { throw Object.assign(new Error(message),{status}) }

function parsePositiveMb(value, fallback) {
  const num = Number(value)
  return Number.isFinite(num) && num >= 16 && num <= 2048 ? Math.floor(num) * MB : fallback
}

function archiveExt(name) {
  const match = /\.(zip|rar|7z)$/i.exec(name || '')
  return match ? match[1].toLowerCase() : ''
}

export function profileId(link) {
  let url
  try { url = new URL(link) } catch { fail(400,'Paste a GameBanana mod page link.') }
  const match = /^\/mods\/([1-9]\d{0,9})\/?$/.exec(url.pathname)
  if (url.protocol !== 'https:' || !['gamebanana.com','www.gamebanana.com'].includes(url.host) ||
      url.username || url.password || !match) fail(400,'Use a GameBanana mod page link such as https://gamebanana.com/mods/12345.')
  return match[1]
}

function allowedDownload(url) {
  if (url.protocol !== 'https:' || url.port || url.username || url.password) return false
  if (url.hostname === 'gamebanana.com') return /^\/dl\/[1-9]\d{0,9}\/?$/.test(url.pathname)
  return /^(?:files(?:-cdn)?|filecache\d*)\.gamebanana\.com$/.test(url.hostname) && /^\/.*\.(?:zip|rar|7z)$/i.test(url.pathname)
}

function safeThumbnail(media) {
  const image = media?._aImages?.[0]
  if (!image?._sBaseUrl) return ''
  const file = image._sFile220 || image._sFile530 || image._sFile
  if (!file) return ''
  const candidate = image._sBaseUrl.replace(/\/$/, '') + '/' + file
  return /^https:\/\/images\.gamebanana\.com\/[\w./-]+$/i.test(candidate) ? candidate : ''
}

function safeImages(media) {
  const list = Array.isArray(media?._aImages) ? media._aImages : []
  const urls = []
  for (const image of list) {
    if (!image?._sBaseUrl) continue
    const file = image._sFile530 || image._sFile || image._sFile220
    if (!file) continue
    const candidate = image._sBaseUrl.replace(/\/$/, '') + '/' + file
    if (/^https:\/\/images\.gamebanana\.com\/[\w./-]+$/i.test(candidate) && !urls.includes(candidate)) {
      urls.push(candidate)
    }
    if (urls.length >= 8) break
  }
  return urls
}

function safeProfileUrl(link) {
  if (typeof link !== 'string') return ''
  return /^https:\/\/gamebanana\.com\/members\/[1-9]\d{0,9}\/?$/i.test(link) ? link : ''
}

function htmlToPlainText(raw) {
  if (typeof raw !== 'string') return ''
  const withBreaks = raw
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
  const decoded = withBreaks
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&#039;/gi, "'")
    .replace(/&#(\d+);/g, (_m, n) => {
      const code = Number(n)
      return code >= 32 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    })
  return decoded.replace(/\r/g, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, 4000)
}

function isDubCategory(data) {
  return String(data?._aGame?._idRow) === gameId &&
    (String(data?._aCategory?._idRow) === categoryId || String(data?._aSuperCategory?._idRow) === categoryId)
}

function fileMime(name) {
  const ext = name.split('.').pop().toLowerCase()
  return mimeByExt[ext] || 'application/octet-stream'
}

async function readWavDuration(handle, fileSize) {
  const headLen = Math.min(fileSize, 4096)
  if (headLen < 44) return null
  const buf = Buffer.alloc(headLen)
  const { bytesRead } = await handle.read(buf, 0, headLen, 0)
  if (bytesRead < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null
  let offset = 12
  let byteRate = 0
  let dataSize = 0
  while (offset + 8 <= bytesRead) {
    const id = buf.toString('ascii', offset, offset + 4)
    const size = buf.readUInt32LE(offset + 4)
    if (id === 'fmt ' && size >= 16 && offset + 8 + 12 <= bytesRead) {
      byteRate = buf.readUInt32LE(offset + 16)
    } else if (id === 'data') {
      dataSize = Math.min(size, Math.max(0, fileSize - (offset + 8)))
      break
    }
    offset += 8 + size + (size & 1)
  }
  if (!byteRate || !dataSize) return null
  const sec = dataSize / byteRate
  return Number.isFinite(sec) && sec > 0 && sec <= 900 ? sec : null
}

async function readOggDuration(handle, fileSize) {
  if (fileSize < 64) return null
  const headLen = Math.min(fileSize, 4096)
  const head = Buffer.alloc(headLen)
  const { bytesRead: headRead } = await handle.read(head, 0, headLen, 0)
  if (headRead < 36 || head.toString('ascii', 0, 4) !== 'OggS') return null
  let sampleRate = 0
  const vorbisAt = head.indexOf('\x01vorbis')
  if (vorbisAt >= 0 && vorbisAt + 16 <= headRead) {
    sampleRate = head.readUInt32LE(vorbisAt + 12)
  } else if (head.indexOf('OpusHead') >= 0) {
    sampleRate = 48000
  }
  if (!sampleRate) return null
  const tailLen = Math.min(fileSize, 65536)
  const tail = Buffer.alloc(tailLen)
  const { bytesRead: tailRead } = await handle.read(tail, 0, tailLen, fileSize - tailLen)
  for (let i = tailRead - 27; i >= 0; i--) {
    if (tail[i] === 0x4f && tail[i + 1] === 0x67 && tail[i + 2] === 0x67 && tail[i + 3] === 0x53) {
      const granule = tail.readBigUInt64LE(i + 6)
      if (granule === 0xffffffffffffffffn || granule === 0n) continue
      const sec = Number(granule) / sampleRate
      if (Number.isFinite(sec) && sec > 0 && sec <= 900) return sec
    }
  }
  return null
}

async function readAudioDuration(filePath, fileSize, extName) {
  if (extName !== 'wav' && extName !== 'ogg' && extName !== 'opus') return null
  const handle = await open(filePath, 'r').catch(() => null)
  if (!handle) return null
  try {
    return extName === 'wav'
      ? await readWavDuration(handle, fileSize)
      : await readOggDuration(handle, fileSize)
  } catch {
    return null
  } finally {
    await handle.close().catch(() => {})
  }
}

async function buildPackIndex(files) {
  const indexed = files.map((file, index) => ({ ...file, index }))
    .filter(file => {
      const name = base(file.name).toLowerCase()
      return !/^_made by /i.test(name) && !/^_icon\./i.test(name)
    })
    .sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }))
  const byPath = new Map(indexed.map(file => [file.name, file]))
  const video = indexed.find(file => file.type?.startsWith('video/')) || null
  const manifestFile = indexed.find(file => base(file.name).toLowerCase() === 'voicemath.json')

  const summarize = (cues, backing) => {
    const map = new Map()
    let totalAudioBytes = 0
    for (const cue of cues) {
      const name = cue.speaker || 'Voice'
      const cur = map.get(name) || { name, lines: 0, bytes: 0 }
      cur.lines++
      cur.bytes += cue.audioSize || 0
      map.set(name, cur)
      totalAudioBytes += cue.audioSize || 0
    }
    return {
      version: 1,
      backingIndex: backing ? backing.index : null,
      backingSize: backing ? backing.size : 0,
      videoIndex: video ? video.index : null,
      videoType: video ? video.type : null,
      videoSize: video ? video.size : 0,
      characters: [...map.values()].sort((a, b) => b.lines - a.lines || a.name.localeCompare(b.name)),
      totalAudioBytes,
      cues
    }
  }

  if (manifestFile && manifestFile.size <= 4 * MB) {
    try {
      const data = JSON.parse(await readFile(manifestFile.path, 'utf8'))
      if (data?.version === 1 && Array.isArray(data.lines) && data.lines.length) {
        const root = manifestFile.name.slice(0, manifestFile.name.lastIndexOf('/') + 1)
        const find = path => path ? byPath.get(root + path) || null : null
        const backing = find(data.backing)
        const cues = data.lines.map(line => {
          const orig = find(line.original)
          const img = find(line.image)
          const take = find(line.take)
          return {
            speaker: String(line.speaker || 'Voice'),
            text: String(line.text || ''),
            start: Number(line.start) || 0,
            duration: Number(line.duration) > 0 ? Number(line.duration) : 1,
            durationEstimated: false,
            audioIndex: orig ? orig.index : null,
            audioSize: orig ? orig.size : 0,
            audioType: orig ? orig.type : null,
            takeIndex: take ? take.index : null,
            takeSize: take ? take.size : 0,
            takeType: take ? take.type : null,
            imageIndex: img ? img.index : null,
            imageSize: img ? img.size : 0,
            imageType: img ? img.type : null,
            volume: Number.isFinite(line.volume) ? Math.max(0, Math.min(2, line.volume)) : 1,
            offset: Number.isFinite(line.offset) ? line.offset : 0
          }
        })
        return summarize(cues, backing)
      }
    } catch {}
  }

  const audio = indexed.filter(file => file.type?.startsWith('audio/'))
  const backing = audio.find(file => isBackingName(file.name)) || null
  const voiceFiles = audio.filter(file => file !== backing)
  if (!voiceFiles.length) return null
  const captions = indexed.filter(file => {
    const ext = pathExt(file.name)
    return (ext === 'txt' || ext === 'ini') && !/^_made by /i.test(base(file.name)) && file.size <= 4 * MB
  })
  const images = indexed.filter(file => file.type?.startsWith('image/') && !/^_icon$/i.test(stem(base(file.name))))

  const metaTexts = new Map()
  const readText = async file => {
    if (!metaTexts.has(file.path)) metaTexts.set(file.path, await readFile(file.path, 'utf8').catch(() => ''))
    return metaTexts.get(file.path)
  }

  const rawCues = []
  let hasTimestamps = false
  for (const file of voiceFiles) {
    const key = stem(file.name).toLowerCase()
    const match = candidates => {
      const matches = candidates.filter(candidate => stem(base(candidate.name)).toLowerCase() === base(key))
      return matches.length === 1 ? matches[0] : matches.find(candidate => stem(candidate.name).toLowerCase() === key)
    }
    const captionFile = match(captions)
    const rawCaption = captionFile ? (await readText(captionFile)).trim() : ''
    const meta = rawCaption ? parseCueMeta(rawCaption) : null
    const text = meta ? (meta.text ?? stem(base(file.name))) : (rawCaption || stem(base(file.name)))
    const label = !meta ? text.match(/^([^:\r\n]{1,50}):\s*([\s\S]*)$/) : null
    const imageFile = (meta?.image && images.find(img => base(img.name).toLowerCase() === base(meta.image).toLowerCase()))
      || match(images) || null
    const duration = await readAudioDuration(file.path, file.size, pathExt(file.name))
    if (meta?.start !== undefined) hasTimestamps = true
    rawCues.push({
      speaker: meta?.speaker || label?.[1] || 'Voice',
      text: label?.[2] ?? text,
      start: meta?.start,
      duration,
      durationEstimated: duration === null,
      audioIndex: file.index,
      audioSize: file.size,
      audioType: file.type,
      imageIndex: imageFile ? imageFile.index : null,
      imageSize: imageFile ? imageFile.size : 0,
      imageType: imageFile ? imageFile.type : null,
      volume: 1,
      offset: 0
    })
  }

  if (hasTimestamps) {
    rawCues.sort((a, b) => (a.start ?? Number.MAX_SAFE_INTEGER) - (b.start ?? Number.MAX_SAFE_INTEGER))
  }
  let cursor = 0
  for (let i = 0; i < rawCues.length; i++) {
    const cue = rawCues[i]
    const nextStart = rawCues[i + 1]?.start
    if (cue.start === undefined) cue.start = cursor
    if (cue.duration === null) {
      if (Number.isFinite(nextStart) && nextStart > cue.start) {
        cue.duration = Math.max(0.25, Math.min(60, nextStart - cue.start))
      } else {
        cue.duration = 2
      }
    }
    if (cue.start + cue.duration > 900) return null
    cursor = Math.max(cursor + cue.duration, cue.start + cue.duration)
  }
  return summarize(rawCues, backing)
}

async function bytes(response, limit) {
  if (!response.ok || !response.body) fail(response.status === 404 ? 404 : 502,'GameBanana could not return that file or mod.')
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body.cancel()
    fail(413,'This response is too large.')
  }
  const chunks = []
  let length = 0
  for await (const chunk of response.body) {
    length += chunk.byteLength
    if (length > limit) fail(413,'This response is too large.')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks,length)
}

async function saveStreamToFile(response, targetPath, limit, onProgress) {
  if (!response.ok || !response.body) fail(response.status === 404 ? 404 : 502,'GameBanana could not return that file.')
  const headerLength = Number(response.headers.get('content-length'))
  if (headerLength > limit) {
    await response.body.cancel()
    fail(413,'This pack exceeds the server download limit.')
  }
  const totalBytes = Number.isFinite(headerLength) && headerLength > 0 ? headerLength : 0
  let length = 0
  onProgress?.(0, totalBytes)
  const limiter = new Transform({
    transform(chunk, _encoding, callback) {
      length += chunk.byteLength
      if (length > limit) {
        callback(Object.assign(new Error('This pack exceeds the server download limit.'), { status: 413 }))
        return
      }
      onProgress?.(length, totalBytes)
      callback(null, chunk)
    }
  })
  await pipeline(Readable.fromWeb(response.body), limiter, createWriteStream(targetPath))
  return length
}

async function downloadParallel(url, targetPath, totalBytes, fetcher, onProgress) {
  const chunkSize = 2 * MB
  const stallMs = 12000
  const workers = Math.min(6, Math.ceil(totalBytes / chunkSize))
  const ranges = []
  for (let start = 0; start < totalBytes; start += chunkSize) {
    ranges.push({ start, end: Math.min(start + chunkSize - 1, totalBytes - 1) })
  }
  const handle = await open(targetPath, 'w')
  try {
    await handle.truncate(totalBytes)
  } finally {
    await handle.close()
  }
  let completed = 0
  const inFlight = new Map()
  const report = () => {
    let active = 0
    for (const value of inFlight.values()) active += value
    onProgress?.(completed + active, totalBytes)
  }
  let cursor = 0
  async function fetchRange(range, index) {
    let lastError
    for (let attempt = 0; attempt < 5; attempt++) {
      const controller = new AbortController()
      let stallTimer
      const resetStall = () => {
        clearTimeout(stallTimer)
        stallTimer = setTimeout(() => controller.abort(new Error('Chunk stalled.')), stallMs)
      }
      resetStall()
      try {
        inFlight.set(index, 0)
        const response = await fetcher(url, {
          headers: { Range: 'bytes=' + range.start + '-' + range.end },
          signal: controller.signal
        })
        if (response.status !== 206 || !response.body) {
          await response.body?.cancel()
          throw Object.assign(new Error('Range requests unavailable.'), { noRange: true })
        }
        const expected = range.end - range.start + 1
        let written = 0
        const checker = new Transform({
          transform(chunk, _encoding, callback) {
            resetStall()
            written += chunk.byteLength
            if (written > expected) {
              callback(new Error('Unexpected chunk size from GameBanana.'))
              return
            }
            inFlight.set(index, written)
            report()
            callback(null, chunk)
          }
        })
        await pipeline(Readable.fromWeb(response.body), checker, createWriteStream(targetPath, { flags: 'r+', start: range.start }), { signal: controller.signal })
        if (written !== expected) throw new Error('Incomplete chunk from GameBanana.')
        inFlight.delete(index)
        completed += written
        report()
        return
      } catch (error) {
        inFlight.delete(index)
        report()
        if (error.noRange) throw error
        lastError = error
      } finally {
        clearTimeout(stallTimer)
      }
    }
    throw lastError || new Error('Could not download chunk from GameBanana.')
  }
  async function worker() {
    while (cursor < ranges.length) {
      const index = cursor++
      await fetchRange(ranges[index], index)
    }
  }
  report()
  await Promise.all(Array.from({ length: workers }, worker))
}

function parseRange(header, totalSize) {
  if (!header || totalSize <= 0) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match) return { invalid: true }
  const [, startText, endText] = match
  if (!startText && !endText) return { invalid: true }
  let start, end
  if (!startText) {
    const suffix = Number(endText)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { invalid: true }
    start = Math.max(0, totalSize - suffix)
    end = totalSize - 1
  } else {
    start = Number(startText)
    end = endText ? Number(endText) : totalSize - 1
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= totalSize || start > end) {
      return { invalid: true }
    }
    end = Math.min(end, totalSize - 1)
  }
  return { start, end }
}

export function gameBananaImporter({
  approved = '',
  fetcher = fetch,
  cacheDir = process.env.VOICEMATH_CACHE_DIR || join(tmpdir(),'voicemath-gamebanana'),
  maxArchiveBytes = parsePositiveMb(process.env.VOICEMATH_MAX_PACK_MB, 1024 * MB),
  maxExpandedBytes = parsePositiveMb(process.env.VOICEMATH_MAX_EXPANDED_MB, 1280 * MB),
  cacheBytesLimit = parsePositiveMb(process.env.VOICEMATH_CACHE_MB, 1536 * MB),
  r2 = createR2Cache()
} = {}) {
  const allowed = new Set(approved.split(',').map(entry=>entry.trim()).filter(entry=>/^[1-9]\d{0,9}:[1-9]\d{0,9}$/.test(entry)))
  const restricted = allowed.size > 0
  const packs = new Map()
  const listCache = new Map()
  const profileCache = new Map()
  const r2ManifestCache = new Map()
  const r2ManifestTtl = 5 * 60 * 1000
  const loading = new Map()
  const uploading = new Set()
  const jobs = new Map()
  const jobTtl = 60 * 1000
  let metadataActive = 0
  let cacheBytes = 0
  const maxArchiveMb = Math.floor(maxArchiveBytes / MB)
  if (r2.enabled) r2.refreshIndex().catch(() => {})

  const canImport = (modId, fileId, inCategory) => restricted ? allowed.has(modId+':'+fileId) : inCategory

  function removePack(key) {
    const entry = packs.get(key)
    if (!entry) return
    packs.delete(key)
    cacheBytes = Math.max(0, cacheBytes - entry.size)
    rm(entry.dir, { recursive: true, force: true }).catch(() => {})
  }

  function sweep() {
    const now = Date.now()
    for (const [key, entry] of packs) {
      if (entry.expires <= now) removePack(key)
    }
    for (const [key, entry] of listCache) {
      if (entry.expires <= now) listCache.delete(key)
    }
    for (const [key, entry] of profileCache) {
      if (entry.expires <= now) profileCache.delete(key)
    }
    for (const [key, entry] of r2ManifestCache) {
      if (entry.expires <= now) r2ManifestCache.delete(key)
    }
    for (const [key, job] of jobs) {
      if ((job.stage === 'ready' || job.stage === 'error') && now - job.updatedAt > jobTtl) jobs.delete(key)
    }
  }

  function evictFor(needed) {
    sweep()
    while (cacheBytes + needed > cacheBytesLimit && packs.size) {
      const oldest = [...packs.entries()].sort((a,b) => a[1].accessed - b[1].accessed)[0]
      removePack(oldest[0])
    }
  }

  function isCached(modId) {
    sweep()
    if (r2.hasMod(modId)) return true
    for (const entry of packs.values()) {
      if (entry.modId === modId) return true
    }
    return false
  }

  async function mods({ page = 1, sort = 'new', query = '' } = {}) {
    const pageNum = Number(page)
    if (!Number.isInteger(pageNum) || pageNum < 1 || pageNum > 500) fail(400,'Invalid page number.')
    const sortKey = sorts.has(sort) ? sort : 'new'
    const search = typeof query === 'string' ? query.trim().slice(0, 80) : ''
    const cacheKey = sortKey + ':' + pageNum + ':' + search.toLowerCase()
    sweep()
    const hit = listCache.get(cacheKey)
    if (hit) {
      return { ...hit.data, mods: hit.data.mods.map(mod => ({ ...mod, cached: isCached(mod.id) })) }
    }
    if (metadataActive >= 4) fail(429,'GameBanana is busy. Try again in a moment.')
    metadataActive++
    try {
      let endpoint
      if (search) {
        const params = new URLSearchParams({ _nPage: String(pageNum), _sSort: sortKey === 'updated' ? 'updated' : 'new' })
        params.append('_aCategoryRowIds[]', categoryId)
        params.set('_sName', search)
        endpoint = gameBanana + '/apiv11/Game/' + gameId + '/Subfeed?' + params
      } else {
        const params = new URLSearchParams({ _nPerpage: '15', _nPage: String(pageNum), _sSort: sorts.get(sortKey) })
        params.set('_aFilters[Generic_Category]', categoryId)
        endpoint = gameBanana + '/apiv11/Mod/Index?' + params
      }
      const response = await fetcher(endpoint, {
        redirect: 'error', signal: AbortSignal.timeout(10000), headers: { Accept: 'application/json' }
      })
      const data = JSON.parse((await bytes(response, metaLimit)).toString('utf8'))
      const records = Array.isArray(data._aRecords) ? data._aRecords : []
      const meta = data._aMetadata || {}
      const items = records.flatMap(record => {
        const id = String(record?._idRow || '')
        if (!idPattern.test(id)) return []
        return [{
          id,
          name: String(record._sName || 'GameBanana mod'),
          url: gameBanana + '/mods/' + id,
          author: String(record._aSubmitter?._sName || ''),
          category: String(record._aSubCategory?._sName || 'Dub Mode'),
          thumbnail: safeThumbnail(record._aPreviewMedia),
          views: Number(record._nViewCount) || 0,
          dateAdded: Number(record._tsDateAdded) || 0,
          cached: isCached(id)
        }]
      })
      if (search) {
        if (sortKey === 'views') items.sort((a, b) => b.views - a.views)
        else if (sortKey === 'oldest') items.sort((a, b) => a.dateAdded - b.dateAdded)
      }
      const extraFormats = Boolean(await detectArchiveTool())
      const result = {
        categoryUrl,
        maxArchiveMb,
        formats: extraFormats ? ['zip', 'rar', '7z'] : ['zip'],
        page: pageNum,
        perPage: Number(meta._nPerpage) || 15,
        total: Number(meta._nRecordCount) || items.length,
        complete: Boolean(meta._bIsComplete),
        mods: items
      }
      if (listCache.size >= 64) listCache.delete(listCache.keys().next().value)
      listCache.set(cacheKey, { expires: Date.now() + listCacheAge, data: result })
      return result
    } catch (error) {
      if (error.status) throw error
      fail(502,'Could not load packs from GameBanana. Try again shortly.')
    } finally {
      metadataActive--
    }
  }

  async function profile(modId) {
    if (!idPattern.test(modId)) fail(400,'Invalid mod ID.')
    sweep()
    const hit = profileCache.get(modId)
    if (hit) {
      return {
        ...hit.data,
        files: hit.data.files.map(file => ({ ...file, cached: packs.has(modId + '-' + file.id) || r2.hasPack(modId + '-' + file.id) }))
      }
    }
    if (metadataActive>=4) fail(429,'GameBanana is busy. Try again in a moment.')
    metadataActive++
    try {
      const response = await fetcher(gameBanana+'/apiv11/Mod/'+modId+'/ProfilePage',{
        redirect:'error', signal:AbortSignal.timeout(10000), headers:{Accept:'application/json'}
      })
      const data = JSON.parse((await bytes(response,metaLimit)).toString('utf8'))
      const inCategory = isDubCategory(data)
      const extraFormats = Boolean(await detectArchiveTool())
      const list = Array.isArray(data._aFiles) ? data._aFiles : []
      const files = list.flatMap(file=>{
        const id = String(file._idRow)
        const name = String(file._sFile || '')
        const ext = archiveExt(name)
        if (!idPattern.test(id) || !ext) return []
        const supported = ext === 'zip' || extraFormats
        const size = Number(file._nFilesize)
        return [{
          id, name, ext,
          size: Number.isFinite(size)&&size>0?size:null,
          downloads: Number(file._nDownloadCount) || 0,
          description: typeof file._sDescription === 'string' ? file._sDescription.trim().slice(0, 200) : '',
          approved: supported && canImport(modId, id, inCategory),
          unsupportedFormat: !supported,
          tooLarge: size>maxArchiveBytes,
          cached: packs.has(modId+'-'+id) || r2.hasPack(modId+'-'+id)
        }]
      })
      const result = {
        modId,
        maxArchiveMb,
        formats: extraFormats ? ['zip', 'rar', '7z'] : ['zip'],
        name: String(data._sName||'GameBanana mod'),
        url: gameBanana + '/mods/' + modId,
        author: String(data._aSubmitter?._sName || ''),
        authorUrl: safeProfileUrl(data._aSubmitter?._sProfileUrl),
        category: String(data._aCategory?._sName || 'Dub Mode'),
        superCategory: String(data._aSuperCategory?._sName || ''),
        description: htmlToPlainText(data._sText),
        images: safeImages(data._aPreviewMedia),
        views: Number(data._nViewCount) || 0,
        likes: Number(data._nLikeCount) || 0,
        downloads: Number(data._nDownloadCount) || 0,
        dateAdded: Number(data._tsDateAdded) || 0,
        dateModified: Number(data._tsDateModified) || 0,
        inCategory,
        files
      }
      if (profileCache.size >= 64) profileCache.delete(profileCache.keys().next().value)
      profileCache.set(modId, { expires: Date.now() + listCacheAge, data: result })
      return result
    } catch (error) {
      if(error.status) throw error
      fail(502,'Could not read the GameBanana mod. Try again shortly.')
    } finally {
      metadataActive--
    }
  }

  function manifestFor(entry) {
    return {
      key: entry.key,
      modId: entry.modId,
      fileId: entry.fileId,
      name: entry.name,
      ...(entry.index ? { index: entry.index } : {}),
      files: entry.files.map((file, index) => ({
        index, name: file.name, size: file.size, type: file.type
      }))
    }
  }

  function jobSnapshot(job) {
    const manifest = job.stage === 'ready' && packs.has(job.key) ? manifestFor(packs.get(job.key)) : null
    return {
      key: job.key,
      modId: job.modId,
      fileId: job.fileId,
      name: job.name,
      archiveName: job.archiveName,
      stage: job.stage,
      source: job.source,
      downloadedBytes: job.downloadedBytes,
      totalBytes: job.totalBytes,
      extractedFiles: job.extractedFiles,
      totalFiles: job.totalFiles,
      extractedBytes: job.extractedBytes,
      startedAt: job.startedAt,
      updatedAt: job.updatedAt,
      error: job.error,
      manifest
    }
  }

  function getProgress(key) {
    sweep()
    if (!/^[1-9]\d{0,9}-[1-9]\d{0,9}$/.test(key)) fail(400,'Invalid pack key.')
    const job = jobs.get(key)
    if (job) return jobSnapshot(job)
    const entry = packs.get(key)
    if (entry) {
      return {
        key: entry.key, modId: entry.modId, fileId: entry.fileId, name: entry.name,
        archiveName: entry.name, stage: 'ready', source: 'server cache',
        downloadedBytes: entry.size, totalBytes: entry.size,
        extractedFiles: entry.files.length, totalFiles: entry.files.length,
        extractedBytes: entry.size, startedAt: entry.accessed, updatedAt: entry.accessed,
        error: null, manifest: manifestFor(entry)
      }
    }
    fail(404,'No active download found for this pack.')
  }

  async function fetchR2Manifest(key) {
    if (!r2.enabled) return null
    const hit = r2ManifestCache.get(key)
    if (hit && hit.expires > Date.now()) return hit.data
    const remote = await r2.getManifest(key)
    if (remote) {
      if (r2ManifestCache.size >= 64) r2ManifestCache.delete(r2ManifestCache.keys().next().value)
      r2ManifestCache.set(key, { expires: Date.now() + r2ManifestTtl, data: remote })
    }
    return remote
  }

  async function loadPack(modId, fileId, { asyncMode = false } = {}) {
    if (!idPattern.test(modId)) fail(400,'Invalid mod ID.')
    if (fileId !== undefined && fileId !== null && fileId !== '') {
      if (!idPattern.test(String(fileId))) fail(400,'Invalid file ID.')
      fileId = String(fileId)
    } else {
      fileId = ''
    }

    if (fileId && !restricted) {
      const fastKey = modId + '-' + fileId
      sweep()
      const fastLocal = packs.get(fastKey)
      if (fastLocal) {
        fastLocal.accessed = Date.now()
        fastLocal.expires = fastLocal.accessed + cacheAge
        const manifest = manifestFor(fastLocal)
        return asyncMode ? { key: fastKey, cached: true, stage: 'ready', manifest } : manifest
      }
      const fastRemote = r2ManifestCache.get(fastKey)
      if (fastRemote && fastRemote.expires > Date.now()) {
        return asyncMode ? { key: fastKey, cached: true, stage: 'ready', source: 'r2', manifest: fastRemote.data } : fastRemote.data
      }
    }

    const listing = await profile(modId)
    const file = fileId
      ? listing.files.find(entry => entry.id === fileId)
      : listing.files.find(entry => entry.approved && !entry.tooLarge)
    if (!file) {
      if (!listing.files.length) fail(404,'This mod does not include a supported archive file.')
      if (!fileId && listing.files.every(entry => entry.unsupportedFormat))
        fail(415,'This pack uses .' + listing.files[0].ext + '. Deploy with the Dockerfile (bsdtar/7z) to enable .rar and .7z support.')
      if (!fileId && listing.files.every(entry => entry.tooLarge))
        fail(413,'This pack exceeds the ' + maxArchiveMb + ' MiB server download limit.')
      if (!fileId && listing.files.every(entry => !entry.approved))
        fail(403, restricted
          ? 'No archive on this mod is enabled on this server.'
          : 'Only packs from the GameBanana Dub Mode category can be loaded.')
      fail(404,'The selected archive is no longer listed on this mod.')
    }
    if (file.unsupportedFormat) {
      fail(415,'This pack uses .' + file.ext + '. Deploy with the Dockerfile (bsdtar/7z) to enable .rar and .7z support.')
    }
    if (!file.approved) {
      fail(403, restricted
        ? 'This archive is not enabled on this server. Ask the server owner to add its mod and file IDs.'
        : 'Only packs from the GameBanana Dub Mode category can be loaded.')
    }
    if (file.tooLarge) fail(413,'Server downloads support archives up to ' + maxArchiveMb + ' MiB.')

    const key = modId + '-' + file.id
    sweep()
    const existing = packs.get(key)
    if (existing) {
      existing.accessed = Date.now()
      existing.expires = existing.accessed + cacheAge
      const manifest = manifestFor(existing)
      return asyncMode ? { key, cached: true, stage: 'ready', manifest } : manifest
    }
    if (r2.enabled) {
      try {
        const remote = await fetchR2Manifest(key)
        if (remote) {
          return asyncMode ? { key, cached: true, stage: 'ready', source: 'r2', manifest: remote } : remote
        }
      } catch (error) {
        console.error('R2 lookup failed for ' + key + ':', error.message)
      }
    }
    if (loading.has(key)) {
      if (asyncMode) return { key, cached: false, stage: jobs.get(key)?.stage || 'connecting', progress: jobSnapshot(jobs.get(key)) }
      const entry = await loading.get(key)
      return manifestFor(entry)
    }
    if (loading.size >= 2) fail(429,'The server is busy downloading other packs. Try again in a moment.')

    const nowStart = Date.now()
    const state = {
      key, modId, fileId: file.id,
      name: listing.name || file.name,
      archiveName: file.name,
      stage: 'connecting',
      source: 'gamebanana.com',
      downloadedBytes: 0,
      totalBytes: file.size || 0,
      extractedFiles: 0,
      totalFiles: 0,
      extractedBytes: 0,
      startedAt: nowStart,
      updatedAt: nowStart,
      error: null
    }
    jobs.set(key, state)

    const job = (async () => {
      const dir = join(cacheDir, key)
      const archivePath = join(cacheDir, key + '.' + file.ext)
      try {
        evictFor(file.size || 0)
        await mkdir(cacheDir, { recursive: true })
        let url = new URL(gameBanana + '/dl/' + file.id)
        let downloaded = false
        for (let hop = 0; hop < 6; hop++) {
          if (!allowedDownload(url)) fail(502,'GameBanana returned an unsupported download host.')
          state.source = url.hostname
          state.updatedAt = Date.now()
          const response = await fetcher(url, { redirect: 'manual', signal: AbortSignal.timeout(15 * 60 * 1000) })
          if ([301,302,303,307,308].includes(response.status)) {
            await response.body?.cancel()
            const target = response.headers.get('location')
            if (!target) break
            url = new URL(target, url)
          } else {
            const headerLength = Number(response.headers.get('content-length'))
            const acceptsRanges = /bytes/i.test(response.headers.get('accept-ranges') || '')
            state.stage = 'downloading'
            state.source = url.hostname
            state.startedAt = Date.now()
            state.updatedAt = state.startedAt
            const reportDownload = (done, total) => {
              state.downloadedBytes = done
              if (total > 0) state.totalBytes = total
              state.updatedAt = Date.now()
            }
            if (headerLength > maxArchiveBytes) {
              await response.body?.cancel()
              fail(413,'This pack exceeds the server download limit.')
            }
            if (acceptsRanges && headerLength >= 8 * MB && response.ok) {
              await response.body?.cancel()
              try {
                await downloadParallel(url, archivePath, headerLength, fetcher, reportDownload)
                downloaded = true
                break
              } catch (error) {
                if (!error.noRange) throw error
                const fallback = await fetcher(url, { redirect: 'error', signal: AbortSignal.timeout(15 * 60 * 1000) })
                await saveStreamToFile(fallback, archivePath, maxArchiveBytes, reportDownload)
                downloaded = true
                break
              }
            }
            await saveStreamToFile(response, archivePath, maxArchiveBytes, reportDownload)
            downloaded = true
            break
          }
        }
        if (!downloaded) fail(502,'GameBanana could not resolve the archive download.')

        state.stage = 'extracting'
        state.updatedAt = Date.now()
        await rm(dir, { recursive: true, force: true })
        let extracted
        try {
          extracted = await extractArchive(archivePath, dir, file.ext, {
            expandedLimit: maxExpandedBytes,
            onProgress: info => {
              if (info.extractedFiles !== undefined) state.extractedFiles = info.extractedFiles
              if (info.totalFiles !== undefined) state.totalFiles = info.totalFiles
              if (info.extractedBytes !== undefined) state.extractedBytes = info.extractedBytes
              state.updatedAt = Date.now()
            }
          })
        } catch (error) {
          if (error.status) throw error
          fail(422,'Could not unpack this archive. ' + error.message)
        } finally {
          await rm(archivePath, { force: true }).catch(() => {})
        }
        if (!extracted.length) fail(422,'This archive does not contain compatible voice pack files.')
        const totalSize = extracted.reduce((sum, item) => sum + item.size, 0)
        if (totalSize > cacheBytesLimit) fail(413,'This pack expands beyond the server cache limit.')
        evictFor(totalSize)
        const files = extracted.map(item => ({
          name: item.name,
          size: item.size,
          type: fileMime(item.name),
          path: item.path
        }))
        const index = await buildPackIndex(files).catch(() => null)
        const now = Date.now()
        const entry = {
          key, modId, fileId: file.id, name: listing.name || file.name,
          dir, size: totalSize, files, index, accessed: now, expires: now + cacheAge
        }
        packs.set(key, entry)
        cacheBytes += totalSize
        if (r2.enabled && !uploading.has(key) && !r2.hasPack(key)) {
          uploading.add(key)
          r2.uploadPack(entry)
            .catch(error => console.error('R2 upload failed for ' + key + ':', error.message))
            .finally(() => uploading.delete(key))
        }
        state.stage = 'ready'
        state.extractedFiles = files.length
        state.totalFiles = files.length
        state.extractedBytes = totalSize
        state.updatedAt = now
        return entry
      } catch (error) {
        await rm(archivePath, { force: true }).catch(() => {})
        await rm(dir, { recursive: true, force: true }).catch(() => {})
        state.stage = 'error'
        state.error = error.status ? error.message : 'Could not download the GameBanana pack on the server. Try again shortly.'
        state.updatedAt = Date.now()
        if (error.status) throw error
        fail(502, state.error)
      } finally {
        loading.delete(key)
      }
    })()

    loading.set(key, job)
    if (asyncMode) {
      job.catch(() => {})
      return { key, cached: false, stage: state.stage, progress: jobSnapshot(state) }
    }
    return manifestFor(await job)
  }

  async function openFile(key, indexText, rangeHeader) {
    sweep()
    if (!/^[1-9]\d{0,9}-[1-9]\d{0,9}$/.test(key) || !/^\d{1,4}$/.test(indexText)) {
      fail(400,'Invalid pack file reference.')
    }
    const entry = packs.get(key)
    const file = entry?.files[Number(indexText)]
    if (!entry || !file) {
      if (r2.enabled) {
        const remote = await r2.openObject(key, indexText, rangeHeader)
        if (remote) return remote
      }
      fail(404,'This pack is no longer cached on the server. Load it again.')
    }
    entry.accessed = Date.now()
    entry.expires = entry.accessed + cacheAge
    const info = await stat(file.path).catch(() => null)
    if (!info) {
      removePack(key)
      fail(404,'This pack is no longer cached on the server. Load it again.')
    }
    const totalSize = info.size
    const range = parseRange(rangeHeader, totalSize)
    if (range?.invalid) {
      throw Object.assign(new Error('Requested range is not satisfiable.'), { status: 416, totalSize })
    }
    if (range) {
      return {
        type: file.type,
        size: range.end - range.start + 1,
        totalSize,
        range,
        stream: createReadStream(file.path, { start: range.start, end: range.end })
      }
    }
    return {
      type: file.type,
      size: totalSize,
      totalSize,
      range: null,
      stream: createReadStream(file.path)
    }
  }

  async function getPackIndex(key) {
    sweep()
    if (!/^[1-9]\d{0,9}-[1-9]\d{0,9}$/.test(key)) fail(400,'Invalid pack key.')
    const entry = packs.get(key)
    if (entry) {
      entry.accessed = Date.now()
      entry.expires = entry.accessed + cacheAge
      if (entry.index === undefined) entry.index = await buildPackIndex(entry.files).catch(() => null)
      if (!entry.index) fail(404,'No character index is available for this pack.')
      return {
        key: entry.key, modId: entry.modId, fileId: entry.fileId, name: entry.name,
        characters: entry.index.characters,
        backingSize: entry.index.backingSize,
        totalAudioBytes: entry.index.totalAudioBytes,
        cueCount: entry.index.cues.length,
        hasVideo: entry.index.videoIndex !== null
      }
    }
    if (r2.enabled) {
      const remote = await fetchR2Manifest(key).catch(() => null)
      if (remote?.index) {
        return {
          key: remote.key || key,
          modId: remote.modId || key.split('-')[0],
          fileId: remote.fileId || key.split('-')[1],
          name: remote.name || 'Pack',
          characters: remote.index.characters,
          backingSize: remote.index.backingSize,
          totalAudioBytes: remote.index.totalAudioBytes,
          cueCount: remote.index.cues.length,
          hasVideo: remote.index.videoIndex !== null
        }
      }
    }
    fail(404,'This pack is not cached with a character index yet.')
  }

  async function openBundle(key, rawIndices) {
    sweep()
    if (!/^[1-9]\d{0,9}-[1-9]\d{0,9}$/.test(key)) fail(400,'Invalid pack key.')
    if (!Array.isArray(rawIndices) || !rawIndices.length || rawIndices.length > 2048) {
      fail(400,'Choose between 1 and 2048 files to bundle.')
    }
    const indices = [...new Set(rawIndices.map(Number))]
    if (indices.some(n => !Number.isInteger(n) || n < 0 || n > 9999)) {
      fail(400,'Invalid file index.')
    }
    const entry = packs.get(key)
    let fileList = entry?.files || null
    let fromR2 = false
    if (!fileList && r2.enabled) {
      const remote = await fetchR2Manifest(key)
      if (remote?.files) {
        fileList = remote.files
        fromR2 = true
      }
    }
    if (!fileList) fail(404,'This pack is no longer cached on the server. Load it again.')
    if (entry) {
      entry.accessed = Date.now()
      entry.expires = entry.accessed + cacheAge
    }
    const selected = []
    let totalSize = 0
    for (const index of indices) {
      const meta = fileList[index]
      if (!meta) fail(404,'A requested file is not part of this pack.')
      let size = meta.size || 0
      if (!fromR2) {
        const info = await stat(meta.path).catch(() => null)
        if (!info) {
          removePack(key)
          fail(404,'This pack is no longer cached on the server. Load it again.')
        }
        size = info.size
      }
      totalSize += 8 + size
      if (totalSize > maxExpandedBytes) fail(413,'Requested bundle exceeds the server limit.')
      selected.push({ index, size, meta })
    }

    async function* generate() {
      if (fromR2) {
        // Prefetch a small sliding window from object storage to hide per-file latency.
        const windowSize = Math.min(6, selected.length)
        const pending = new Map()
        let nextFetch = 0
        const startFetch = pos => {
          const item = selected[pos]
          const promise = (async () => {
            const remote = await r2.openObject(key, String(item.index))
            if (!remote) fail(404,'A requested file is missing from object storage.')
            const chunks = []
            for await (const chunk of remote.stream) chunks.push(chunk)
            return Buffer.concat(chunks)
          })()
          promise.catch(() => {})
          pending.set(pos, promise)
        }
        while (nextFetch < windowSize) startFetch(nextFetch++)
        for (let pos = 0; pos < selected.length; pos++) {
          const item = selected[pos]
          const data = await pending.get(pos)
          pending.delete(pos)
          if (nextFetch < selected.length) startFetch(nextFetch++)
          const header = Buffer.allocUnsafe(8)
          header.writeUInt32BE(item.index, 0)
          header.writeUInt32BE(data.byteLength, 4)
          yield header
          if (data.byteLength) yield data
        }
      } else {
        for (const item of selected) {
          const header = Buffer.allocUnsafe(8)
          header.writeUInt32BE(item.index, 0)
          header.writeUInt32BE(item.size, 4)
          yield header
          for await (const chunk of createReadStream(item.meta.path)) yield chunk
        }
      }
    }

    return { totalSize, stream: Readable.from(generate()) }
  }

  return { mods, profile, loadPack, getProgress, getPackIndex, openBundle, openFile, sweep }
}
