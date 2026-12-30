import { unpackFiles, isIgnoredPackAsset } from './packs.js'

async function api(path, options, signal) {
  const response = await fetch('/api/gamebanana/' + path, { ...options, signal })
  if (!response.ok) {
    const details = await response.json().catch(() => null)
    throw new Error(details?.error || 'The GameBanana server is unavailable.')
  }
  return response
}

async function post(path, data, signal) {
  return (await api(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data)
  }, signal)).json()
}

function formatSize(size) {
  if (!Number.isFinite(size) || size <= 0) return '0 B'
  if (size < 1024) return size + ' B'
  if (size < 1024 * 1024) return (size / 1024).toFixed(0) + ' KB'
  return (size / (1024 * 1024)).toFixed(size >= 10 * 1024 * 1024 ? 1 : 2) + ' MB'
}

function formatEta(bytesLeft, bytesPerSec) {
  if (!bytesPerSec || bytesPerSec <= 0 || !bytesLeft || bytesLeft <= 0) return ''
  const secs = Math.ceil(bytesLeft / bytesPerSec)
  if (secs < 60) return '~' + secs + 's left'
  const mins = Math.floor(secs / 60)
  return '~' + mins + 'm ' + (secs % 60) + 's left'
}

async function readStreamBytes(response, onChunk) {
  if (!response.body?.getReader) {
    const data = new Uint8Array(await response.arrayBuffer())
    onChunk(data.byteLength)
    return data
  }
  const reader = response.body.getReader()
  const chunks = []
  let received = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    received += value.byteLength
    onChunk(value.byteLength)
  }
  const merged = new Uint8Array(received)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged
}

async function readBundleStream(response, totalExpected, onBytes) {
  if (!response.body?.getReader) {
    const raw = new Uint8Array(await response.arrayBuffer())
    onBytes?.(raw.byteLength)
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
    const out = new Map()
    let offset = 0
    while (offset + 8 <= raw.byteLength) {
      const idx = view.getUint32(offset, false)
      const len = view.getUint32(offset + 4, false)
      offset += 8
      out.set(idx, raw.subarray(offset, offset + len))
      offset += len
    }
    return out
  }
  const reader = response.body.getReader()
  const out = new Map()
  let header = new Uint8Array(8)
  let headerLen = 0
  let currentIndex = -1
  let currentSize = 0
  let currentChunks = null
  let currentRead = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    onBytes?.(value.byteLength)
    let pos = 0
    while (pos < value.byteLength) {
      if (currentIndex < 0) {
        const take = Math.min(8 - headerLen, value.byteLength - pos)
        header.set(value.subarray(pos, pos + take), headerLen)
        headerLen += take
        pos += take
        if (headerLen === 8) {
          const dv = new DataView(header.buffer, header.byteOffset, 8)
          currentIndex = dv.getUint32(0, false)
          currentSize = dv.getUint32(4, false)
          headerLen = 0
          if (currentSize === 0) {
            out.set(currentIndex, new Uint8Array(0))
            currentIndex = -1
          } else {
            currentChunks = new Uint8Array(currentSize)
            currentRead = 0
          }
        }
      } else {
        const take = Math.min(currentSize - currentRead, value.byteLength - pos)
        currentChunks.set(value.subarray(pos, pos + take), currentRead)
        currentRead += take
        pos += take
        if (currentRead === currentSize) {
          out.set(currentIndex, currentChunks)
          currentChunks = null
          currentIndex = -1
        }
      }
    }
  }
  if (currentIndex >= 0 || headerLen > 0) throw new Error('Incomplete pack stream from server.')
  return out
}

async function decodeMissingDurations(lines, signal) {
  const missing = lines.filter(line => line.durationEstimated && line.original)
  if (!missing.length || !globalThis.OfflineAudioContext) return
  const decoder = new OfflineAudioContext(1, 1, 44100)
  let cursor = 0
  async function worker() {
    while (cursor < missing.length) {
      signal?.throwIfAborted()
      const line = missing[cursor++]
      try {
        const buffer = await decoder.decodeAudioData(await line.original.arrayBuffer())
        if (Number.isFinite(buffer.duration) && buffer.duration > 0) {
          line.duration = buffer.duration
          line.durationEstimated = false
        }
      } catch {}
    }
  }
  await Promise.all(Array.from({ length: Math.min(8, missing.length) }, worker))
}

function fileEndpoint(manifest, index) {
  const entry = manifest.files[index]
  if (typeof entry?.url === 'string' && entry.url.startsWith('https://')) return entry.url
  return '/api/gamebanana/file/' + manifest.key + '/' + index
}

