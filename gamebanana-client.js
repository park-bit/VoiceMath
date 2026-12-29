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

async function loadFromManifest(manifest, onProgress, signal) {
  const files = Object.create(null)
  const list = manifest.files
  const totalBytes = list.reduce((sum, file) => sum + (file.size || 0), 0)
  let done = 0
  let loadedBytes = 0
  let cursor = 0
  onProgress?.('Loading pack files (0/' + list.length + ')…')
  async function worker() {
    while (cursor < list.length) {
      const file = list[cursor++]
      const response = await api('file/' + manifest.key + '/' + file.index, {}, signal)
      const data = new Uint8Array(await response.arrayBuffer())
      files[file.name] = data
      done++
      loadedBytes += data.byteLength
      const progress = totalBytes >= 1024 * 1024
        ? ' (' + formatSize(loadedBytes) + ' / ' + formatSize(totalBytes) + ')'
        : ' (' + done + '/' + list.length + ')'
      onProgress?.('Loading pack files' + progress + '…')
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, list.length) }, worker))
  onProgress?.('Preparing studio…')
  return unpackFiles(files, manifest.name)
}

function formatSize(size) {
  if (!size) return ''
  return (size / (1024 * 1024)).toFixed(size >= 10 * 1024 * 1024 ? 0 : 1) + ' MB'
}

export function gameBananaBrowser(onImport) {
  const dialog = document.getElementById('gb-dialog')
  if (!dialog) return { open: () => {} }
  const form = document.getElementById('gb-search')
  const status = document.getElementById('gb-status')
  const cancelButton = document.getElementById('gb-cancel')
  const grid = document.getElementById('gb-grid')
  const filesBox = document.getElementById('gb-files')
  const prevButton = document.getElementById('gb-prev')
  const nextButton = document.getElementById('gb-next')
  const pageLabel = document.getElementById('gb-page-label')
  let page = 1
  let totalPages = 1
  let selectedCard
  let controller

  document.getElementById('gb-close').onclick = () => dialog.close()
  cancelButton.onclick = () => {
    controller?.abort()
    controller = null
    setBusy(false)
    status.textContent = 'Cancelled.'
  }
  dialog.addEventListener('close', () => {
    controller?.abort()
    controller = null
    setBusy(false)
  })

  function setBusy(busy, card) {
    grid.classList.toggle('gb-busy', busy)
    cancelButton.hidden = !busy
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

  async function openPack(modId, fileId, card) {
    const signal = resetAbort()
    setBusy(true, card)
    try {
      filesBox.hidden = true
      status.textContent = 'Downloading pack on the server…'
      const manifest = await post('load', fileId ? { modId, fileId } : { modId }, signal)
      const project = await loadFromManifest(manifest, text => { status.textContent = text }, signal)
      if (!signal.aborted) {
        onImport(project)
        dialog.close()
      }
    } catch (error) {
      if (!signal.aborted) status.textContent = error.message
    } finally {
      if (controller?.signal === signal) {
        controller = null
        setBusy(false)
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
        await openPack(mod.id, eligible[0].id, card)
        return
      }
      if (!listing.files.length) {
        status.textContent = mod.name + ' has no supported archive (.zip' + (listing.formats?.includes('rar') ? '/.rar/.7z' : '') + ').'
        return
      }
      filesBox.replaceChildren()
      const maxMb = listing.maxArchiveMb || 512
      const heading = document.createElement('p')
      heading.textContent = eligible.length
        ? 'Choose an archive from ' + listing.name + ':'
        : 'Cannot load ' + listing.name + ' on the server:'
      filesBox.append(heading)
      for (const file of listing.files) {
        const button = document.createElement('button')
        button.type = 'button'
        button.className = 'box'
        const note = file.tooLarge ? ' (over ' + maxMb + ' MB limit)' : !file.approved ? ' (unavailable)' : file.cached ? ' (on server)' : ''
        button.textContent = file.name + (file.size ? ' · ' + formatSize(file.size) : '') + note
        button.disabled = !file.approved || file.tooLarge
        button.onclick = () => openPack(mod.id, file.id, card)
        filesBox.append(button)
      }
      filesBox.hidden = false
      status.textContent = eligible.length ? 'Select a file above.' : listing.name + ' exceeds the ' + maxMb + ' MB server limit.'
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

  return {
    open() {
      if (!dialog.open) dialog.showModal()
      fetchList(page)
    }
  }
}

export function gameBananaForm(onImport, dialog) {
  const form = document.createElement('form')
  form.className = 'gamebanana-import'
  form.innerHTML = '<label>GameBanana mod URL<input name="url" type="url" placeholder="https://gamebanana.com/mods/…" required></label>'
    + '<button class="box">Find ZIP files</button><label hidden>ZIP file<select name="file"></select></label>'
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
        const maxMb = listing.maxArchiveMb || 512
        select.replaceChildren()
        for (const file of listing.files) {
          const unavailable = file.tooLarge ? ' — exceeds ' + maxMb + ' MB' : !file.approved ? ' — outside Dub Mode category' : ''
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
        status.textContent = 'Downloading pack on the server…'
        const manifest = await post('load', { url, fileId: select.value }, controller.signal)
        const project = await loadFromManifest(manifest, text => { status.textContent = text }, controller.signal)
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
