import { createServer } from 'node:http'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { pipeline } from 'node:stream/promises'
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib'
import { gameBananaImporter, profileId } from './gamebanana.js'

const day = 86400000
const mediaTypes = new Set(['audio/webm','audio/ogg','audio/mp4','audio/wav'])
const mime = { html:'text/html', js:'text/javascript', css:'text/css', wav:'audio/wav', svg:'image/svg+xml', wasm:'application/wasm' }
const compressible = new Set(['html','js','css','svg','wasm'])
const files = ['index.html','app.js','collab.js','audio.js','video.js','packs.js','gamebanana-client.js','maker.js','maker.css','style.css','signal.svg',
  'vendor/fflate/esm/browser.js',
  'vendor/ogv/ogv.js','vendor/ogv/ogv-worker-video.js','vendor/ogv/ogv-worker-audio.js',
  'vendor/ogv/ogv-demuxer-ogg-wasm.js','vendor/ogv/ogv-demuxer-ogg-wasm.wasm',
  'vendor/ogv/ogv-decoder-video-theora-wasm.js','vendor/ogv/ogv-decoder-video-theora-wasm.wasm',
  'vendor/ogv/ogv-decoder-audio-vorbis-wasm.js','vendor/ogv/ogv-decoder-audio-vorbis-wasm.wasm',
  ...Array.from({length:6}, (_,i)=>'line'+(i+1)+'.wav')]
const assets = new Map(files.map(file => {
  const raw = readFileSync(new URL(file, import.meta.url))
  const ext = file.split('.').pop()
  const etag = '"' + createHash('sha256').update(raw).digest('hex').slice(0, 16) + '"'
  const canCompress = compressible.has(ext)
  const br = canCompress ? brotliCompressSync(raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } }) : null
  const gz = canCompress ? gzipSync(raw, { level: 6 }) : null
  const cacheControl = file.startsWith('vendor/') ? 'public, max-age=86400' : 'no-cache'
  return ['/' + file, { raw, br, gz, etag, type: mime[ext], cacheControl, canCompress }]
}))
const fail = (status,message) => { throw Object.assign(new Error(message),{status}) }

async function read(req, limit) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) fail(413,'Request is too large.')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

function cleanName(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 24)
}

