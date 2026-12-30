import {record, stop, peaks, render, prepareMix} from './audio.js'
import {pack, unpack} from './packs.js'
import {openMaker} from './maker.js'
import {videoMix} from './video.js'
import {collaboration} from './collab.js'
import {gameBananaBrowser, gameBananaForm} from './gamebanana-client.js'

const $ = id => document.getElementById(id)

// Room light: a tiny copy of whatever is on screen, stretched and blurred behind the glass.
const visible = el => el && !el.hidden && el.getClientRects().length > 0

function startAmbient(defaultArt) {
  const canvas = document.getElementById('ambient')
  const ctx = canvas.getContext('2d')
  const fallback = new Image()
  fallback.src = defaultArt
  const calm = matchMedia('(prefers-reduced-motion: reduce)')

  const packsPage = document.getElementById('packs-page')
  function currentScene() {
    if (packsPage && !packsPage.hidden) {
      const detail = document.getElementById('gb-detail-img')
      return visible(detail) && detail.complete && detail.naturalWidth ? detail : (fallback.complete && fallback.naturalWidth ? fallback : null)
    }
    const movie = document.getElementById('movie')
    if (visible(movie) && movie.readyState >= 2) return movie
    const decoded = document.querySelector('ogvjs canvas')
    if (visible(decoded) && decoded.width) return decoded
    const scene = document.getElementById('scene')
    if (visible(scene) && scene.complete && scene.naturalWidth) return scene
    return fallback.complete && fallback.naturalWidth ? fallback : null
  }

  let shown, settled = 0
  setInterval(() => {
    if (document.hidden) return
    const media = currentScene()
    if (!media) return
    const moving = media instanceof HTMLVideoElement ? !media.paused : media instanceof HTMLCanvasElement
    const key = media.currentSrc || media.src || media
    if (key !== shown) { shown = key; settled = 0 }
    // A still image needs no more painting once its light has fully faded in.
    if (!moving && settled > 18) return
    settled++
    ctx.globalAlpha = calm.matches ? (settled === 1 ? 1 : 0.03) : 0.18
    ctx.drawImage(media, 0, 0, canvas.width, canvas.height)
  }, 260)
}

function setLevel(level) {
  document.body.style.setProperty('--level', level.toFixed(2))
}

$('demo-art').src='signal.svg'
startAmbient('signal.svg')