async function fetchSelectedFiles(manifest, indices, onProgress, signal, sourceLabel) {
  const unique = [...new Set(indices.filter(i => Number.isInteger(i) && manifest.files[i]))]
  const totalBytes = unique.reduce((sum, i) => sum + (manifest.files[i].size || 0), 0)
  const startedAt = Date.now()
  const blobs = new Map()
  if (!unique.length) {
    onProgress?.({ loadedBytes: 0, totalBytes: 0, done: 0, totalFiles: 0, startedAt, sourceLabel })
    return blobs
  }
  const allDirect = unique.every(i => typeof manifest.files[i].url === 'string' && manifest.files[i].url.startsWith('https://'))
  let loadedBytes = 0
  let done = 0
  if (allDirect) {
    onProgress?.({ loadedBytes: 0, totalBytes, done: 0, totalFiles: unique.length, startedAt, sourceLabel })
    let cursor = 0
    async function worker() {
      while (cursor < unique.length) {
        const idx = unique[cursor++]
        const meta = manifest.files[idx]
        const response = await fetch(meta.url, { signal })
        if (!response.ok) throw new Error('Could not load cached pack file from cloud storage.')
        const bytes = await readStreamBytes(response, delta => {
          loadedBytes += delta
          onProgress?.({ loadedBytes, totalBytes, done, totalFiles: unique.length, startedAt, sourceLabel, currentFile: meta.name })
        })
        blobs.set(idx, bytes)
        done++
        onProgress?.({ loadedBytes, totalBytes, done, totalFiles: unique.length, startedAt, sourceLabel, currentFile: meta.name })
      }
    }
    await Promise.all(Array.from({ length: Math.min(8, unique.length) }, worker))
    return blobs
  }

  const bundleTotal = totalBytes + unique.length * 8
  onProgress?.({ loadedBytes: 0, totalBytes: bundleTotal, done: 0, totalFiles: unique.length, startedAt, sourceLabel })
  const response = await api('bundle/' + manifest.key, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ indices: unique })
  }, signal)
  const bundled = await readBundleStream(response, bundleTotal, delta => {
    loadedBytes += delta
    onProgress?.({ loadedBytes, totalBytes: bundleTotal, done, totalFiles: unique.length, startedAt, sourceLabel })
  })
  onProgress?.({ loadedBytes: bundleTotal, totalBytes: bundleTotal, done: unique.length, totalFiles: unique.length, startedAt, sourceLabel })
  return bundled
}

async function loadFromManifest(manifest, onProgress, signal, { characters = null } = {}) {
  const fromDirect = manifest.files.some(file => typeof file.url === 'string' && file.url.startsWith('https://'))
  const sourceLabel = fromDirect ? 'Cloud cache → Browser' : manifest.source === 'r2' ? 'Cloud cache (via server) → Browser' : 'Server cache → Browser'

  if (manifest.index?.version === 1 && Array.isArray(manifest.index.cues) && manifest.index.cues.length) {
    const idxData = manifest.index
    const chosen = Array.isArray(characters) ? new Set(characters) : null
    const needed = []
    if (idxData.backingIndex !== null && idxData.backingIndex !== undefined) needed.push(idxData.backingIndex)
    for (const cue of idxData.cues) {
      const wanted = !chosen || chosen.has(cue.speaker || 'Voice')
      if (!wanted) continue
      if (cue.audioIndex !== null && cue.audioIndex !== undefined) needed.push(cue.audioIndex)
      if (cue.takeIndex !== null && cue.takeIndex !== undefined) needed.push(cue.takeIndex)
    }
    const fetched = await fetchSelectedFiles(manifest, needed, onProgress, signal, sourceLabel)
    const blobFor = (fileIndex, fallbackType) => {
      if (fileIndex === null || fileIndex === undefined) return undefined
      const bytes = fetched.get(fileIndex)
      if (!bytes) return undefined
      return new Blob([bytes], { type: manifest.files[fileIndex]?.type || fallbackType || 'application/octet-stream' })
    }
    const lines = idxData.cues.map(cue => {
      const origBlob = blobFor(cue.audioIndex, cue.audioType)
      const takeBlob = blobFor(cue.takeIndex, cue.takeType)
      return {
        start: cue.start,
        duration: cue.duration,
        durationEstimated: Boolean(cue.durationEstimated),
        speaker: cue.speaker || 'Voice',
        text: cue.text || '',
        volume: Number.isFinite(cue.volume) ? cue.volume : 1,
        offset: Number.isFinite(cue.offset) ? cue.offset : 0,
        original: origBlob,
        originalUrl: cue.audioIndex !== null && cue.audioIndex !== undefined ? fileEndpoint(manifest, cue.audioIndex) : undefined,
        originalType: cue.audioType || undefined,
        take: takeBlob,
        imageUrl: cue.imageIndex !== null && cue.imageIndex !== undefined ? fileEndpoint(manifest, cue.imageIndex) : undefined,
        imageType: cue.imageType || undefined
      }
    })
    await decodeMissingDurations(lines, signal)
    const project = {
      id: 'gb-' + manifest.key,
      packKey: manifest.key,
      name: manifest.name,
      selectedCharacters: chosen ? [...chosen] : null,
      lines,
      backing: blobFor(idxData.backingIndex, 'audio/mpeg'),
      videoUrl: idxData.videoIndex !== null && idxData.videoIndex !== undefined ? fileEndpoint(manifest, idxData.videoIndex) : undefined,
      videoType: idxData.videoType || undefined
    }
    return project
  }

  let streamedVideo = null
  const list = manifest.files.filter(file => {
    if (isIgnoredPackAsset(file.name)) return false
    if (file.type?.startsWith('video/')) {
      if (!streamedVideo) {
        streamedVideo = {
          url: fileEndpoint(manifest, file.index),
          type: file.type,
          size: file.size || 0
        }
      }
      return false
    }
    return file.type?.startsWith('audio/') || file.type?.startsWith('image/') || /\.(txt|ini|json)$/i.test(file.name)
  })
  const fetched = await fetchSelectedFiles(manifest, list.map(file => file.index), onProgress, signal, sourceLabel)
  const files = Object.create(null)
  for (const file of list) {
    const bytes = fetched.get(file.index)
    if (bytes) files[file.name] = bytes
  }
  const project = await unpackFiles(files, manifest.name)
  project.packKey = manifest.key
  if (streamedVideo && !project.video) {
    project.videoUrl = streamedVideo.url
    project.videoType = streamedVideo.type
  }
  return project
}

