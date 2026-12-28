import { createServer } from 'node:http'
import { randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto'
import { readFileSync, mkdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { pathToFileURL } from 'node:url'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { gameBananaImporter, profileId } from './gamebanana.js'

const derive = promisify(scrypt)
const day = 86400000
const mediaTypes = new Set(['audio/webm','audio/ogg','audio/mp4','audio/wav'])
const mime = { html:'text/html', js:'text/javascript', css:'text/css', wav:'audio/wav', svg:'image/svg+xml' }
const files = ['index.html','app.js','collab.js','audio.js','video.js','packs.js','gamebanana-client.js','maker.js','maker.css','style.css','signal.svg',
  'vendor/fflate/esm/browser.js', ...Array.from({length:6}, (_,i)=>'line'+(i+1)+'.wav')]
const assets = new Map(files.map(file=>['/'+file, readFileSync(new URL(file,import.meta.url))]))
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

export function studioServer(database, {secure=false, gameBananaOptions={}}={}) {
  const db = new DatabaseSync(database)
  db.exec('CREATE TABLE IF NOT EXISTS users (name TEXT PRIMARY KEY, salt TEXT, digest BLOB); CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, name TEXT, expires INTEGER)')
  const rooms = new Map()
  const attempts = new Map()
  const gameBanana = gameBananaImporter(gameBananaOptions)
  let transfers=0
  const cleanup = setInterval(()=>{
    const now = Date.now()
    for (const [code,room] of rooms) if (room.expires<=now) rooms.delete(code)
    for (const [key,entry] of attempts) if (entry.until<=now) attempts.delete(key)
    db.prepare('DELETE FROM sessions WHERE expires<=?').run(now)
    gameBanana.sweep()
  },60000)
  cleanup.unref()

  async function handle(req,res) {
    const url = new URL(req.url,'http://localhost')
    const path = ['/', '/user/'].includes(url.pathname) ? '/index.html' : url.pathname
    if (req.method==='GET' && assets.has(path)) {
      res.setHeader('Content-Type',mime[path.split('.').pop()])
      res.end(assets.get(path))
      return
    }
    if (!path.startsWith('/api/')) fail(404,'Page unavailable.')
    res.setHeader('Cache-Control','no-store')
    if (req.method!=='GET' && req.headers.origin) {
      const expected = (secure?'https://':'http://')+req.headers.host
      if (req.headers.origin!==expected) fail(403,'Use the studio from its own address.')
    }
    const token = /(?:^|;\s*)vm_session=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie||'')?.[1]
    const user = token && db.prepare('SELECT name FROM sessions WHERE token=? AND expires>?').get(token,Date.now())?.name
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
    if (path==='/api/health' && req.method==='GET') return send({ok:true})
    if (path==='/api/account' && req.method==='GET') return send({user:user||null})
    if (path==='/api/logout' && post) {
      if(token) db.prepare('DELETE FROM sessions WHERE token=?').run(token)
      cookie('',0)
      return send({})
    }
    if (post && ['/api/register','/api/login'].includes(path)) {
      const key=req.socket.remoteAddress
      const now=Date.now()
      let attempt=attempts.get(key)
      if (!attempt || attempt.until<=now) {
        attempt={until:now+60000,count:0}
        attempts.set(key,attempt)
      }
      if (++attempt.count>20) fail(429,'Try again in a minute.')
      const body=await json()
      const name=typeof body?.name==='string' ? body.name.trim().toLowerCase() : ''
      const password=body?.password
      if (!/^[a-z0-9_-]{3,24}$/.test(name) || typeof password!=='string' || password.length<12 || password.length>128)
        fail(400,'Use a 3–24 character username and a password of 12–128 characters.')
      const account=db.prepare('SELECT * FROM users WHERE name=?').get(name)
      const salt=account?.salt || randomBytes(16).toString('hex')
      const digest=await derive(password,salt,64)
      if (path==='/api/register') {
        const result=db.prepare('INSERT OR IGNORE INTO users VALUES (?,?,?)').run(name,salt,digest)
        if (!result.changes) fail(409,'That username is already registered.')
      } else if (!account || !timingSafeEqual(digest,account.digest)) fail(401,'Incorrect username or password.')
      if(token) db.prepare('DELETE FROM sessions WHERE token=?').run(token)
      const next=randomBytes(32).toString('hex')
      db.prepare('INSERT INTO sessions VALUES (?,?,?)').run(next,name,now+7*day)
      cookie(next,7*86400)
      return send({user:name})
    }
    if (path==='/api/gamebanana/profile' && post) {
      if (!user) fail(401,'Sign in to import from GameBanana.')
      const body=await json()
      return send(await gameBanana.profile(profileId(body?.url)))
    }
    if (path==='/api/gamebanana/import' && post) {
      if (!user) fail(401,'Sign in to import from GameBanana.')
      if (transfers>=1) fail(429,'The import server is busy. Try again shortly.')
      transfers++
      const controller=new AbortController()
      res.once('close',()=>controller.abort())
      try {
        const body=await json()
        if (typeof body?.fileId!=='string') fail(400,'Choose a ZIP from the file list.')
        const entry=await gameBanana.importPack(profileId(body.url),body.fileId,controller.signal)
        controller.signal.throwIfAborted()
        res.setHeader('Content-Type','application/octet-stream')
        res.setHeader('Content-Length',entry.chunks.reduce((total,chunk)=>total+chunk.byteLength,0))
        await pipeline(Readable.from(entry.chunks),res,{signal:AbortSignal.any([controller.signal,AbortSignal.timeout(60000)])})
        return
      } finally {
        transfers--
      }
    }
    if (!user) fail(401,'Sign in to use multiplayer.')

    const body = post && !path.endsWith('/take') ? await json() : null
    const code = String(body?.code || url.searchParams.get('code') || '').toUpperCase()
    let room = rooms.get(code)
    if (room?.expires<=Date.now()) { rooms.delete(code); room=null }
    const state = room => ({
      code:room.code, host:room.host, pack:room.pack, speakers:room.speakers, started:room.started,
      players:[...room.players].map(([name,player])=>({name,...player})),
      takes:Object.fromEntries([...room.takes].map(([cue,take])=>[cue,take.id]))
    })
    if (path==='/api/create' && post) {
      const {pack,speakers}=body||{}
      if (!/^[a-f0-9]{64}$/.test(pack) || !Array.isArray(speakers) || !speakers.length ||
          speakers.length>300 || speakers.some(s=>typeof s!=='string'||!s||s.length>100)) fail(400,'Choose a supported voice pack.')
      if (rooms.size>=64 || [...rooms.values()].filter(entry=>entry.host===user).length>=3)
        fail(409,'Room limit reached. Close an existing room first.')
      let invite
      do { invite=randomBytes(4).toString('hex').toUpperCase() } while (rooms.has(invite))
      room={code:invite,host:user,pack,speakers,started:false,players:new Map(),takes:new Map(),expires:Date.now()+day}
      room.players.set(user,{roles:[],ready:false})
      rooms.set(invite,room)
      return send(state(room))
    }
    if (!room) fail(404,'Room expired or the code is incorrect.')
    if (path==='/api/join' && post) {
      if (body.pack!==room.pack) fail(409,'Load the same voice pack as the host.')
      if (!room.players.has(user)) {
        if (room.started || room.players.size>=12) fail(409,'This room is already running or full.')
        room.players.set(user,{roles:[],ready:false})
      }
      return send(state(room))
    }
    const player=room.players.get(user)
    if (!player) fail(403,'Join this room first.')
    if (path==='/api/room' && req.method==='GET') return send(state(room))
    if (path==='/api/leave' && post) {
      if (user===room.host) rooms.delete(room.code)
      else {
        room.players.delete(user)
        if (room.started) room.players.get(room.host).roles.push(...player.roles)
      }
      return send({})
    }
    if (path==='/api/roles' && post) {
      const roles=body.roles
      const taken=[...room.players].filter(([name])=>name!==user).flatMap(([,p])=>p.roles)
      if (room.started || !Array.isArray(roles) || roles.length>room.speakers.length ||
          roles.some(role=>!room.speakers.includes(role)||taken.includes(role))) fail(409,'One or more roles are unavailable.')
      player.roles=[...new Set(roles)]
      player.ready=Boolean(body.ready && roles.length)
      return send(state(room))
    }
    if (path==='/api/start' && post) {
      const players=[...room.players.values()]
      if (user!==room.host || room.started || !players.every(p=>p.ready) ||
          !room.speakers.every(role=>players.some(p=>p.roles.includes(role)))) fail(409,'Assign all roles and wait for the cast to be ready.')
      room.started=true
      return send(state(room))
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
        if (rooms.get(code)!==room || room.players.get(user)!==player) fail(409,'Your room membership changed.')
        const occupied=[...rooms.values()].reduce((total,entry)=>total+[...entry.takes.values()].reduce((sum,take)=>sum+take.bytes.length,0),0)
        if (occupied+bytes.length-(room.takes.get(cue)?.bytes.length||0)>128*1024*1024) fail(507,'Room recording storage is full.')
        room.takes.set(cue,{id:randomUUID(),mime,bytes})
        return send(state(room))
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
      res.setHeader('Cache-Control','no-store')
      res.setHeader('Content-Type','application/json')
      if (!error.status) console.error(error)
      res.end(JSON.stringify({error:error.status?error.message:'The server could not complete the request.'}))
    })
  })
  server.once('close',()=>{clearInterval(cleanup);db.close()})
  return server
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const directory=process.env.VOICEMATH_DATA||'.voicemath'
  mkdirSync(directory,{recursive:true})
  const onRender=process.env.RENDER_SERVICE_TYPE==='web'
  const host=process.env.VOICEMATH_HOST||(onRender?'0.0.0.0':'127.0.0.1')
  const port=Number(process.env.PORT||8040)
  studioServer(directory+'/accounts.sqlite',{
    secure:process.env.VOICEMATH_HTTPS==null ? onRender : process.env.VOICEMATH_HTTPS==='1',
    gameBananaOptions:{approved:process.env.VOICEMATH_GAMEBANANA_FILES||''}
  })
    .listen(port,host,()=>console.log('VoiceMath listening on '+host+':'+port))
}