let project,index=0,recording=false,playing,frame,version=0
let soloProject, shownTake
let byCharacter=false
const line=()=>project.lines[index]
const pad=n=>String(n).padStart(2,'0')
let statusTimer
const status=text=>{
 clearTimeout(statusTimer)
 $('status').textContent=text
 // Ongoing work ends in an ellipsis and stays up; a finished note clears itself.
 if(text&&!text.endsWith('…'))statusTimer=setTimeout(()=>{$('status').textContent=''},5000)
}
const error=e=>status(e.name==='NotAllowedError'?'Allow microphone access in your browser to record.':e.message)
const settings=JSON.parse(localStorage.getItem('inputs')||'{}')
const db=new Promise((resolve,reject)=>{
 const req=indexedDB.open('VoiceMath',1)
 req.onupgradeneeded=()=>req.result.createObjectStore('packs',{keyPath:'id'})
 req.onsuccess=()=>resolve(req.result)
 req.onerror=()=>reject(req.error)
})
async function store(method,value){
 const tx=(await db).transaction('packs',method==='put'?'readwrite':'readonly')
 const req=tx.objectStore('packs')[method](value)
 return new Promise((resolve,reject)=>{
  tx.oncomplete=()=>resolve(req.result)
  tx.onabort=()=>reject(tx.error)
 })
}
async function save(){
 if(online.active())return
 try{
  await store('put',project)
  localStorage.setItem('current',project.id)
  status('✓ Saved on this device')
 }catch{status('Storage unavailable. Export a session before leaving.')}
}
async function demo(){
 const texts=['Can you hear me up there?','Loud and clear, captain!','I think I can see the lighthouse.','Then we’re almost home.','Wait. Did you pack the snacks?','I thought you did!']
 const image=await (await fetch('signal.svg')).blob()
 let start=0
 const lines=[]
 for(const [i,text] of texts.entries()){
  const original=await (await fetch('line'+(i+1)+'.wav')).blob()
  const duration=Math.ceil(original.size/44100*10)/10+.3
  lines.push({original,image,text,speaker:i%2?'Pip':'Milo',start,duration})
  start+=duration
 }
 return {id:'demo',name:'Sunset Signal',lines}
}
const movie=$('movie')
let videoOk=false
let ogvPlayer=null
let ogvBlobUrl=null
let ogvReady=false
let ogvLoaderPromise=null
let getPlaybackTime=null
let lastResync=0
let lastBufferUpdate=0
let lastClockText=''
let lastCaptionText=''
let timelineDuration=0
let sharedAudioCtx=null
function getAudioCtx(){
 if(!sharedAudioCtx||sharedAudioCtx.state==='closed')sharedAudioCtx=new AudioContext()
 return sharedAudioCtx
}
function formatClock(sec){
 if(!Number.isFinite(sec)||sec<0)return '0:00'
 const m=Math.floor(sec/60)
 const s=Math.floor(sec%60)
 return m+':'+String(s).padStart(2,'0')
}
function totalTimelineDuration(){
 if(!project)return 0
 return project.lines.reduce((end,l)=>Math.max(end,l.start+l.duration),0)
}
function updateTimeline(t, forceBuffer=false){
 if(!project)return
 const dur=timelineDuration||totalTimelineDuration()
 if(dur<=0)return
 const pct=Math.max(0,Math.min(100,(t/dur)*100))
 $('timeline-fill').style.width=pct+'%'
 const rounded=Math.round(pct)
 if($('timeline').getAttribute('aria-valuenow')!==String(rounded))$('timeline').setAttribute('aria-valuenow',String(rounded))
 const clock=formatClock(t)+' / '+formatClock(dur)
 if(clock!==lastClockText){lastClockText=clock;$('timeline-time').textContent=clock}
 const now=performance.now()
 if(forceBuffer||now-lastBufferUpdate>500){lastBufferUpdate=now;updateBufferBar()}
}
function updateBufferBar(){
 const v=activeVideo()
 if(!v||!project){$('timeline-buffered').style.width='0%';return}
 const dur=(Number.isFinite(v.duration)&&v.duration>0)?v.duration:(timelineDuration||totalTimelineDuration())
 if(!dur||!v.buffered||!v.buffered.length)return
 const cur=v.currentTime||0
 let end=0
 for(let i=0;i<v.buffered.length;i++){
  if(v.buffered.start(i)<=cur+0.5) end=Math.max(end,v.buffered.end(i))
  else if(end===0) end=Math.max(end,v.buffered.end(i))
 }
 $('timeline-buffered').style.width=Math.max(0,Math.min(100,(end/dur)*100))+'%'
}
function renderTimelineCues(){
 const box=$('timeline-cues')
 box.replaceChildren()
 const dur=timelineDuration=totalTimelineDuration()
 if(!dur)return
 for(const l of project.lines){
  const tick=document.createElement('i')
  tick.style.left=Math.max(0,Math.min(100,(l.start/dur)*100))+'%'
  box.append(tick)
 }
}
function seekVideo(v,targetTime,timeoutMs=1500){
 if(!v||!Number.isFinite(targetTime))return Promise.resolve()
 const target=Math.max(0,Number.isFinite(v.duration)&&v.duration>0?Math.min(targetTime,v.duration):targetTime)
 const tol=v===movie?0.08:0.25
 if(Math.abs((v.currentTime||0)-target)<tol&&v.readyState>=2)return Promise.resolve()
 return new Promise(resolve=>{
  let settled=false
  const finish=()=>{
   if(settled)return
   settled=true
   clearTimeout(timer)
   v.removeEventListener('seeked',finish)
   v.removeEventListener('error',finish)
   resolve()
  }
  const timer=setTimeout(finish,timeoutMs)
  v.addEventListener('seeked',finish,{once:true})
  v.addEventListener('error',finish,{once:true})
  try{v.currentTime=target}catch{finish()}
 })
}
function syncVideoToTime(v,targetTime){
 if(!v||v.seeking||v.readyState<2)return
 const drift=(v.currentTime||0)-targetTime
 const now=performance.now()
 if(v===movie){
  if(Math.abs(drift)>0.4&&now-lastResync>900){
   try{v.currentTime=Math.max(0,targetTime)}catch{}
   v.playbackRate=1
   lastResync=now
  }else if(drift>0.07)v.playbackRate=0.94
  else if(drift<-0.07)v.playbackRate=1.06
  else if(v.playbackRate!==1)v.playbackRate=1
 }else if(Math.abs(drift)>1.5&&now-lastResync>4000){
  try{v.currentTime=Math.max(0,targetTime)}catch{}
  lastResync=now
 }
}
let ogvPrefetched=false
function prefetchOgv(videoType){
 if(location.protocol==='file:'||ogvPrefetched||videoType!=='video/ogg')return
 ogvPrefetched=true
 loadOgv().then(ogv=>{
  const ver=ogv.OGVVersion?'?version='+encodeURIComponent(ogv.OGVVersion):''
  for(const file of [
   'vendor/ogv/ogv-demuxer-ogg-wasm.js',
   'vendor/ogv/ogv-demuxer-ogg-wasm.wasm',
   'vendor/ogv/ogv-worker-audio.js',
   'vendor/ogv/ogv-decoder-audio-vorbis-wasm.js',
   'vendor/ogv/ogv-decoder-audio-vorbis-wasm.wasm',
   'vendor/ogv/ogv-worker-video.js',
   'vendor/ogv/ogv-decoder-video-theora-wasm.js',
   'vendor/ogv/ogv-decoder-video-theora-wasm.wasm'
  ]) fetch(file+ver,{priority:'low'}).catch(()=>{})
 }).catch(()=>{ogvPrefetched=false})
}
function loadOgv(){
 if(globalThis.ogvjs)return Promise.resolve(globalThis.ogvjs)
 if(ogvLoaderPromise)return ogvLoaderPromise
 ogvLoaderPromise=new Promise((resolve,reject)=>{
  const script=document.createElement('script')
  script.src='vendor/ogv/ogv.js'
  script.onload=()=>{
   globalThis.ogvjs.OGVLoader.base='/vendor/ogv'
   resolve(globalThis.ogvjs)
  }
  script.onerror=()=>{ogvLoaderPromise=null;reject(new Error('Could not load OGV video decoder.'))}
  document.head.append(script)
 })
 return ogvLoaderPromise
}
function activeVideo(){
 return ogvPlayer && ogvReady ? ogvPlayer : (videoOk ? movie : null)
}
function destroyOgv(){
 ogvReady=false
 if(ogvPlayer){
  try{ogvPlayer.pause();ogvPlayer.stop?.()}catch{}
  ogvPlayer.remove()
  ogvPlayer=null
 }
 if(ogvBlobUrl){
  URL.revokeObjectURL(ogvBlobUrl)
  ogvBlobUrl=null
 }
}
async function mountOgv(data){
 const targetProject=data
 const src=data.video?URL.createObjectURL(data.video):data.videoUrl
 if(!src)return
 if(data.video)ogvBlobUrl=src
 $('monitor-status').textContent='Loading video…'
 try{
  const ogv=await loadOgv()
  if(project!==targetProject){destroyOgv();return}
  const player=new ogv.OGVPlayer({enableWebM:false,webGL:true})
  player.muted=true
  player.style.display='none'
  player.addEventListener('loadeddata',()=>{
   if(project!==targetProject||ogvPlayer!==player)return
   let revealed=false
   let priming=false
   const label=()=>(data.videoUrl?'Streaming':'Video ready')+' · '+player.videoWidth+'×'+player.videoHeight
   const reveal=()=>{
    if(revealed||project!==targetProject||ogvPlayer!==player)return
    revealed=true
    player.style.display='block'
    player.style.width='100%'
    player.style.height='100%'
    player.style.opacity='1'
    source($('scene'),null)
    $('monitor-status').textContent=label()
   }
   const onFirstFrame=()=>{
    if(project!==targetProject||ogvPlayer!==player)return
    if(priming&&!getPlaybackTime)player.pause()
    priming=false
    reveal()
   }
   player.addEventListener('framecallback',onFirstFrame,{once:true})
   player.addEventListener('playing',()=>{
    if(project!==targetProject||ogvPlayer!==player)return
    if(revealed)$('monitor-status').textContent=label()
    else setTimeout(()=>{if(!revealed)onFirstFrame()},120)
   })
   ogvReady=true
   player.style.display='block'
   player.style.width='100%'
   player.style.height='100%'
   player.style.opacity='0'
   $('reload-video').hidden=true
   updateBufferBar()
   const target=getPlaybackTime?getPlaybackTime():line().start
   const startPrime=()=>{
    if(project!==targetProject||ogvPlayer!==player||revealed)return
    priming=!getPlaybackTime
    Promise.resolve(player.play()).catch(()=>{reveal()})
   }
   if(Math.abs((player.currentTime||0)-target)<0.12){
    startPrime()
    return
   }
   seekVideo(player,target,1200).then(startPrime)
  })
  player.addEventListener('progress',()=>{
   if(project===targetProject&&ogvPlayer===player)updateBufferBar()
  })
  player.addEventListener('waiting',()=>{
   if(project===targetProject&&ogvPlayer===player&&ogvReady)$('monitor-status').textContent='Buffering video…'
  })
  player.addEventListener('error',()=>{
   if(project!==targetProject||ogvPlayer!==player)return
   destroyOgv()
   if(project){
    showVisual(line())
    $('reload-video').hidden=!data.videoUrl
    $('monitor-status').textContent='Scene images (video unavailable)'
   }
  })
  $('screen').insertBefore(player,$('counter'))
  ogvPlayer=player
  player.src=src
  player.load()
 }catch{
  destroyOgv()
  if(project===targetProject)$('monitor-status').textContent='Scene images (video decoder unavailable)'
 }
}
function source(el,blob){
 if(el.src.startsWith('blob:'))URL.revokeObjectURL(el.src)
 el.removeAttribute('src')
 if(blob)el.src=URL.createObjectURL(blob)
 el.hidden=!blob
}
const pendingAudio=new WeakMap()
const pendingImages=new WeakMap()
async function ensureLineAudio(l, signal){
 if(l?.original)return l.original
 if(!l?.originalUrl)return null
 let task=pendingAudio.get(l)
 if(!task){
  task=fetch(l.originalUrl,{signal}).then(async res=>{
   if(!res.ok)throw new Error('Could not load line audio.')
   const type=l.originalType||res.headers.get('content-type')?.split(';')[0]||'audio/mpeg'
   const blob=new Blob([await res.arrayBuffer()],{type})
   l.original=blob
   return blob
  }).finally(()=>pendingAudio.delete(l))
  pendingAudio.set(l,task)
 }
 return task
}
function ensureLineImage(l){
 if(l?.image)return Promise.resolve(l.image)
 if(!l?.imageUrl)return Promise.resolve(null)
 let task=pendingImages.get(l)
 if(!task){
  task=fetch(l.imageUrl).then(async res=>{
   if(!res.ok)return null
   const type=l.imageType||res.headers.get('content-type')?.split(';')[0]||'image/png'
   const blob=new Blob([await res.arrayBuffer()],{type})
   l.image=blob
   return blob
  }).catch(()=>null).finally(()=>pendingImages.delete(l))
  pendingImages.set(l,task)
 }
 return task
}
async function ensureLinesAudio(lines, signal, onProgress){
 const missing=lines.filter(l=>!l.take&&!l.original&&l.originalUrl)
 if(!missing.length)return
 let cursor=0,done=0
 onProgress?.(0,missing.length)
 async function worker(){
  while(cursor<missing.length){
   signal?.throwIfAborted()
   const item=missing[cursor++]
   try{await ensureLineAudio(item,signal)}catch(e){if(signal?.aborted)throw e}
   done++
   onProgress?.(done,missing.length)
  }
 }
 await Promise.all(Array.from({length:Math.min(8,missing.length)},worker))
}
async function ensureAllMedia(lines, includeImages=false, signal){
 await ensureLinesAudio(lines,signal)
 if(!includeImages)return
 const missing=lines.filter(l=>!l.image&&l.imageUrl)
 let cursor=0
 async function worker(){
  while(cursor<missing.length){
   signal?.throwIfAborted()
   await ensureLineImage(missing[cursor++])
  }
 }
 await Promise.all(Array.from({length:Math.min(6,missing.length)},worker))
}
function showVisual(l){
 if(!l)return
 const hasLiveVideo=Boolean(activeVideo())
 source($('scene'),hasLiveVideo?null:l.image||null)
 if(!$('scene').src&&!hasLiveVideo){
  $('scene').src='signal.svg'
  $('scene').hidden=false
  if(l.imageUrl){
   ensureLineImage(l).then(blob=>{
    if(blob&&project&&line()===l&&!activeVideo())source($('scene'),blob)
   })
  }
 }
}
function canPlayVideo(el,type){
 if(!type)return false
 if(type==='video/ogg')return Boolean(el.canPlayType('video/ogg; codecs="theora"'))
 return Boolean(el.canPlayType(type))
}
function setMovieSource(data,enabled){
 if(movie.src.startsWith('blob:'))URL.revokeObjectURL(movie.src)
 movie.removeAttribute('src')
 if(enabled){
  movie.preload='auto'
  movie.src=data.video?URL.createObjectURL(data.video):data.videoUrl
  movie.load()
 }
 movie.hidden=!enabled
}
function fallbackToImages(){
 if(!videoOk)return
 videoOk=false
 setMovieSource(null,false)
 if(project){
  showVisual(line())
  $('reload-video').hidden=!project.videoUrl
  $('monitor-status').textContent='Scene images (video unavailable)'
 }
}
movie.onerror=fallbackToImages
movie.onloadedmetadata=()=>{
 if(movie.videoWidth===0)fallbackToImages()
 else{
  $('reload-video').hidden=true
  $('monitor-status').textContent=(project?.videoUrl?'Streaming':'Video ready')+' · '+movie.videoWidth+'×'+movie.videoHeight
  updateBufferBar()
 }
}
movie.onprogress=updateBufferBar
movie.onwaiting=()=>{if(videoOk)$('monitor-status').textContent='Buffering video…'}
movie.oncanplay=()=>{if(videoOk&&movie.videoWidth>0)$('monitor-status').textContent=(project?.videoUrl?'Streaming':'Video ready')+' · '+movie.videoWidth+'×'+movie.videoHeight}
movie.onplaying=()=>{if(videoOk&&movie.videoWidth>0)$('monitor-status').textContent=(project?.videoUrl?'Streaming':'Video ready')+' · '+movie.videoWidth+'×'+movie.videoHeight}
function attachVideo(data){
 destroyOgv()
 $('reload-video').hidden=true
 const vType=data.video?.type||data.videoType||''
 const hasSource=Boolean(data.video||data.videoUrl)
 videoOk=Boolean(hasSource&&canPlayVideo(movie,vType))
 setMovieSource(data,videoOk)
 const needsOgv=location.protocol!=='file:'&&!videoOk&&vType==='video/ogg'&&hasSource
 if(needsOgv)mountOgv(data)
 else if(!videoOk&&hasSource){
  $('reload-video').hidden=!data.videoUrl
  $('monitor-status').textContent='Scene images (unsupported video format)'
 }
}
let filteredRoomStarted=false
function activeSelectionSet(){
 const roomRoles=online.active()?online.roles():[]
 if(roomRoles.length)return new Set(roomRoles)
 if(Array.isArray(project?.selectedCharacters)&&project.selectedCharacters.length)return new Set(project.selectedCharacters)
 return null
}
function applyCastOptions(autoFilter=false){
 if(!project)return
 const speakers=[...new Set(project.lines.map(item=>item.speaker||'Voice'))]
 const sel=activeSelectionSet()
 const validSel=sel?[...sel].filter(name=>speakers.includes(name)):[]
 const useSubset=validSel.length>0&&validSel.length<speakers.length
 const options=[new Option('All characters','')]
 if(useSubset&&validSel.length>1)options.push(new Option('My characters ('+validSel.length+')','__selected__'))
 options.push(...speakers.map(name=>new Option(name,name)))
 $('cast-filter').replaceChildren(...options)
 if(autoFilter&&useSubset){
  byCharacter=true
  $('cast-filter').value=validSel.length===1?validSel[0]:'__selected__'
 }else if(autoFilter){
  byCharacter=false
  $('cast-filter').value=''
 }
 $('cast-filter').hidden=!byCharacter
 $('video-order').setAttribute('aria-pressed',!byCharacter)
 $('cast-order').setAttribute('aria-pressed',byCharacter)
 populateCues()
 const order=cueOrder()
 if(order.length&&!order.some(row=>row.i===index))select(order[0].i)
 else update()
}
function load(data){
 halt()
 project=data
 project.id??=crypto.randomUUID()
 document.body.classList.add('has-pack')
 $('pack-name').textContent=data.name
 $('monitor-status').textContent=data.video||data.videoUrl?'Loading video…':'Scene images'
 $('empty-screen').hidden=true
 for(const id of ['order','counter','full','timeline'])$(id).hidden=false
 $('tag').hidden=data.id!=='demo'
 renderTimelineCues()
 attachVideo(data)
 index=0
 applyCastOptions(true)
 const first=cueOrder()[0]?.i??0
 select(first)
 save()
}
function cueOrder(){
 const rows=project.lines.map((item,i)=>({item,i,speaker:item.speaker||'Voice'}))
 const filter=byCharacter?$('cast-filter').value:''
 if(filter==='__selected__'){
  const sel=activeSelectionSet()
  return sel?rows.filter(row=>sel.has(row.speaker)):rows
 }
 if(byCharacter)rows.sort((a,b)=>a.speaker.localeCompare(b.speaker)||a.i-b.i)
 return filter?rows.filter(row=>row.speaker===filter):rows
}
function populateCues(){
 $('lines').replaceChildren()
 cueOrder().forEach(({item,i})=>{
  const button=document.createElement('button')
  button.className='cue'
  button.dataset.cue=i
  button.innerHTML='<u></u><span><b></b><em></em></span><i></i>'
  button.querySelector('u').textContent=pad(i+1)
  button.querySelector('b').textContent=item.speaker||'Voice'
  button.querySelector('em').textContent=item.text
  button.onclick=()=>select(i)
  $('lines').append(button)
 })
}
function navOrder(){
 if(online.active()&&online.roles().length){
  const roles=new Set(online.roles())
  const mine=project.lines.map((item,i)=>({item,i,speaker:item.speaker||'Voice'})).filter(row=>roles.has(row.speaker))
  if(mine.length)return mine
 }
 const filter=byCharacter?$('cast-filter').value:''
 if(filter&&filter!=='__selected__')return cueOrder()
 if(Array.isArray(project?.selectedCharacters)&&project.selectedCharacters.length){
  const sel=new Set(project.selectedCharacters)
  const mine=project.lines.map((item,i)=>({item,i,speaker:item.speaker||'Voice'})).filter(row=>sel.has(row.speaker))
  if(mine.length)return mine
 }
 return cueOrder()
}
function step(delta){
 const order=navOrder()
 const position=order.findIndex(row=>row.i===index)
 let target
 if(position>=0)target=order[position+delta]
 else if(delta>0)target=order.find(row=>row.i>index)
 else if(delta<0)target=order.findLast(row=>row.i<index)
 if(target)select(target.i)
}
function setOrder(character){
 if(!project)return
 byCharacter=character
 $('cast-filter').hidden=!character
 $('video-order').setAttribute('aria-pressed',!character)
 $('cast-order').setAttribute('aria-pressed',character)
 populateCues()
 const order=cueOrder()
 if(order.length&&!order.some(row=>row.i===index))select(order[0].i)
 else update()
}
function update(){
 for(const id of ['hear','record','take','prev','next','preview','adjust','export'])$(id).disabled=!project
 if(!project)return
 const count=project.lines.filter(l=>l.take).length
 $('count').textContent=count+' / '+project.lines.length+' TAKES'
 $('track').firstChild.style.width=count/project.lines.length*100+'%'
 Array.from($('lines').children).forEach(b=>{
  const i=Number(b.dataset.cue)
  b.setAttribute('aria-current',i===index)
  b.classList.toggle('done',!!project.lines[i].take)
  b.classList.toggle('assigned',online.active()&&online.owns(i))
  b.lastChild.textContent=project.lines[i].take?'✓':''
 })
 $('take').disabled=!line().take
 $('preview-start').hidden=!project||index===0||Boolean(playing)
 $('clip-status').textContent=pad(index+1)+'/'+project.lines.length
 const order=navOrder()
 const position=order.findIndex(row=>row.i===index)
 $('prev').disabled=position>=0?position<=0:!order.some(row=>row.i<index)
 $('next').disabled=position>=0?position>=order.length-1:!order.some(row=>row.i>index)
 $('record').disabled=!recording&&!online.canRecord(index)
 for(const id of ['nav-packs','switch-pack','browse-gb','library-gb','upload','upload-footer','library','maker','make-link'])$(id).disabled=online.active()
}
function draw(id,values){
 $(id).setAttribute('d',values.map((v,i)=>{
  const h=Math.max(.3,v*33)
  return 'M'+(i*4+2)+' '+(35-h)+'v'+(2*h)
 }).join(''))
}
function progress(t){
 const s=Math.min(line().duration,t)
 $('cursor').style.left=100*s/line().duration+'%'
 document.querySelector('time').textContent=s.toFixed(1)+'s / '+line().duration.toFixed(1)+'s'
}
function display(i){
 index=i
 const l=line()
 $('counter').textContent='LINE '+pad(i+1)+' / '+pad(project.lines.length)
 $('caption').textContent=l.text
 showVisual(l)
 progress(0)
 updateTimeline(l.start)
 update()
 shownTake=l.take
 const b=$('lines').querySelector('[data-cue="'+i+'"]'),list=$('lines')
 if(b){
  const delta=b.getBoundingClientRect().top-list.getBoundingClientRect().top
  if(delta<0||delta+b.offsetHeight>list.clientHeight)list.scrollTop+=delta
 }
 for(const [id,blob] of [['orig',l.original],['dub',l.take]]){
  draw(id,[])
  if(blob)peaks(blob,sharedAudioCtx).then(values=>{if(l===line()&&blob===(id==='orig'?l.original:l.take))draw(id,values)}).catch(error)
 }
}
function select(i){
 if(recording||i<0||i>=project.lines.length)return
 halt()
 display(i)
 const v=activeVideo()
 if(v)v.currentTime=line().start
}
const pauseIcon='<rect x="14" y="3" width="5" height="18" rx="1"></rect><rect x="5" y="3" width="5" height="18" rx="1"></rect>'
const playIcon='<path d="M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z"></path>'
function setPauseUi(visible, paused=false){
 const btn=$('pause')
 if(!btn)return
 btn.hidden=!visible
 btn.setAttribute('aria-pressed',String(paused))
 btn.querySelector('span').textContent=paused?'Resume':'Pause'
 btn.querySelector('svg').innerHTML=paused?playIcon:pauseIcon
}
async function togglePause(){
 if(!playing?.pause||!playing?.resume)return
 if(playing.paused){
  await playing.resume()
 }else{
  await playing.pause()
 }
}
function setPreviewLabel(label){
 $('preview').lastChild.textContent=label
}
function halt(){
 version++
 cancelAnimationFrame(frame)
 getPlaybackTime=null
 lastResync=0
 const v=activeVideo()
 if(v)v.pause()
 movie.pause()
 movie.playbackRate=1
 if(playing){
  playing.stop()
  playing=null
 }
 setPauseUi(false,false)
 setPreviewLabel('Watch dub')
 lastClockText=''
 lastCaptionText=''
 if(project){
  progress(0)
  updateTimeline(line().start)
  $('caption').textContent=line().text
  const current=activeVideo()
  if(current)current.currentTime=line().start
  $('preview-start').hidden=index===0
 }
}
async function play(mode, fromStart = false){
 const isPreview=mode==='preview'
 const toggle=playing?.mode===mode&&!fromStart
 halt()
 if(toggle)return
 const token=version
 if(isPreview){
  const currentProject=project
  const lines=currentProject.lines
  const backing=currentProject.backing
  const startIndex=fromStart?0:index
  const startOffset=fromStart?0:lines[startIndex].start
  const controller=new AbortController()
  const ctx=getAudioCtx()
  ctx.resume().catch(()=>{})
  let mixHandle
  const runTick=()=>{
   if(token!==version||project!==currentProject||playing?.paused)return
   const t=mixHandle.currentTime()
   const i=lines.findLastIndex(l=>l.start<=t)
   if(i>=0&&i!==index)display(i)
   const cap=i>=0&&t<lines[i].start+lines[i].duration?lines[i].text:''
   if(cap!==lastCaptionText){lastCaptionText=cap;$('caption').textContent=cap}
   progress(i>=0?Math.max(0,t-lines[i].start):0)
   updateTimeline(t)
   syncVideoToTime(activeVideo(),t)
   frame=requestAnimationFrame(runTick)
  }
  playing={
   mode,
   paused:false,
   pause:async()=>{
    if(!mixHandle||playing.paused)return
    playing.paused=true
    cancelAnimationFrame(frame)
    await mixHandle.pause()
    const v=activeVideo()
    if(v)v.pause()
    setPauseUi(true,true)
    status('Paused.')
   },
   resume:async()=>{
    if(!mixHandle||!playing.paused)return
    playing.paused=false
    await mixHandle.resume()
    if(token!==version||project!==currentProject)return
    const v=activeVideo()
    if(v)Promise.resolve(v.play()).catch(()=>{})
    setPauseUi(true,false)
    status('Playing dub…')
    lastResync=performance.now()
    runTick()
   },
   stop:()=>{controller.abort();mixHandle?.stop()}
  }
  setPreviewLabel('Stop dub')
  $('preview-start').hidden=true
  status('Preparing dub…')
  try{
   const activeTargets=lines.filter(l=>l.start+l.duration>startOffset)
   await ensureLinesAudio(activeTargets,controller.signal,(done,total)=>{
    if(token===version&&project===currentProject)status('Loading clips ('+done+'/'+total+')…')
   })
   if(token!==version||project!==currentProject)return
   mixHandle=await prepareMix(ctx,lines,backing,{
    startOffset,
    signal:controller.signal,
    onProgress:(done,total)=>{if(token===version&&project===currentProject)status('Preparing dub ('+done+'/'+total+')…')},
    onEnd:()=>{if(token===version&&project===currentProject)halt()}
   })
   if(token!==version||project!==currentProject){mixHandle.stop();return}
   const v=activeVideo()
   if(v){
    status('Syncing video…')
    await seekVideo(v,startOffset,v===movie?1500:700)
    if(token!==version||project!==currentProject){mixHandle.stop();return}
   }
   display(startIndex)
   lastCaptionText=fromStart&&lines[0].start>0?'':lines[startIndex].text
   $('caption').textContent=lastCaptionText
   getPlaybackTime=()=>mixHandle.currentTime()
   lastResync=performance.now()
   await mixHandle.start()
   if(token!==version||project!==currentProject){mixHandle.stop();return}
   const currentV=activeVideo()
   if(currentV)Promise.resolve(currentV.play()).catch(()=>{})
   setPauseUi(true,false)
   status('Playing dub from line '+(startIndex+1)+'…')
   runTick()
  }catch(e){
   if(token===version&&project===currentProject){halt();error(e)}
  }
  return
 }
 const currentCue=line()
 let blob=mode==='take'?currentCue.take:currentCue.original
 if(mode!=='take'&&!blob&&currentCue.originalUrl){
  status('Loading clip…')
  try{
   blob=await ensureLineAudio(currentCue)
  }catch(e){
   if(token===version){halt();error(e)}
   return
  }
  if(token!==version)return
  if(currentCue===line()&&blob)peaks(blob,sharedAudioCtx).then(values=>{if(currentCue===line()&&blob===currentCue.original)draw('orig',values)}).catch(()=>{})
 }
 if(!blob)return
 const audio=new Audio(URL.createObjectURL(blob))
 const cueStart=line().start
 const runClipTick=()=>{
  if(token!==version||playing?.paused)return
  const t=cueStart+audio.currentTime
  progress(audio.currentTime)
  updateTimeline(t)
  syncVideoToTime(activeVideo(),t)
  frame=requestAnimationFrame(runClipTick)
 }
 playing={
  mode,
  paused:false,
  pause:async()=>{
   if(playing.paused)return
   playing.paused=true
   cancelAnimationFrame(frame)
   audio.pause()
   const v=activeVideo()
   if(v)v.pause()
   setPauseUi(true,true)
   status('Paused.')
  },
  resume:async()=>{
   if(!playing.paused)return
   playing.paused=false
   const v=activeVideo()
   const p=audio.play()
   if(v)Promise.resolve(v.play()).catch(()=>{})
   await p
   if(token!==version)return
   setPauseUi(true,false)
   status('')
   lastResync=performance.now()
   runClipTick()
  },
  stop:()=>{audio.pause();URL.revokeObjectURL(audio.src)}
 }
 audio.onended=()=>{if(token===version)halt()}
 audio.onerror=()=>{if(token===version){halt();status('Unable to play this audio format.')}}
 const v=activeVideo()
 if(v){
  status('Syncing video…')
  await seekVideo(v,cueStart,v===movie?1200:700)
  if(token!==version)return
 }
 getPlaybackTime=()=>cueStart+audio.currentTime
 lastResync=performance.now()
 status('')
 setPauseUi(true,false)
 const playPromise=audio.play()
 if(v)Promise.resolve(v.play()).catch(()=>{})
 await playPromise
 runClipTick()
}
async function capture(){
 if(recording){stop();return}
 if(!online.canRecord(index))return
 halt()
 recording=true
 document.body.classList.add('is-recording')
 const disabled=[...document.querySelectorAll('nav button,main button:not(#record):not(#full)')].filter(b=>!b.disabled)
 disabled.forEach(b=>b.disabled=true)
 const label=$('record').querySelector('b')
 label.textContent='Stop'
 status('Waiting for microphone…')
 const recVideo=activeVideo()
 if(recVideo)seekVideo(recVideo,line().start,1200)
 let start, reference
 const live=[]
 try{
  const recCue=line()
  if($('hear-during').checked&&!recCue.original&&recCue.originalUrl){
   ensureLineAudio(recCue).catch(()=>{})
  }
  const {blob}=await record(recCue.duration,settings,level=>{
   setLevel(level)
   if(!start){
    start=performance.now()
    status('Recording…')
    const v=activeVideo()
    if(v)Promise.resolve(v.play()).catch(()=>{})
    if($('hear-during').checked&&line().original){
     reference=new Audio(URL.createObjectURL(line().original))
     reference.play().catch(error)
    }
   }
   const t=(performance.now()-start)/1000
   progress(t)
   const bin=Math.min(179,Math.floor(180*t/line().duration))
   live[bin]=Math.max(live[bin]||0,level)
   draw('dub',live)
  })
  await peaks(blob)
  if(online.active())await online.share(index,blob)
  line().take=blob
  if(online.active())status('Take shared with the room.')
  else save()
 }catch(e){if(e.name==='AbortError')status('Cancelled');else error(e)}
 finally{
  recording=false
  setLevel(0)
  document.body.classList.remove('is-recording')
  if(reference){reference.pause();URL.revokeObjectURL(reference.src)}
  label.textContent='Start recording'
  disabled.forEach(b=>b.disabled=false)
  select(index)
 }
}
function modal(title,html){
 halt()
 $('modal').querySelector('h2').textContent=title
 $('body').innerHTML=html
 $('modal').showModal()
}
function action(text,fn){
 const b=document.createElement('button')
 b.className='box'
 b.textContent=text
 b.onclick=()=>{$('modal').close();Promise.resolve().then(fn).catch(error)}
 $('body').append(b)
}
$('close').onclick=()=>$('modal').close()
$('prev').onclick=()=>step(-1)
$('next').onclick=()=>step(1)
$('video-order').onclick=()=>setOrder(false)
$('cast-order').onclick=()=>setOrder(true)
$('cast-filter').onchange=()=>setOrder(true)
$('record').onclick=capture
for(const mode of ['hear','take','preview'])$(mode).onclick=()=>play(mode).catch(error)
$('pause').onclick=()=>togglePause().catch(error)
$('preview-start').onclick=()=>play('preview',true).catch(error)
$('full').onclick=()=>document.fullscreenElement?document.exitFullscreen():$('screen').requestFullscreen().catch(error)
const serverMode=location.protocol!=='file:'
let pendingMultiplayer=false
function applyImportedPack(imported, opts={}){
 if(recording||online.active())throw new Error('Finish your current recording or room before importing.')
 const openRoom=Boolean(opts.multiplayer||pendingMultiplayer)
 pendingMultiplayer=false
 load(imported)
 online.packChanged?.()
 if(openRoom&&serverMode)online.openCreate?.()
}
const gbBrowser=gameBananaBrowser(applyImportedPack, { onVideoHint: prefetchOgv })
if(serverMode){
 for(const id of ['nav-packs','browse-gb','library-gb'])$(id).hidden=false
 $('nav-packs').onclick=()=>{pendingMultiplayer=false;gbBrowser.open()}
 $('browse-gb').onclick=()=>{pendingMultiplayer=false;gbBrowser.open()}
 $('library-gb').onclick=()=>{pendingMultiplayer=false;closeLibrary();gbBrowser.open()}
}
function openImport(forMultiplayer=false){
 pendingMultiplayer=forMultiplayer===true
 modal('Import a pack ZIP','<div id="drop-pack">Drop a pack ZIP here<br><small>Stored only in this browser</small></div>')
 action('Choose pack ZIP',()=>$('file').click())
 if(serverMode&&!online.active()){
  action('Browse GameBanana Dub Mode',()=>{$('modal').close();gbBrowser.open()})
  $('body').append(gameBananaForm(imported=>{
   applyImportedPack(imported)
   $('modal').close()
  },$('modal')))
 }
 const drop=$('drop-pack')
 drop.ondrop=event=>{
  event.preventDefault()
  event.stopPropagation()
  $('modal').close()
  importFile(event.dataTransfer.files[0])
 }
}
$('upload').onclick=()=>openImport(false)
$('switch-pack').onclick=()=>{if(serverMode){pendingMultiplayer=false;gbBrowser.open()}else openImport(false)}
$('reload-video').onclick=()=>{if(project){$('monitor-status').textContent='Loading video…';attachVideo(project)}}
$('timeline').onclick=e=>{
 if(!project||recording)return
 const rect=$('timeline').getBoundingClientRect()
 const ratio=Math.max(0,Math.min(1,(e.clientX-rect.left)/rect.width))
 const target=ratio*(timelineDuration||totalTimelineDuration())
 const i=Math.max(0,project.lines.findLastIndex(l=>l.start<=target))
 select(i)
}
$('timeline').onkeydown=e=>{
 if(!project||recording)return
 if(e.key==='ArrowLeft'){e.preventDefault();step(-1)}
 if(e.key==='ArrowRight'){e.preventDefault();step(1)}
}
$('upload-footer').onclick=()=>openImport(false)
$('demo').onclick=async()=>{if(!online.active())load(await demo())}
async function importFile(file){
 if(!file||recording||online.active())return
 halt()
 status('Reading pack…')
 try{
  const imported=await unpack(file)
  if(!recording&&!online.active()){applyImportedPack(imported)}
 }catch(e){error(e)}
}
$('file').onchange=e=>{importFile(e.target.files[0]);e.target.value=''}
window.ondragover=e=>e.preventDefault()
window.ondrop=e=>{
 e.preventDefault()
 if(!document.querySelector('dialog[open]'))importFile(e.dataTransfer.files[0])
}
$('studio').onclick=()=>{pendingMultiplayer=false;halt();gbBrowser.close?.();window.scrollTo(0,0)}
$('maker').onclick=()=>{halt();openMaker(load)}
$('make-link').onclick=()=>$('maker').click()
$('guide').onclick=()=>$('help').click()
let libraryVersion=0
function closeLibrary(){
 libraryVersion++
 $('library-drawer').hidden=true
 document.body.classList.remove('library-open')
}
async function library(recordings=false){
 if(online.active())return
 const token=++libraryVersion
 const list=$('library-items')
 list.replaceChildren()
 $('library-title').textContent=recordings?'Recordings':'Packs'
 $('library-filter').value=''
 $('library-upload').hidden=recordings
 $('library-drawer').hidden=false
 document.body.classList.add('library-open')
 function add(text,callback){
  const button=document.createElement('button')
  button.className='box'
  button.textContent=text
  button.onclick=()=>{closeLibrary();Promise.resolve(callback()).catch(error)}
  list.append(button)
 }
 try{
  for(const id of await store('getAllKeys')){
   const p=await store('get',id)
   if(token!==libraryVersion)return
   const takes=p.lines.filter(l=>l.take).length
   if(!recordings||takes)add(p.name+' · '+takes+'/'+p.lines.length,()=>load(p))
  }
 }catch{status('Local library unavailable.')}
 if(token!==libraryVersion)return
 if(!list.childElementCount){
  const empty=document.createElement('p')
  empty.textContent=recordings?'No recordings yet. Record a take to start.':'No local packs. Upload a ZIP or try the sample.'
  list.append(empty)
 }
 if(!recordings)add('Open sample',async()=>load(await demo()))
}
$('library-filter').oninput=({target})=>{
 for(const button of $('library-items').querySelectorAll('button'))button.hidden=!button.textContent.toLowerCase().includes(target.value.toLowerCase())
}
$('library-close').onclick=closeLibrary
$('library-upload').onclick=()=>openImport(false)
$('library').onclick=$('quick-packs').onclick=()=>library()
$('recordings').onclick=$('quick-recordings').onclick=()=>library(true)
$('help').onclick=()=>modal('How to dub','Listen to the selected line, then press R to record. Your microphone stops when the cue ends. Recording again replaces that take.<br><br>Use ← and → to change lines. Space plays the original. Preview fills missing takes with the original audio.<br><br>Drop a ZIP with matching audio and text filenames here, or use Pack maker to mark lines in a video. Export a session to keep your work.')
$('mic').onclick=async()=>{
 modal('Mic settings','<select aria-label="Input device" id="inputs"><option value="">Default microphone</option></select>')
 const inputs=$('inputs')
 for(const [key,name] of Object.entries({noise:'Noise suppression',echo:'Echo cancellation',auto:'Automatic gain'})){
  const label=document.createElement('label')
  label.innerHTML='<input type="checkbox"> '+name
  label.firstChild.checked=settings[key]??true
  label.onchange=e=>{settings[key]=e.target.checked;persist()}
  $('body').append(label)
 }
 function persist(){localStorage.setItem('inputs',JSON.stringify(settings))}
 inputs.onchange=()=>{settings.deviceId=inputs.value;persist()}
 try{
  for(const d of await navigator.mediaDevices.enumerateDevices()){
   if(d.kind==='audioinput'&&d.deviceId)inputs.add(new Option(d.label||'Microphone '+inputs.length,d.deviceId))
  }
  inputs.value=settings.deviceId||''
 }catch(e){error(e)}
}
$('adjust').onclick=()=>{
 modal('Mix line','Adjust this line in the finished mix.')
 for(const [key,name,max,min,scale,unit] of [['volume','Volume',200,0,100,'%'],['offset','Timing',1000,-1000,1000,' ms']]){
  const label=document.createElement('label')
  label.innerHTML=name+' <output></output><input type="range" step="5" min="'+min+'" max="'+max+'">'
  const input=label.lastChild
  input.value=(line()[key]??(key==='volume'?1:0))*scale
  input.oninput=()=>{line()[key]=Number(input.value)/scale;label.querySelector('output').value=input.value+unit}
  input.oninput()
  input.onchange=save
  $('body').append(label)
 }
}
function download(blob,ext){
 const a=document.createElement('a')
 a.download=project.name+ext
 a.href=URL.createObjectURL(blob)
 a.click()
 setTimeout(()=>URL.revokeObjectURL(a.href),60000)
}
$('export').onclick=()=>{
 modal('Export','Unrecorded lines use the original voice in the mix.')
 action('Audio mix · WAV',async()=>{
  status('Loading remaining clips…')
  await ensureAllMedia(project.lines,false)
  download(await render(project.lines,project.backing),'.wav')
  status('')
 })
 action('Session with takes · ZIP',async()=>{
  status('Loading pack media…')
  await ensureAllMedia(project.lines,true)
  download(await pack(project),'-session.zip')
  status('')
 })
 action('Original pack · ZIP',async()=>{
  status('Loading pack media…')
  await ensureAllMedia(project.lines,true)
  download(await pack({...project,lines:project.lines.map(({take,offset,volume,...l})=>l)}),'.zip')
  status('')
 })
 action('Dubbed video · WebM',async()=>{
  modal('Rendering video','Keep this tab visible until the video finishes.<progress max="100"></progress>')
  const controller=new AbortController()
  const cancel=()=>{if(!$('modal').open)controller.abort()}
  $('modal').addEventListener('close',cancel)
  const bar=$('body').querySelector('progress')
  try{
   await ensureAllMedia(project.lines,true,controller.signal)
   const mix=await render(project.lines,project.backing)
   controller.signal.throwIfAborted()
   download(await videoMix(project,mix,'signal.svg',n=>bar.value=n,controller.signal),'.webm')
  }finally{
   $('modal').removeEventListener('close',cancel)
   if(!controller.signal.aborted)$('modal').close()
  }
 })
}
document.addEventListener('keydown',e=>{
 if(e.key==='Escape'&&!$('library-drawer').hidden&&!document.querySelector('dialog[open]'))closeLibrary()
 if(!project||e.repeat||e.ctrlKey||e.metaKey||e.altKey||document.querySelector('dialog[open]')||document.body.classList.contains('show-packs'))return
 const id={KeyR:'record',ArrowLeft:'prev',ArrowRight:'next',Space:'hear'}[e.code]
 if(id){e.preventDefault();$(id).click()}
 if(e.key==='Escape')recording?stop():halt()
})
const online=collaboration({
 project:()=>project,
 importPack:()=>{$('online').close();openImport(true)},
 browsePack:()=>{pendingMultiplayer=true;$('online').close();gbBrowser.open()},
 loadGameBananaPack:(modId,fileId,options)=>gbBrowser.loadPack(modId,fileId,options),
 enter:current=>{
  closeLibrary()
  soloProject=project||null
  load({...current,lines:current.lines.map(({take,volume,offset,...line})=>line)})
 },
 leave:()=>{if(soloProject){load(soloProject);soloProject=null}},
 sync:()=>{
  if(!project||recording)return
  if(!online.active())filteredRoomStarted=false
  else if(online.started()&&!filteredRoomStarted){
   filteredRoomStarted=true
   applyCastOptions(true)
  }
  update()
  const take=line().take
  if(take===shownTake)return
  shownTake=take
  draw('dub',[])
  if(take)peaks(take).then(values=>{if(line().take===take)draw('dub',values)}).catch(error)
 },
 error,
 busy:()=>recording
})
let initial
try{initial=await store('get',localStorage.getItem('current')||'')}catch{}
if(initial)load(initial)
else{
 $('counter').hidden=$('full').hidden=$('scene').hidden=true
 update()
}
