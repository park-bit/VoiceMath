import { mkdir, open, rm, stat } from 'node:fs/promises'
import { createReadStream, createWriteStream } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { detectArchiveTool, extractArchive } from './archive.js'
import { createR2Cache } from './r2.js'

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
      return {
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

  async function loadPack(modId, fileId, { asyncMode = false } = {}) {
    if (!idPattern.test(modId)) fail(400,'Invalid mod ID.')
    if (fileId !== undefined && fileId !== null && fileId !== '') {
      if (!idPattern.test(String(fileId))) fail(400,'Invalid file ID.')
      fileId = String(fileId)
    } else {
      fileId = ''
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
        const remote = await r2.getManifest(key)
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
        const now = Date.now()
        const entry = {
          key, modId, fileId: file.id, name: listing.name || file.name,
          dir, size: totalSize, files, accessed: now, expires: now + cacheAge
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

  return { mods, profile, loadPack, getProgress, openFile, sweep }
}
