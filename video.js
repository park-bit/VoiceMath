// Real-time export using the audio clock as the cue timeline.
export async function videoMix(project, mix, fallback, report, signal) {
  const canvas = document.createElement('canvas')
  canvas.width = 1280
  canvas.height = 720
  const ctx = canvas.getContext('2d')
  if (!canvas.captureStream || !window.MediaRecorder || !MediaRecorder.isTypeSupported('video/webm'))
    throw new Error('WebM export needs a supported browser such as Edge or Chrome.')
  const audio = new AudioContext()
  const urls = new Map()
  const video = document.createElement('video')
  video.muted = true
  video.playsInline = true
  const stream = canvas.captureStream(30)
  let frame
  function url(blob) {
    if (!urls.has(blob)) urls.set(blob, URL.createObjectURL(blob))
    return urls.get(blob)
  }
  try {
    await audio.resume()
    const source = audio.createBufferSource()
    source.buffer = await audio.decodeAudioData(await mix.arrayBuffer())
    const output = audio.createMediaStreamDestination()
    source.connect(output)
    stream.addTrack(output.stream.getAudioTracks()[0])
    const images = new Map()
    const videoSrc = project.video ? url(project.video) : project.videoUrl
    const videoType = project.video?.type || project.videoType || ''
    let useVideo = Boolean(videoSrc && (videoType === 'video/ogg'
      ? video.canPlayType('video/ogg; codecs="theora"')
      : video.canPlayType(videoType)))
    if (useVideo) {
      try {
        if (!project.video && /^https:\/\//i.test(videoSrc)) video.crossOrigin = 'anonymous'
        video.src = videoSrc
        await video.play()
        video.pause()
        video.currentTime = 0
        if (!video.videoWidth) throw new Error('No decodable video track.')
      } catch {
        useVideo = false
        video.removeAttribute('src')
      }
    }
    if (!useVideo) {
      for (const cue of project.lines) {
        signal.throwIfAborted()
        const key = cue.image || fallback
        if (images.has(key)) continue
        const img = new Image()
        img.src = cue.image ? url(cue.image) : fallback
        await img.decode()
        images.set(key,img)
      }
    }
    const recorder = new MediaRecorder(stream,{mimeType:'video/webm'})
    const chunks = []
    const result = new Promise((resolve,reject)=>{
      recorder.ondataavailable = event=>chunks.push(event.data)
      recorder.onstop = ()=>resolve(new Blob(chunks,{type:'video/webm'}))
      recorder.onerror = event=>reject(event.error)
      source.onended = ()=>{if(recorder.state==='recording') recorder.stop()}
    })
    signal.throwIfAborted()
    signal.addEventListener('abort',()=>source.stop(),{once:true})
    const duration = source.buffer.duration
    let start = audio.currentTime
    function paint() {
      const t = audio.currentTime - start
      const cue = project.lines.findLast(l=>l.start<=t)
      const media = useVideo ? video : images.get((cue||project.lines[0]).image||fallback)
      const w = media.videoWidth || media.naturalWidth
      const h = media.videoHeight || media.naturalHeight
      const scale = Math.min(1280/w,720/h)
      ctx.fillStyle = '#181725'
      ctx.fillRect(0,0,1280,720)
      if (w && h) ctx.drawImage(media,(1280-w*scale)/2,(720-h*scale)/2,w*scale,h*scale)
      if (cue && t<cue.start+cue.duration) {
        ctx.font='bold 44px Arial'
        ctx.textAlign='center'
        ctx.strokeStyle='#181725'
        ctx.lineJoin='round'
        ctx.lineWidth=9
        ctx.strokeText(cue.text,640,642,1200)
        ctx.fillStyle='white'
        ctx.fillText(cue.text,640,642,1200)
      }
      report(Math.min(100,Math.round(100*t/duration)))
      frame=requestAnimationFrame(paint)
    }
    if (useVideo) await video.play()
    recorder.start()
    start=audio.currentTime
    source.start()
    paint()
    const blob=await result
    signal.throwIfAborted()
    return blob
  } finally {
    cancelAnimationFrame(frame)
    video.pause()
    stream.getTracks().forEach(track=>track.stop())
    urls.forEach(value=>URL.revokeObjectURL(value))
    await audio.close()
  }
}