async function fetchManifestForPack(modId, fileId, { signal, onServerProgress } = {}) {
  const start = await post('load', { ...(fileId ? { modId, fileId } : { modId }), async: true }, signal)
  if (start.manifest) return start.manifest
  if (start.progress) onServerProgress?.(start.progress)
  while (!signal?.aborted) {
    await wait(350, signal)
    const progress = await (await api('progress/' + start.key, {}, signal)).json()
    if (progress.stage === 'error') throw new Error(progress.error || 'Could not download pack on the server.')
    if (progress.stage === 'ready') return progress.manifest
    onServerProgress?.(progress)
  }
  return null
}

function buildCharSummary(characters, selectedSet, backingSize) {
  let lines = 0
  let bytes = backingSize || 0
  for (const ch of characters) {
    if (selectedSet.has(ch.name)) {
      lines += ch.lines
      bytes += ch.bytes || 0
    }
  }
  return { lines, bytes }
}

function renderCharCheckboxes(container, characters, selectedSet, onChange) {
  container.replaceChildren()
  for (const ch of characters) {
    const label = document.createElement('label')
    label.className = 'gb-char-item'
    const check = document.createElement('input')
    check.type = 'checkbox'
    check.checked = selectedSet.has(ch.name)
    check.onchange = () => {
      if (check.checked) selectedSet.add(ch.name)
      else selectedSet.delete(ch.name)
      onChange()
    }
    const name = document.createElement('span')
    name.textContent = ch.name
    const meta = document.createElement('small')
    meta.textContent = ch.lines + (ch.lines === 1 ? ' line' : ' lines') + ' · ' + formatSize(ch.bytes || 0)
    label.append(check, name, meta)
    container.append(label)
  }
}

function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => {
      clearTimeout(timer)
      reject(new DOMException('Cancelled.', 'AbortError'))
    }, { once: true })
  })
}

