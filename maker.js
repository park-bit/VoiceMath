// Downmix the chosen interval to a portable, uncompressed voice clip.
function clip(buffer, start, end) {
  const rate = buffer.sampleRate
  const first = Math.round(start * rate)
  const n = Math.round(end * rate) - first
  const samples = new Int16Array(n)
  const channels = Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i))
  for (let i = 0; i < n; i++) {
    let sum = 0
    for (const ch of channels) sum += ch[first + i] ?? 0
    samples[i] = Math.round(Math.max(-1, Math.min(1, sum / channels.length)) * 32767)
  }
  const header = new DataView(new ArrayBuffer(44))
  const word = (at, value) => header.setUint16(at, value, true)
  const long = (at, value) => header.setUint32(at, value, true)
  header.setUint32(0, 0x52494646) // RIFF
  long(4, 36 + samples.byteLength)
  header.setUint32(8, 0x57415645) // WAVE
  header.setUint32(12, 0x666d7420) // fmt
  long(16, 16)
  word(20, 1)
  word(22, 1)
  long(24, rate)
  long(28, rate * 2)
  word(32, 2)
  word(34, 16)
  header.setUint32(36, 0x64617461) // data
  long(40, samples.byteLength)
  return new Blob([header, samples], { type: 'audio/wav' })
}

