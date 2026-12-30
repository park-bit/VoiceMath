import { unpackFiles } from './packs.js'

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

function canPlayVideo(el, type) {
  if (!type) return false
  if (type === 'video/ogg') return Boolean(el.canPlayType('video/ogg; codecs="theora"'))
  return Boolean(el.canPlayType(type))
}

async function loadFromManifest(manifest, onProgress, signal) {
  const probe = document.createElement('video')
  const hasImages = manifest.files.some(file => file.type?.startsWith('image/'))
  let skippedVideo = null
  const list = manifest.files.filter(file => {
    const base = file.name.split('/').pop().toLowerCase()
    if (/^_made by /i.test(base) || /^_icon\./i.test(base)) return false
    if (file.type?.startsWith('video/') && !canPlayVideo(probe, file.type)) {
      if (!skippedVideo && file.type === 'video/ogg') {
        skippedVideo = {
          url: (typeof file.url === 'string' && file.url.startsWith('https://'))
            ? file.url
            : '/api/gamebanana/file/' + manifest.key + '/' + file.index,
          type: file.type
        }
      }
      if (hasImages) return false
    }
    return true
  })
  const files = Object.create(null)
  const totalBytes = list.reduce((sum, file) => sum + (file.size || 0), 0)
  const fromR2 = list.some(file => typeof file.url === 'string' && file.url.startsWith('https://'))
  const sourceLabel = fromR2 ? 'Cloud cache → Browser' : manifest.source === 'r2' ? 'Cloud cache (via server) → Browser' : 'Server cache → Browser'
  const startedAt = Date.now()
  let done = 0
  let loadedBytes = 0
  let cursor = 0
  onProgress?.({ loadedBytes: 0, totalBytes, done: 0, totalFiles: list.length, startedAt, sourceLabel })
  async function worker() {
    while (cursor < list.length) {
      const file = list[cursor++]
      let response
      if (typeof file.url === 'string' && file.url.startsWith('https://')) {
        response = await fetch(file.url, { signal })
        if (!response.ok) throw new Error('Could not load cached pack file from cloud storage.')
      } else {
        response = await api('file/' + manifest.key + '/' + file.index, {}, signal)
      }
      files[file.name] = await readStreamBytes(response, delta => {
        loadedBytes += delta
        onProgress?.({ loadedBytes, totalBytes, done, totalFiles: list.length, startedAt, sourceLabel, currentFile: file.name })
      })
      done++
      onProgress?.({ loadedBytes, totalBytes, done, totalFiles: list.length, startedAt, sourceLabel, currentFile: file.name })
    }
  }
  await Promise.all(Array.from({ length: Math.min(8, list.length) }, worker))
  const project = await unpackFiles(files, manifest.name)
  if (skippedVideo && !project.video) {
    project.videoUrl = skippedVideo.url
    project.videoType = skippedVideo.type
  }
  return project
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

export function gameBananaBrowser(onImport) {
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
  const pagesBar = document.getElementById('gb-pages')
  const prevButton = document.getElementById('gb-prev')
  const nextButton = document.getElementById('gb-next')
  const pageLabel = document.getElementById('gb-page-label')

  const progressView = document.getElementById('gb-progress')
  const progTitle = document.getElementById('gb-prog-title')
  const progFile = document.getElementById('gb-prog-file')
  const progError = document.getElementById('gb-prog-error')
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

  const isPacksPath = () => /^\/packs\/?$/.test(location.pathname)

  function syncUrl() {
    if (!isPacksPath()) return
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
    if (sort && ['new', 'default', 'updated'].includes(sort)) form.elements.sort.value = sort
    const parsedPage = Number(params.get('page'))
    return Number.isInteger(parsedPage) && parsedPage > 0 ? parsedPage : 1
  }

  function renderPage() {
    const open = isPacksPath()
    pageEl.hidden = !open
    document.body.classList.toggle('show-packs', open)
    if (navButton) {
      if (open) navButton.setAttribute('aria-current', 'page')
      else navButton.removeAttribute('aria-current')
    }
    if (open && !loadedOnce) {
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
    progressView.hidden = !isProgress
    form.hidden = isProgress
    grid.hidden = isProgress
    pagesBar.hidden = isProgress
    if (isProgress) filesBox.hidden = true
    showProgressButton.hidden = isProgress || !hasActiveJob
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
      statPct.textContent = '—'
      statBytes.textContent = info.totalBytes ? '0 B / ' + formatSize(info.totalBytes) : '—'
      statSpeed.textContent = '—'
      statSource.textContent = (info.source || 'gamebanana.com') + ' → Server'
      statFiles.textContent = '—'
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
      statFiles.textContent = '—'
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
    showMode('list')
    status.textContent = 'Cancelled.'
  }

  backButton.onclick = () => navigate('/')
  cancelButton.onclick = cancelActive
  progCancel.onclick = cancelActive
  progBack.onclick = () => showMode('list')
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

  async function openPack(modId, fileId, card, meta = {}) {
    const signal = resetAbort()
    hasActiveJob = true
    setBusy(true, card)
    progTitle.textContent = meta.modName || 'Loading pack'
    progFile.textContent = meta.fileName || ''
    progError.hidden = true
    setSteps('download', [])
    setBar(0, true)
    statStage.textContent = 'Starting download on server'
    statPct.textContent = '—'
    statBytes.textContent = '—'
    statSpeed.textContent = '—'
    statSource.textContent = 'gamebanana.com → Server'
    statFiles.textContent = '—'
    showMode('progress')
    try {
      const start = await post('load', { ...(fileId ? { modId, fileId } : { modId }), async: true }, signal)
      let manifest = start.manifest
      if (!manifest) {
        if (start.progress) renderServerProgress(start.progress)
        while (!signal.aborted) {
          await wait(350, signal)
          const progress = await (await api('progress/' + start.key, {}, signal)).json()
          if (progress.stage === 'error') throw new Error(progress.error || 'Could not download pack on the server.')
          if (progress.stage === 'ready') {
            manifest = progress.manifest
            break
          }
          renderServerProgress(progress)
        }
      }
      if (!manifest || signal.aborted) return
      progTitle.textContent = manifest.name
      const project = await loadFromManifest(manifest, renderBrowserProgress, signal)
      if (!signal.aborted) {
        setSteps('', ['download', 'extract', 'browser'])
        setBar(100, false)
        statStage.textContent = 'Ready'
        statPct.textContent = '100%'
        onImport(project)
        showMode('list')
        navigate('/')
      }
    } catch (error) {
      if (!signal.aborted) {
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

  async function chooseFile(mod, card) {
    const signal = resetAbort()
    setBusy(true, card)
    filesBox.hidden = true
    try {
      status.textContent = 'Checking files for ' + mod.name + '…'
      const listing = await post('profile', { modId: mod.id }, signal)
      if (signal.aborted) return
      const eligible = listing.files.filter(file => file.approved && !file.tooLarge)
      if (eligible.length === 1) {
        await openPack(mod.id, eligible[0].id, card, { modName: listing.name, fileName: eligible[0].name })
        return
      }
      if (!listing.files.length) {
        status.textContent = mod.name + ' has no supported archive (.zip' + (listing.formats?.includes('rar') ? '/.rar/.7z' : '') + ').'
        return
      }
      filesBox.replaceChildren()
      const maxMb = listing.maxArchiveMb || 1024
      const allUnsupported = listing.files.every(file => file.unsupportedFormat)
      const heading = document.createElement('p')
      heading.textContent = eligible.length
        ? 'Choose an archive from ' + listing.name + ':'
        : 'Cannot load ' + listing.name + ' on the server:'
      filesBox.append(heading)
      for (const file of listing.files) {
        const button = document.createElement('button')
        button.type = 'button'
        button.className = 'box'
        const note = file.unsupportedFormat
          ? ' (.' + (file.ext || 'rar') + ' needs Docker/bsdtar on server)'
          : file.tooLarge ? ' (over ' + maxMb + ' MB limit)' : !file.approved ? ' (unavailable)' : file.cached ? ' (on server)' : ''
        button.textContent = file.name + (file.size ? ' · ' + formatSize(file.size) : '') + note
        button.disabled = !file.approved || file.tooLarge || file.unsupportedFormat
        button.onclick = () => openPack(mod.id, file.id, card, { modName: listing.name, fileName: file.name })
        filesBox.append(button)
      }
      filesBox.hidden = false
      status.textContent = eligible.length
        ? 'Select a file above.'
        : allUnsupported
          ? listing.name + ' uses .' + (listing.files[0].ext || 'rar') + ' (redeploy Render with Docker to enable .rar/.7z).'
          : listing.name + ' exceeds the ' + maxMb + ' MB server limit.'
    } catch (error) {
      if (!signal.aborted) status.textContent = error.message
    } finally {
      if (controller?.signal === signal) {
        controller = null
        setBusy(false)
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
        card.onclick = () => chooseFile(mod, card)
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