export function gameBananaBrowser(onImport, { onVideoHint } = {}) {
  const pageEl = document.getElementById('packs-page')
  if (!pageEl) return { open: () => {}, close: () => {} }
  const navButton = document.getElementById('nav-packs')
  const backButton = document.getElementById('gb-back-studio')
  const form = document.getElementById('gb-search')
  const status = document.getElementById('gb-status')
  const cancelButton = document.getElementById('gb-cancel')
  const showProgressButton = document.getElementById('gb-show-progress')
  const grid = document.getElementById('gb-grid')
  const filesBox = document.getElementById('gb-files')
  const detailView = document.getElementById('gb-detail')
  const detailBack = document.getElementById('gb-detail-back')
  const detailLink = document.getElementById('gb-detail-link')
  const detailImg = document.getElementById('gb-detail-img')
  const detailThumbs = document.getElementById('gb-detail-thumbs')
  const detailTitle = document.getElementById('gb-detail-title')
  const detailMeta = document.getElementById('gb-detail-meta')
  const detailDesc = document.getElementById('gb-detail-desc')
  const detailFiles = document.getElementById('gb-detail-files')
  const dViews = document.getElementById('gb-d-views')
  const dLikes = document.getElementById('gb-d-likes')
  const dDl = document.getElementById('gb-d-dl')
  const dDate = document.getElementById('gb-d-date')
  const pagesBar = document.getElementById('gb-pages')
  const prevButton = document.getElementById('gb-prev')
  const nextButton = document.getElementById('gb-next')
  const pageLabel = document.getElementById('gb-page-label')

  const progressView = document.getElementById('gb-progress')
  const progTitle = document.getElementById('gb-prog-title')
  const progFile = document.getElementById('gb-prog-file')
  const progError = document.getElementById('gb-prog-error')
  const charPicker = document.getElementById('gb-char-picker')
  const charSummary = document.getElementById('gb-char-summary')
  const charList = document.getElementById('gb-char-list')
  const charAll = document.getElementById('gb-char-all')
  const charNone = document.getElementById('gb-char-none')
  const charLoad = document.getElementById('gb-char-load')
  const progBack = document.getElementById('gb-prog-back')
  const progCancel = document.getElementById('gb-prog-cancel')
  const barWrap = progressView.querySelector('.gb-bar')
  const barFill = document.getElementById('gb-bar-fill')
  const statStage = document.getElementById('gb-stat-stage')
  const statPct = document.getElementById('gb-stat-pct')
  const statBytes = document.getElementById('gb-stat-bytes')
  const statSpeed = document.getElementById('gb-stat-speed')
  const statSource = document.getElementById('gb-stat-source')
  const statFiles = document.getElementById('gb-stat-files')
  const stepItems = [...progressView.querySelectorAll('.gb-steps li')]

  let page = 1
  let totalPages = 1
  let selectedCard
  let controller
  let hasActiveJob = false
  let loadedOnce = false
  let lastModId = null
  const validSorts = ['new', 'downloads', 'likes', 'views', 'updated', 'oldest']

  const packsDetailMatch = () => /^\/packs\/([1-9]\d{0,9})\/?$/.exec(location.pathname)
  const isPacksPath = () => /^\/packs\/?$/.test(location.pathname) || Boolean(packsDetailMatch())

  function syncUrl() {
    if (!/^\/packs\/?$/.test(location.pathname)) return
    const params = new URLSearchParams()
    const q = form.elements.q.value.trim()
    const sort = form.elements.sort.value
    if (q) params.set('q', q)
    if (sort && sort !== 'new') params.set('sort', sort)
    if (page > 1) params.set('page', String(page))
    const query = params.toString()
    history.replaceState(null, '', '/packs/' + (query ? '?' + query : ''))
  }

  function readUrl() {
    const params = new URLSearchParams(location.search)
    form.elements.q.value = params.get('q') || ''
    const sort = params.get('sort')
    if (sort && validSorts.includes(sort)) form.elements.sort.value = sort
    const parsedPage = Number(params.get('page'))
    return Number.isInteger(parsedPage) && parsedPage > 0 ? parsedPage : 1
  }

  function renderPage() {
    const detailMatch = packsDetailMatch()
    const open = isPacksPath()
    pageEl.hidden = !open
    document.body.classList.toggle('show-packs', open)
    if (navButton) {
      if (open) navButton.setAttribute('aria-current', 'page')
      else navButton.removeAttribute('aria-current')
    }
    if (!open) return
    if (detailMatch) {
      const modId = detailMatch[1]
      if (!hasActiveJob) openDetail(modId)
      return
    }
    if (hasActiveJob) {
      showMode('progress')
      return
    }
    showMode('list')
    if (!loadedOnce) {
      loadedOnce = true
      fetchList(readUrl())
    }
  }

  function navigate(path) {
    if (location.pathname !== path) history.pushState(null, '', path)
    renderPage()
    window.scrollTo(0, 0)
  }

  function showMode(mode) {
    const isProgress = mode === 'progress'
    const isDetail = mode === 'detail'
    progressView.hidden = !isProgress
    detailView.hidden = !isDetail
    pageEl.classList.toggle('one-pack', isProgress || isDetail)
    form.hidden = isProgress || isDetail
    grid.hidden = isProgress || isDetail
    pagesBar.hidden = isProgress || isDetail
    if (isProgress || isDetail) filesBox.hidden = true
    showProgressButton.hidden = isProgress || !hasActiveJob
  }

  function formatDate(ts) {
    if (!ts) return '-'
    try {
      return new Date(ts * 1000).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
    } catch {
      return '-'
    }
  }

  function formatCount(n) {
    return (Number(n) || 0).toLocaleString()
  }

  async function openDetail(modId, previewMod = null) {
    const signal = resetAbort()
    lastModId = modId
    showMode('detail')
    filesBox.hidden = true
    detailTitle.textContent = previewMod?.name || 'Loading pack…'
    detailMeta.textContent = previewMod ? [previewMod.category, previewMod.author].filter(Boolean).join(' · ') : ''
    detailDesc.textContent = ''
    detailFiles.replaceChildren()
    detailThumbs.replaceChildren()
    detailThumbs.hidden = true
    detailImg.hidden = !previewMod?.thumbnail
    if (previewMod?.thumbnail) detailImg.src = previewMod.thumbnail
    detailLink.href = 'https://gamebanana.com/mods/' + modId
    dViews.textContent = dLikes.textContent = dDl.textContent = '-'
    dDate.textContent = '-'
    status.textContent = 'Loading pack details…'
    try {
      const listing = await post('profile', { modId }, signal)
      if (signal.aborted) return
      detailTitle.textContent = listing.name
      detailLink.href = listing.url || ('https://gamebanana.com/mods/' + modId)
      detailMeta.replaceChildren()
      const catText = [listing.superCategory, listing.category].filter(Boolean).join(' › ')
      if (catText) detailMeta.append(catText)
      if (listing.author) {
        if (catText) detailMeta.append(' · by ')
        if (listing.authorUrl) {
          const authorLink = document.createElement('a')
          authorLink.href = listing.authorUrl
          authorLink.target = '_blank'
          authorLink.rel = 'noopener'
          authorLink.textContent = listing.author
          detailMeta.append(authorLink)
        } else detailMeta.append(listing.author)
      }
      dViews.textContent = formatCount(listing.views)
      dLikes.textContent = formatCount(listing.likes)
      dDl.textContent = formatCount(listing.downloads)
      dDate.textContent = formatDate(listing.dateModified || listing.dateAdded)
      detailDesc.textContent = listing.description || ''

      const images = Array.isArray(listing.images) && listing.images.length
        ? listing.images
        : (previewMod?.thumbnail ? [previewMod.thumbnail] : [])
      detailImg.hidden = !images.length
      if (images.length) {
        detailImg.src = images[0]
        detailImg.alt = listing.name
      }
      detailThumbs.replaceChildren()
      detailThumbs.hidden = images.length <= 1
      if (images.length > 1) {
        images.forEach((src, i) => {
          const btn = document.createElement('button')
          btn.type = 'button'
          btn.setAttribute('aria-current', i === 0 ? 'true' : 'false')
          btn.setAttribute('aria-label', 'Preview image ' + (i + 1))
          const thumb = document.createElement('img')
          thumb.src = src
          thumb.alt = ''
          btn.append(thumb)
          btn.onclick = () => {
            detailImg.src = src
            for (const other of detailThumbs.querySelectorAll('button')) {
              other.setAttribute('aria-current', other === btn ? 'true' : 'false')
            }
          }
          detailThumbs.append(btn)
        })
      }

      detailFiles.replaceChildren()
      const maxMb = listing.maxArchiveMb || 1024
      if (!listing.files.length) {
        const empty = document.createElement('p')
        empty.textContent = 'No supported archive files (.zip/.rar/.7z) are listed on this mod.'
        empty.style.color = 'var(--muted-foreground)'
        detailFiles.append(empty)
      } else {
        for (const file of listing.files) {
          const row = document.createElement('div')
          row.className = 'gb-file-row'
          const meta = document.createElement('div')
          meta.className = 'gb-file-meta'
          const nameLine = document.createElement('strong')
          nameLine.textContent = file.name
          const extBadge = document.createElement('span')
          extBadge.className = 'gb-file-badge'
          extBadge.textContent = file.ext || 'archive'
          nameLine.append(extBadge)
          if (file.cached) {
            const cacheBadge = document.createElement('span')
            cacheBadge.className = 'gb-file-badge'
            cacheBadge.textContent = 'Cached'
            nameLine.append(cacheBadge)
          }
          const sub = document.createElement('span')
          const bits = []
          if (file.size) bits.push(formatSize(file.size))
          if (file.downloads) bits.push(formatCount(file.downloads) + ' downloads')
          sub.textContent = bits.join(' · ')
          meta.append(nameLine, sub)
          if (file.description) {
            const desc = document.createElement('em')
            desc.textContent = file.description
            meta.append(desc)
          }
          const action = document.createElement('button')
          action.type = 'button'
          action.className = 'box'
          let chosenChars = null
          let inlinePickerReady = false
          let hostBtn = null
          const actionsWrap = document.createElement('div')
          actionsWrap.className = 'gb-file-actions'
          if (file.unsupportedFormat) {
            action.disabled = true
            action.textContent = 'Needs Docker for .' + (file.ext || 'rar')
            actionsWrap.append(action)
          } else if (file.tooLarge) {
            action.disabled = true
            action.textContent = 'Over ' + maxMb + ' MB limit'
            actionsWrap.append(action)
          } else if (!file.approved) {
            action.disabled = true
            action.textContent = 'Outside Dub Mode'
            actionsWrap.append(action)
          } else {
            action.className = 'primary'
            action.textContent = file.cached ? 'Open in studio' : 'Load in studio'
            action.onclick = () => openPack(listing.modId, file.id, null, {
              modName: listing.name,
              fileName: file.name,
              characters: chosenChars,
              skipPicker: inlinePickerReady
            })
            hostBtn = document.createElement('button')
            hostBtn.type = 'button'
            hostBtn.className = 'box gb-host-btn'
            hostBtn.textContent = 'Create room'
            hostBtn.onclick = () => openPack(listing.modId, file.id, null, {
              modName: listing.name,
              fileName: file.name,
              characters: chosenChars,
              skipPicker: inlinePickerReady,
              multiplayer: true
            })
            actionsWrap.append(action, hostBtn)
          }
          row.append(meta, actionsWrap)
          if (!action.disabled && file.cached) {
            const charsBox = document.createElement('div')
            charsBox.className = 'gb-file-chars'
            charsBox.hidden = true
            row.append(charsBox)
            const packKey = listing.modId + '-' + file.id
            api('index/' + packKey, {}, signal)
              .then(r => r.json())
              .then(idx => {
                if (signal.aborted || !Array.isArray(idx.characters) || idx.characters.length <= 1) return
                inlinePickerReady = true
                  const selected = new Set(idx.characters.map(c => c.name))
                  const head = document.createElement('div')
                  head.className = 'gb-char-head'
                  const titleWrap = document.createElement('div')
                  const labelEl = document.createElement('strong')
                  labelEl.textContent = 'Characters to load'
                  const sumEl = document.createElement('span')
                  titleWrap.append(labelEl, sumEl)
                  const quick = document.createElement('div')
                  quick.className = 'gb-char-quick'
                  const allBtn = document.createElement('button')
                  allBtn.type = 'button'
                  allBtn.className = 'text-link'
                  allBtn.textContent = 'All'
                  const noneBtn = document.createElement('button')
                  noneBtn.type = 'button'
                  noneBtn.className = 'text-link'
                  noneBtn.textContent = 'None'
                  quick.append(allBtn, noneBtn)
                  head.append(titleWrap, quick)
                  const listEl = document.createElement('div')
                  listEl.className = 'gb-char-list'
                  const refreshSummary = () => {
                    const { lines, bytes } = buildCharSummary(idx.characters, selected, idx.backingSize)
                    const allSelected = selected.size === idx.characters.length
                    chosenChars = allSelected ? null : [...selected]
                    const empty = selected.size === 0
                    action.disabled = empty
                    if (hostBtn) hostBtn.disabled = empty
                    const backingNote = idx.backingSize ? ' (incl. ' + formatSize(idx.backingSize) + ' backing)' : ''
                    sumEl.textContent = empty
                      ? 'Select at least 1 character'
                      : lines + (lines === 1 ? ' line' : ' lines') + ' · ' + formatSize(bytes) + backingNote
                    action.textContent = empty ? 'Select a character' : 'Open in studio (' + formatSize(bytes) + ')'
                  }
                  allBtn.onclick = () => {
                    for (const ch of idx.characters) selected.add(ch.name)
                    renderCharCheckboxes(listEl, idx.characters, selected, refreshSummary)
                    refreshSummary()
                  }
                  noneBtn.onclick = () => {
                    selected.clear()
                    renderCharCheckboxes(listEl, idx.characters, selected, refreshSummary)
                    refreshSummary()
                  }
                  renderCharCheckboxes(listEl, idx.characters, selected, refreshSummary)
                  refreshSummary()
                  charsBox.append(head, listEl)
                  charsBox.hidden = false
                })
                .catch(() => {})
          }
          detailFiles.append(row)
        }
      }
      status.textContent = ''
    } catch (error) {
      if (!signal.aborted) status.textContent = error.message
    } finally {
      if (controller?.signal === signal) {
        controller = null
        setBusy(false)
      }
    }
  }

  function setSteps(activeStep, completed = []) {
    for (const item of stepItems) {
      const name = item.dataset.step
      item.classList.toggle('done', completed.includes(name))
      item.classList.toggle('active', name === activeStep)
    }
  }

  function setBar(pct, indeterminate = false) {
    barWrap.classList.toggle('indeterminate', indeterminate)
    if (indeterminate) {
      barFill.style.width = ''
      barWrap.removeAttribute('aria-valuenow')
      return
    }
    const clamped = Math.max(0, Math.min(100, Math.round(pct)))
    barFill.style.width = clamped + '%'
    barWrap.setAttribute('aria-valuenow', String(clamped))
  }

  function renderServerProgress(info) {
    progTitle.textContent = info.name || progTitle.textContent
    progFile.textContent = info.archiveName || progFile.textContent
    progError.hidden = true
    const elapsedSec = Math.max(0.1, (Date.now() - (info.startedAt || Date.now())) / 1000)
    const speed = info.downloadedBytes / elapsedSec

    if (info.stage === 'connecting') {
      setSteps('download', [])
      setBar(0, true)
      statStage.textContent = 'Connecting to GameBanana'
      statPct.textContent = '-'
      statBytes.textContent = info.totalBytes ? '0 B / ' + formatSize(info.totalBytes) : '-'
      statSpeed.textContent = '-'
      statSource.textContent = (info.source || 'gamebanana.com') + ' → Server'
      statFiles.textContent = '-'
      status.textContent = 'Connecting to GameBanana…'
    } else if (info.stage === 'downloading') {
      setSteps('download', [])
      const pct = info.totalBytes > 0 ? (info.downloadedBytes / info.totalBytes) * 100 : 0
      setBar(pct, info.totalBytes <= 0)
      statStage.textContent = 'Downloading on server'
      statPct.textContent = info.totalBytes > 0 ? Math.round(pct) + '%' : 'Downloading'
      statBytes.textContent = formatSize(info.downloadedBytes) + (info.totalBytes > 0 ? ' / ' + formatSize(info.totalBytes) : '')
      const stalled = Date.now() - (info.updatedAt || Date.now()) > 5000
      const eta = !stalled && info.totalBytes > 0 ? formatEta(info.totalBytes - info.downloadedBytes, speed) : ''
      statSpeed.textContent = stalled ? 'Waiting / retrying chunk…' : formatSize(speed) + '/s' + (eta ? ' · ' + eta : '')
      statSource.textContent = (info.source || 'gamebanana.com') + ' → Server'
      statFiles.textContent = '-'
      status.textContent = 'Downloading on server: ' + statBytes.textContent + (info.totalBytes > 0 ? ' (' + Math.round(pct) + '%)' : '')
    } else if (info.stage === 'extracting') {
      setSteps('extract', ['download'])
      const pct = info.totalFiles > 0 ? (info.extractedFiles / info.totalFiles) * 100 : 0
      setBar(pct, info.totalFiles <= 0)
      statStage.textContent = 'Extracting archive on server'
      statPct.textContent = info.totalFiles > 0 ? Math.round(pct) + '%' : 'Extracting'
      statBytes.textContent = formatSize(info.extractedBytes) + ' unpacked'
      statSpeed.textContent = 'On server disk'
      statSource.textContent = 'Server temp cache'
      statFiles.textContent = info.totalFiles > 0 ? info.extractedFiles + ' / ' + info.totalFiles : String(info.extractedFiles)
      status.textContent = 'Extracting files on server (' + statFiles.textContent + ')'
    }
  }

  function renderBrowserProgress({ loadedBytes, totalBytes, done, totalFiles, startedAt, sourceLabel }) {
    setSteps('browser', ['download', 'extract'])
    const pct = totalBytes > 0 ? (loadedBytes / totalBytes) * 100 : (totalFiles > 0 ? (done / totalFiles) * 100 : 0)
    const elapsedSec = Math.max(0.1, (Date.now() - startedAt) / 1000)
    const speed = loadedBytes / elapsedSec
    const eta = totalBytes > 0 ? formatEta(totalBytes - loadedBytes, speed) : ''
    setBar(pct, totalBytes <= 0 && totalFiles <= 0)
    statStage.textContent = 'Loading into studio'
    statPct.textContent = Math.round(pct) + '%'
    statBytes.textContent = formatSize(loadedBytes) + (totalBytes > 0 ? ' / ' + formatSize(totalBytes) : '')
    statSpeed.textContent = formatSize(speed) + '/s' + (eta ? ' · ' + eta : '')
    statSource.textContent = sourceLabel || 'Server cache → Browser'
    statFiles.textContent = done + ' / ' + totalFiles
    status.textContent = 'Loading into studio: ' + statBytes.textContent + ' (' + Math.round(pct) + '%)'
  }

  function cancelActive() {
    controller?.abort()
    controller = null
    hasActiveJob = false
    setBusy(false)
    showMode(lastModId && packsDetailMatch() ? 'detail' : 'list')
    status.textContent = 'Cancelled.'
  }

  backButton.onclick = () => navigate('/')
  detailBack.onclick = () => {
    lastModId = null
    navigate('/packs/')
  }
  cancelButton.onclick = cancelActive
  progCancel.onclick = cancelActive
  progBack.onclick = () => showMode(lastModId && packsDetailMatch() ? 'detail' : 'list')
  showProgressButton.onclick = () => showMode('progress')
  window.addEventListener('popstate', renderPage)

  function setBusy(busy, card) {
    grid.classList.toggle('gb-busy', busy)
    cancelButton.hidden = !busy
    progCancel.disabled = !busy
    if (selectedCard && card !== selectedCard) selectedCard.classList.remove('gb-selected')
    if (card) {
      selectedCard = card
      selectedCard.classList.add('gb-selected')
    }
  }

  function resetAbort() {
    controller?.abort()
    controller = new AbortController()
    return controller.signal
  }

  function promptCharacters(manifest, signal) {
    const characters = manifest.index?.characters || []
    const backingSize = manifest.index?.backingSize || 0
    return new Promise((resolve, reject) => {
      const selected = new Set(characters.map(c => c.name))
      const updateSummary = () => {
        const { lines, bytes } = buildCharSummary(characters, selected, backingSize)
        const empty = selected.size === 0
        charLoad.disabled = empty
        const backingNote = backingSize ? ' (incl. ' + formatSize(backingSize) + ' backing)' : ''
        charSummary.textContent = empty
          ? 'Select at least 1 character'
          : lines + (lines === 1 ? ' line' : ' lines') + ' · ' + formatSize(bytes) + backingNote
        charLoad.textContent = empty ? 'Select a character' : 'Load in studio (' + formatSize(bytes) + ')'
      }
      renderCharCheckboxes(charList, characters, selected, updateSummary)
      updateSummary()
      charAll.onclick = () => {
        for (const ch of characters) selected.add(ch.name)
        renderCharCheckboxes(charList, characters, selected, updateSummary)
        updateSummary()
      }
      charNone.onclick = () => {
        selected.clear()
        renderCharCheckboxes(charList, characters, selected, updateSummary)
        updateSummary()
      }
      const cleanup = () => {
        charPicker.hidden = true
        charLoad.onclick = null
        signal.removeEventListener('abort', onAbort)
      }
      const onAbort = () => {
        cleanup()
        reject(new DOMException('Cancelled.', 'AbortError'))
      }
      charLoad.onclick = () => {
        const allSelected = selected.size === characters.length
        cleanup()
        resolve(allSelected ? null : [...selected])
      }
      signal.addEventListener('abort', onAbort, { once: true })
      charPicker.hidden = false
      setSteps('browser', ['download', 'extract'])
      setBar(100, false)
      statStage.textContent = 'Choose characters'
      statPct.textContent = 'Ready'
      statBytes.textContent = formatSize(manifest.index?.totalAudioBytes + backingSize)
      statSpeed.textContent = 'Waiting for selection'
      statFiles.textContent = String(manifest.files?.length || 0)
      status.textContent = 'Pick which characters to download before opening the studio.'
    })
  }

  async function openPack(modId, fileId, card, meta = {}) {
    const signal = resetAbort()
    hasActiveJob = true
    setBusy(true, card)
    progTitle.textContent = meta.modName || 'Loading pack'
    progFile.textContent = meta.fileName || ''
    progError.hidden = true
    charPicker.hidden = true
    setSteps('download', [])
    setBar(0, true)
    statStage.textContent = 'Starting download on server'
    statPct.textContent = '-'
    statBytes.textContent = '-'
    statSpeed.textContent = '-'
    statSource.textContent = 'gamebanana.com → Server'
    statFiles.textContent = '-'
    showMode('progress')
    try {
      const manifest = await fetchManifestForPack(modId, fileId, { signal, onServerProgress: renderServerProgress })
      if (!manifest || signal.aborted) return
      progTitle.textContent = manifest.name
      const hintType = manifest.index?.videoType || manifest.files?.find(f => f.type?.startsWith('video/'))?.type
      if (hintType) onVideoHint?.(hintType)
      let selectedCharacters = Array.isArray(meta.characters) ? meta.characters : null
      if (selectedCharacters === null && meta.characters !== 'all' && manifest.index?.characters?.length > 1 && !meta.skipPicker) {
        selectedCharacters = await promptCharacters(manifest, signal)
      }
      if (signal.aborted) return
      const project = await loadFromManifest(manifest, renderBrowserProgress, signal, { characters: selectedCharacters })
      if (!signal.aborted) {
        setSteps('', ['download', 'extract', 'browser'])
        setBar(100, false)
        statStage.textContent = 'Ready'
        statPct.textContent = '100%'
        onImport(project, { multiplayer: Boolean(meta.multiplayer) })
        showMode('list')
        navigate('/')
      }
    } catch (error) {
      if (!signal.aborted) {
        charPicker.hidden = true
        progError.textContent = error.message
        progError.hidden = false
        statStage.textContent = 'Failed'
        setBar(0, false)
        status.textContent = error.message
      }
    } finally {
      if (controller?.signal === signal) {
        controller = null
        hasActiveJob = false
        setBusy(false)
        showProgressButton.hidden = true
      }
    }
  }

  async function fetchList(nextPage = 1) {
    const signal = resetAbort()
    page = nextPage
    syncUrl()
    filesBox.hidden = true
    status.textContent = 'Loading GameBanana Dub Mode packs…'
    prevButton.disabled = nextButton.disabled = true
    try {
      const params = new URLSearchParams({
        page: String(page),
        sort: form.elements.sort.value,
        q: form.elements.q.value.trim()
      })
      const data = await (await api('mods?' + params, {}, signal)).json()
      if (signal.aborted) return
      totalPages = Math.max(1, Math.ceil((data.total || data.mods.length) / (data.perPage || 15)))
      grid.replaceChildren()
      for (const mod of data.mods) {
        const card = document.createElement('button')
        card.type = 'button'
        card.className = 'gb-card'
        if (mod.thumbnail) {
          const img = document.createElement('img')
          img.src = mod.thumbnail
          img.alt = ''
          img.loading = 'lazy'
          img.decoding = 'async'
          card.append(img)
        } else {
          const placeholder = document.createElement('div')
          placeholder.className = 'gb-thumb-empty'
          card.append(placeholder)
        }
        const info = document.createElement('div')
        info.className = 'gb-info'
        const title = document.createElement('strong')
        title.textContent = mod.name
        const meta = document.createElement('span')
        meta.textContent = [mod.category, mod.author].filter(Boolean).join(' · ')
        info.append(title, meta)
        if (mod.cached) {
          const badge = document.createElement('small')
          badge.textContent = 'On server'
          info.append(badge)
        }
        card.append(info)
        card.onclick = () => {
          lastModId = mod.id
          if (location.pathname !== '/packs/' + mod.id + '/') {
            history.pushState(null, '', '/packs/' + mod.id + '/')
          }
          openDetail(mod.id, mod)
          window.scrollTo(0, 0)
        }
        grid.append(card)
      }
      pageLabel.textContent = 'Page ' + page + ' of ' + totalPages
      prevButton.disabled = page <= 1
      nextButton.disabled = data.complete || page >= totalPages || !data.mods.length
      status.textContent = data.mods.length ? '' : 'No matching Dub Mode packs found.'
      window.scrollTo(0, 0)
    } catch (error) {
      if (!signal.aborted) {
        grid.replaceChildren()
        status.textContent = error.message
      }
    }
  }

  form.onsubmit = event => {
    event.preventDefault()
    fetchList(1)
  }
  form.elements.sort.onchange = () => fetchList(1)
  prevButton.onclick = () => { if (page > 1) fetchList(page - 1) }
  nextButton.onclick = () => fetchList(page + 1)

  if (location.protocol !== 'file:') renderPage()

  return {
    open() {
      showMode(hasActiveJob ? 'progress' : 'list')
      navigate('/packs/')
    },
    close() {
      if (isPacksPath()) navigate('/')
    },
    async loadPack(modId, fileId, { characters = null, onProgress, onServerProgress, signal } = {}) {
      const manifest = await fetchManifestForPack(modId, fileId, { signal, onServerProgress })
      if (!manifest || signal?.aborted) return null
      return loadFromManifest(manifest, onProgress, signal, { characters })
    }
  }
}