export function openMaker(onCreate) {
  const dialog = document.createElement('dialog')
  dialog.className = 'vm-maker'
  dialog.setAttribute('aria-labelledby', 'maker-title')
  dialog.innerHTML = `
    <div class="mm-head">
      <h2 id="maker-title">Make a pack</h2>
      <button type="button" id="mm-close" aria-label="Close">×</button>
    </div>
    <div id="mm-upload">
      <strong>Choose a video with dialogue</strong>
      <p>Use a short MP4 or WebM from your device. Your file stays in this browser.</p>
      <input type="file" accept="video/*" hidden>
      <button class="mm-primary" id="mm-browse">Choose video</button>
    </div>
    <form hidden>
      <video playsinline controls></video>
      <label>Pack name<input name="title" required maxlength="80"></label>
      <p>Pause on a cue and set its start or end, or type the time in seconds.</p>
      <div class="mm-timing">
        <label>Start (s)<input name="start" type="number" required min="0" step="any"></label>
        <button type="button" id="mm-in">Set start</button>
        <label>End (s)<input name="end" type="number" required min="0" step="any"></label>
        <button type="button" id="mm-out">Set end</button>
      </div>
      <div class="mm-fields">
        <label>Speaker<input name="speaker" required maxlength="50" value="Voice 1"></label>
        <label>Dialogue<input name="caption" required maxlength="500" placeholder="Type the line"></label>
      </div>
      <div class="mm-actions">
        <button type="button" id="mm-preview">▶ Preview</button>
        <button type="button" id="mm-cancel" hidden>Cancel edit</button>
        <button id="mm-add">Add line</button>
      </div>
      <ol aria-label="Saved lines"></ol>
      <button type="button" class="mm-primary" id="mm-create" disabled>Open in studio</button>
    </form>
    <p role="status"></p>`
  document.body.append(dialog)
  const $ = selector => dialog.querySelector(selector)
  const form = $('form')
  const { title, start, end, speaker, caption } = form.elements
  const player = $('video')
  const file = $('[type=file]')
  const status = $('[role=status]')
  const lines = []
  let video, audio, url, editing, stopAt, frame
  const time = n => Number(n.toFixed(3))
  const duration = () => Math.floor(player.duration * 1000) / 1000
  const stop = () => {
    cancelAnimationFrame(frame)
    stopAt = undefined
    player.pause()
  }
  dialog.onclose = () => {
    stop()
    player.removeAttribute('src')
    player.load()
    if (url) URL.revokeObjectURL(url)
    dialog.remove()
  }
  $('#mm-close').onclick = () => dialog.close()
  $('#mm-browse').onclick = () => file.click()
  file.onchange = async () => {
    if (!file.files.length) return
    video = file.files[0]
    $('#mm-browse').disabled = true
    status.textContent = 'Reading video and audio…'
    try {
      url = URL.createObjectURL(video)
      const ready = new Promise((resolve, reject) => {
        player.onloadedmetadata = resolve
        player.onerror = reject
        player.src = url
      })
      const decoder = new OfflineAudioContext(1, 1, 44100)
      ;[audio] = await Promise.all([video.arrayBuffer().then(data => decoder.decodeAudioData(data)), ready])
      if (!dialog.open) return
      if (!Number.isFinite(player.duration) || duration() <= 0) throw new Error()
      title.value = video.name.replace(/\.[^.]+$/, '').slice(0, 80)
      start.max = end.max = duration()
      start.value = 0
      end.value = Math.min(3, duration())
      $('#mm-upload').hidden = true
      form.hidden = false
      status.textContent = ''
    } catch {
      URL.revokeObjectURL(url)
      file.value = ''
      status.textContent = 'Could not read this video and its audio track. Try a short MP4 with AAC audio or WebM with Opus audio.'
      $('#mm-browse').disabled = false
    }
  }
  $('#mm-in').onclick = () => { start.value = Math.min(time(player.currentTime), duration()) }
  $('#mm-out').onclick = () => { end.value = Math.min(time(player.currentTime), duration()) }
  function validRange() {
    end.setCustomValidity(+end.value - +start.value < 0.01 ? 'Choose an interval of at least 0.01 seconds.' : '')
    return start.reportValidity() && end.reportValidity()
  }
  form.oninput = e => {
    end.setCustomValidity('')
    e.target.setCustomValidity('')
  }
  $('#mm-preview').onclick = async () => {
    stop()
    if (!validRange()) return
    player.currentTime = +start.value
    stopAt = +end.value
    const tick = () => {
      if (stopAt == null) return
      if (player.currentTime >= stopAt || player.paused) stop()
      else frame = requestAnimationFrame(tick)
    }
    try {
      await player.play()
      tick()
    } catch (error) {
      if (error.name !== 'AbortError') status.textContent = 'This browser could not preview the video.'
    }
  }
  function displayLines() {
    $('ol').replaceChildren()
    for (const line of lines) {
      const item = document.createElement('li')
      const edit = document.createElement('button')
      const remove = document.createElement('button')
      edit.type = remove.type = 'button'
      edit.textContent = `${line.start}s · ${line.speaker} — ${line.text}`
      edit.title = 'Edit line'
      edit.onclick = () => {
        stop()
        editing = line
        player.currentTime = start.value = line.start
        end.value = line.end
        speaker.value = line.speaker
        caption.value = line.text
        for (const field of [end, speaker, caption]) field.setCustomValidity('')
        $('#mm-add').textContent = 'Save changes'
        $('#mm-cancel').hidden = false
        $('#mm-create').disabled = true
        caption.focus()
      }
      remove.textContent = '×'
      remove.setAttribute('aria-label', 'Remove ' + line.text)
      remove.onclick = () => {
        lines.splice(lines.indexOf(line), 1)
        if (editing === line) resetLine()
        displayLines()
      }
      item.append(edit, remove)
      $('ol').append(item)
    }
    $('#mm-create').disabled = !lines.length || !!editing
  }
  function resetLine() {
    editing = null
    caption.value = ''
    $('#mm-add').textContent = 'Add line'
    $('#mm-cancel').hidden = true
    $('#mm-create').disabled = !lines.length
    const last = lines.at(-1)
    start.value = last?.end < duration() ? last.end : 0
    end.value = Math.min(duration(), time(+start.value + 3))
    for (const field of [end, speaker, caption]) field.setCustomValidity('')
  }
  $('#mm-cancel').onclick = resetLine
  function filled(field) {
    field.setCustomValidity(field.value.trim() ? '' : 'Enter a value.')
    return field.reportValidity()
  }
  form.onsubmit = e => {
    e.preventDefault()
    if (!validRange() || !filled(speaker) || !filled(caption)) return
    stop()
    const line = editing || {}
    Object.assign(line, {
      start: +start.value, end: +end.value,
      speaker: speaker.value.trim(), text: caption.value.trim()
    })
    if (!editing) lines.push(line)
    lines.sort((a, b) => a.start - b.start)
    resetLine()
    displayLines()
  }
  $('#mm-create').onclick = () => {
    if (!filled(title)) return
    if (caption.value.trim()) {
      form.requestSubmit()
      if (caption.value.trim()) return
    }
    const project = {
      name: title.value.trim(), video,
      lines: lines.map(({ start, end, speaker, text }) => ({
        start, duration: end - start, speaker, text, original: clip(audio, start, end)
      }))
    }
    dialog.close()
    onCreate(project)
  }
  dialog.showModal()
}