export function studioServer({secure=false, gameBananaOptions={}}={}) {
  const sessions = new Map()
  const rooms = new Map()
  const gameBanana = gameBananaImporter(gameBananaOptions)
  const cleanup = setInterval(()=>{
    const now = Date.now()
    for (const [code,room] of rooms) if (room.expires<=now) rooms.delete(code)
    for (const [token,session] of sessions) if (session.expires<=now) sessions.delete(token)
    gameBanana.sweep()
  },60000)
  cleanup.unref()

  async function handle(req,res) {
    const url = new URL(req.url,'http://localhost')
    const path = (url.pathname==='/' || /^\/packs(?:\/[1-9]\d{0,9})?\/?$/.test(url.pathname)) ? '/index.html' : url.pathname
    if ((req.method==='GET' || req.method==='HEAD') && assets.has(path)) {
      const asset = assets.get(path)
      res.setHeader('Content-Type', asset.type)
      res.setHeader('ETag', asset.etag)
      res.setHeader('Cache-Control', asset.cacheControl)
      if (asset.canCompress) res.setHeader('Vary', 'Accept-Encoding')
      if (req.headers['if-none-match'] === asset.etag) {
        res.statusCode = 304
        res.end()
        return
      }
      const enc = req.headers['accept-encoding'] || ''
      let body = asset.raw
      if (asset.br && /\bbr\b/.test(enc) && asset.br.byteLength < asset.raw.byteLength) {
        body = asset.br
        res.setHeader('Content-Encoding', 'br')
      } else if (asset.gz && /\bgzip\b/.test(enc) && asset.gz.byteLength < asset.raw.byteLength) {
        body = asset.gz
        res.setHeader('Content-Encoding', 'gzip')
      }
      res.setHeader('Content-Length', body.byteLength)
      res.end(req.method === 'HEAD' ? undefined : body)
      return
    }
    if (!path.startsWith('/api/')) fail(404,'Page unavailable.')
    res.setHeader('Cache-Control','no-store')
    if (req.method!=='GET' && req.headers.origin) {
      const expected = (secure?'https://':'http://')+req.headers.host
      if (req.headers.origin!==expected) fail(403,'Use the studio from its own address.')
    }
    const token = /(?:^|;\s*)vm_session=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie||'')?.[1]
    const now = Date.now()
    let session = token && sessions.get(token)
    if (session?.expires<=now) { sessions.delete(token); session=null }
    const post = req.method==='POST'
    const json = async () => {
      try { return JSON.parse(await read(req,32768)) }
      catch (error) { if(error.status) throw error; fail(400,'Invalid request.') }
    }
    const send = object => {
      res.setHeader('Content-Type','application/json')
      res.end(JSON.stringify(object))
    }
    const cookie = (value,age) => res.setHeader('Set-Cookie','vm_session='+value+'; Path=/; HttpOnly; SameSite=Strict; Max-Age='+age+(secure?'; Secure':''))
    const ensureSession = () => {
      if (session) {
        session.expires = now + day
        return session.id
      }
      if (sessions.size>=2048) {
        for (const [key,entry] of sessions) if (entry.expires<=now) sessions.delete(key)
        if (sessions.size>=2048) fail(429,'Too many active sessions. Try again later.')
      }
      const next = randomBytes(32).toString('hex')
      session = {id:randomBytes(8).toString('hex'),expires:now+day}
      sessions.set(next,session)
      cookie(next,86400)
      return session.id
    }
    if (path==='/api/health' && req.method==='GET') return send({ok:true})
    if (path==='/api/gamebanana/mods' && req.method==='GET') {
      return send(await gameBanana.mods({
        page: url.searchParams.get('page') || 1,
        sort: url.searchParams.get('sort') || 'new',
        query: url.searchParams.get('q') || ''
      }))
    }
    if (path==='/api/gamebanana/profile' && post) {
      const body=await json()
      const modId=body?.modId ? String(body.modId) : profileId(body?.url)
      return send(await gameBanana.profile(modId))
    }
    if (path==='/api/gamebanana/load' && post) {
      const body=await json()
      const modId=body?.modId ? String(body.modId) : profileId(body?.url)
      const asyncMode=Boolean(body?.async)
      const result=await gameBanana.loadPack(modId, body?.fileId, { asyncMode })
      if (asyncMode && result.stage!=='ready') res.statusCode=202
      return send(result)
    }
    if (path.startsWith('/api/gamebanana/progress/') && req.method==='GET') {
      const key=path.slice('/api/gamebanana/progress/'.length)
      return send(gameBanana.getProgress(key))
    }
    if (path.startsWith('/api/gamebanana/index/') && req.method==='GET') {
      const key=path.slice('/api/gamebanana/index/'.length)
      return send(await gameBanana.getPackIndex(key))
    }
    if (path.startsWith('/api/gamebanana/bundle/') && post) {
      const key=path.slice('/api/gamebanana/bundle/'.length)
      const body=await json()
      const bundle=await gameBanana.openBundle(key, body?.indices)
      res.setHeader('Content-Type','application/octet-stream')
      res.setHeader('Cache-Control','private, max-age=3600')
      res.setHeader('Content-Length',bundle.totalSize)
      try {
        await pipeline(bundle.stream,res)
      } catch (err) {
        if (err.code==='ERR_STREAM_PREMATURE_CLOSE' || err.code==='ECONNRESET' || req.aborted || res.destroyed) return
        throw err
      }
      return
    }
    if (path.startsWith('/api/gamebanana/file/') && (req.method==='GET' || req.method==='HEAD')) {
      const parts=path.slice('/api/gamebanana/file/'.length).split('/')
      if (parts.length!==2) fail(400,'Invalid pack file reference.')
      const file=await gameBanana.openFile(parts[0],parts[1],req.headers.range)
      res.setHeader('Content-Type',file.type)
      res.setHeader('Accept-Ranges','bytes')
      res.setHeader('ETag',`"${parts[0]}-${parts[1]}-${file.totalSize}"`)
      res.setHeader('Cache-Control','private, max-age=3600')
      if (file.range) {
        res.statusCode=206
        res.setHeader('Content-Range',`bytes ${file.range.start}-${file.range.end}/${file.totalSize}`)
      }
      res.setHeader('Content-Length',file.size)
      if (req.method==='HEAD') {
        file.stream?.destroy()
        res.end()
        return
      }
      try {
        await pipeline(file.stream,res)
      } catch (err) {
        if (err.code==='ERR_STREAM_PREMATURE_CLOSE' || err.code==='ECONNRESET' || req.aborted || res.destroyed) return
        throw err
      }
      return
    }

    const body = post && !path.endsWith('/take') ? await json() : null
    const code = String(body?.code || url.searchParams.get('code') || '').toUpperCase()
    let room = rooms.get(code)
    if (room?.expires<=now) { rooms.delete(code); room=null }
    const state = (room,viewer) => ({
      code:room.code, host:room.host, you:viewer, pack:room.pack, packKey:room.packKey||null, packName:room.packName||null,
      speakers:room.speakers, started:room.started,
      players:[...room.players].map(([id,player])=>({id,...player})),
      takes:Object.fromEntries([...room.takes].map(([cue,take])=>[cue,take.id]))
    })
    if (path==='/api/create' && post) {
      const {pack,speakers,packKey,packName}=body||{}
      const validKey = typeof packKey==='string' && /^[1-9]\d{0,9}-[1-9]\d{0,9}$/.test(packKey) ? packKey : null
      const safePackName = typeof packName==='string' ? packName.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 120) : ''
      if (!/^[a-f0-9]{64}$/.test(pack) || !Array.isArray(speakers) || !speakers.length ||
          speakers.length>300 || speakers.some(s=>typeof s!=='string'||!s||s.length>100)) fail(400,'Choose a supported voice pack.')
      const playerId=ensureSession()
      if (rooms.size>=64 || [...rooms.values()].filter(entry=>entry.host===playerId).length>=3)
        fail(409,'Room limit reached. Close an existing room first.')
      let invite
      do { invite=randomBytes(4).toString('hex').toUpperCase() } while (rooms.has(invite))
      room={code:invite,host:playerId,pack,packKey:validKey,packName:safePackName||null,speakers,started:false,players:new Map(),takes:new Map(),expires:now+day,nextPlayer:1}
      room.players.set(playerId,{name:cleanName(body?.name)||'Player '+room.nextPlayer++,roles:[],ready:false})
      rooms.set(invite,room)
      return send(state(room,playerId))
    }
    if (!room) fail(404,'Room expired or the code is incorrect.')
    if (path==='/api/room-info' && req.method==='GET') {
      return send({
        code:room.code,
        packKey:room.packKey||null,
        packName:room.packName||null,
        speakers:room.speakers,
        started:room.started,
        players:[...room.players.values()].map(p=>({name:p.name,roles:p.roles,ready:p.ready}))
      })
    }
    if (path==='/api/join' && post) {
      const roleFirst = Boolean(body?.roleFirst && room.packKey)
      const keyMatch = Boolean(room.packKey && body?.packKey && body.packKey===room.packKey)
      if (!roleFirst && !keyMatch && body.pack!==room.pack) fail(409,'Load the same voice pack as the host.')
      const playerId=ensureSession()
      const displayName=cleanName(body?.name)
      if (!room.players.has(playerId)) {
        if (room.started || room.players.size>=12) fail(409,'This room is already running or full.')
        room.players.set(playerId,{name:displayName||'Player '+room.nextPlayer++,roles:[],ready:false})
      } else if (displayName) {
        room.players.get(playerId).name=displayName
      }
      return send(state(room,playerId))
    }
    if (!session) fail(401,'Join this room first.')
    const playerId=session.id
    const player=room.players.get(playerId)
    if (!player) fail(403,'Join this room first.')
    session.expires=now+day
    if (path==='/api/room' && req.method==='GET') return send(state(room,playerId))
    if (path==='/api/leave' && post) {
      if (playerId===room.host) rooms.delete(room.code)
      else {
        room.players.delete(playerId)
        if (room.started) room.players.get(room.host).roles.push(...player.roles)
      }
      return send({})
    }
    if (path==='/api/roles' && post) {
      const roles=body.roles
      const taken=[...room.players].filter(([id])=>id!==playerId).flatMap(([,p])=>p.roles)
      if (room.started || !Array.isArray(roles) || roles.length>room.speakers.length ||
          roles.some(role=>!room.speakers.includes(role)||taken.includes(role))) fail(409,'One or more roles are unavailable.')
      player.roles=[...new Set(roles)]
      player.ready=Boolean(body.ready && roles.length)
      return send(state(room,playerId))
    }
    if (path==='/api/start' && post) {
      const players=[...room.players.values()]
      if (playerId!==room.host || room.started || !players.every(p=>p.ready) ||
          !room.speakers.every(role=>players.some(p=>p.roles.includes(role)))) fail(409,'Assign all roles and wait for the cast to be ready.')
      room.started=true
      return send(state(room,playerId))
    }
    if (path==='/api/take') {
      const cueText=url.searchParams.get('cue')
      const cue=Number(cueText)
      if (!/^\d+$/.test(cueText)||!room.speakers[cue]) fail(400,'Unknown cue.')
      if (post) {
        if (!room.started || !player.roles.includes(room.speakers[cue])) fail(403,'This cue is assigned to another player.')
        const mime=req.headers['content-type']?.split(';')[0]
        if (!mediaTypes.has(mime)) fail(415,'Unsupported audio format.')
        const bytes=await read(req,4*1024*1024)
        if (!bytes.length) fail(400,'Empty take.')
        if (rooms.get(code)!==room || room.players.get(playerId)!==player) fail(409,'Your room membership changed.')
        const occupied=[...rooms.values()].reduce((total,entry)=>total+[...entry.takes.values()].reduce((sum,take)=>sum+take.bytes.length,0),0)
        if (occupied+bytes.length-(room.takes.get(cue)?.bytes.length||0)>128*1024*1024) fail(507,'Room recording storage is full.')
        room.takes.set(cue,{id:randomUUID(),mime,bytes})
        return send(state(room,playerId))
      }
      const take=room.takes.get(cue)
      if (req.method==='GET' && take?.id===url.searchParams.get('id')) {
        res.setHeader('Content-Type',take.mime)
        res.end(take.bytes)
        return
      }
      fail(404,'Take is no longer available.')
    }
    fail(404,'Unknown room action.')
  }

  const server=createServer((req,res)=>{
    res.setHeader('X-Content-Type-Options','nosniff')
    handle(req,res).catch(error=>{
      if (res.destroyed) return
      if (res.headersSent) { res.destroy(); return }
      res.removeHeader('Content-Length')
      res.statusCode=error.status||500
      if (error.status===416 && error.totalSize!==undefined) res.setHeader('Content-Range','bytes */'+error.totalSize)
      res.setHeader('Cache-Control','no-store')
      res.setHeader('Content-Type','application/json')
      if (!error.status) console.error(error)
      res.end(JSON.stringify({error:error.status?error.message:'The server could not complete the request.'}))
    })
  })
  server.once('close',()=>clearInterval(cleanup))
  return server
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const onRender=process.env.RENDER_SERVICE_TYPE==='web'
  const host=process.env.VOICEMATH_HOST||(onRender?'0.0.0.0':'127.0.0.1')
  const port=Number(process.env.PORT||8040)
  studioServer({
    secure:process.env.VOICEMATH_HTTPS==null ? onRender : process.env.VOICEMATH_HTTPS==='1',
    gameBananaOptions:{approved:process.env.VOICEMATH_GAMEBANANA_FILES||''}
  })
    .listen(port,host,()=>console.log('VoiceMath listening on '+host+':'+port))
}