export function gameBananaForm(onImport, dialog) {
  const form = document.createElement('form')
  form.className = 'gamebanana-import'
  form.innerHTML = '<label>GameBanana mod URL<input name="url" type="url" placeholder="https://gamebanana.com/mods/…" required></label>'
    + '<button class="box">Find ZIP files</button><label hidden>Archive<select name="file"></select></label>'
    + '<p role="status"></p>'
  const link = form.elements.url
  const select = form.elements.file
  const choose = select.parentElement
  const submit = form.querySelector('button')
  const status = form.querySelector('p')
  const controller = new AbortController()
  dialog.addEventListener('close', () => controller.abort(), { once: true })
  let found = false

  link.oninput = () => {
    found = false
    choose.hidden = true
    submit.textContent = 'Find ZIP files'
    status.textContent = ''
  }
  form.onsubmit = async event => {
    event.preventDefault()
    if (submit.disabled) return
    submit.disabled = link.readOnly = true
    try {
      const url = link.value.trim()
      if (!found) {
        status.textContent = 'Checking GameBanana…'
        const listing = await post('profile', { url }, controller.signal)
        const maxMb = listing.maxArchiveMb || 1024
        select.replaceChildren()
        for (const file of listing.files) {
          const unavailable = file.unsupportedFormat
            ? ' — .' + (file.ext || 'rar') + ' needs Docker/bsdtar on server'
            : file.tooLarge ? ' — exceeds ' + maxMb + ' MB' : !file.approved ? ' — outside Dub Mode category' : ''
          const option = new Option(file.name + (file.cached ? ' (on server)' : '') + unavailable, file.id)
          option.disabled = Boolean(unavailable)
          select.add(option)
        }
        choose.hidden = !listing.files.length
        const eligible = listing.files.find(file => file.approved && !file.tooLarge)
        if (eligible) {
          select.value = eligible.id
          found = true
          submit.textContent = 'Open in studio'
          status.textContent = listing.name
        } else status.textContent = listing.files.length
          ? 'No compatible Dub Mode archive is available for server download.'
          : 'No supported archives are listed on this mod.'
      } else {
        const start = await post('load', { url, fileId: select.value, async: true }, controller.signal)
        let manifest = start.manifest
        while (!manifest && !controller.signal.aborted) {
          await wait(350, controller.signal)
          const progress = await (await api('progress/' + start.key, {}, controller.signal)).json()
          if (progress.stage === 'error') throw new Error(progress.error || 'Could not download pack on the server.')
          if (progress.stage === 'ready') manifest = progress.manifest
          else if (progress.stage === 'downloading') {
            const pct = progress.totalBytes > 0 ? ' (' + Math.round((progress.downloadedBytes / progress.totalBytes) * 100) + '%)' : ''
            status.textContent = 'Downloading on server: ' + formatSize(progress.downloadedBytes) + (progress.totalBytes > 0 ? ' / ' + formatSize(progress.totalBytes) : '') + pct
          } else if (progress.stage === 'extracting') {
            status.textContent = 'Extracting on server (' + progress.extractedFiles + '/' + (progress.totalFiles || '?') + ')…'
          }
        }
        if (!manifest || controller.signal.aborted) return
        const project = await loadFromManifest(manifest, info => {
          const pct = info.totalBytes > 0 ? ' (' + Math.round((info.loadedBytes / info.totalBytes) * 100) + '%)' : ''
          status.textContent = 'Loading into studio: ' + formatSize(info.loadedBytes) + (info.totalBytes > 0 ? ' / ' + formatSize(info.totalBytes) : '') + pct
        }, controller.signal)
        if (!controller.signal.aborted) onImport(project)
      }
    } catch (error) {
      if (!controller.signal.aborted) status.textContent = error.message
    } finally {
      submit.disabled = link.readOnly = false
    }
  }
  return form
}
