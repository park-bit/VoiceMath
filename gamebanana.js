import { extractFiles } from './packs.js'

const MB = 1024 * 1024
const archiveLimit = 64 * MB
const expandedLimit = 96 * MB
const metaLimit = 2 * MB
const cacheAge = 15 * 60 * 1000
const gameBanana = 'https://gamebanana.com'
const idPattern = /^[1-9]\d{0,9}$/
const fail = (status,message) => { throw Object.assign(new Error(message),{status}) }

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
  return /^files(?:-cdn)?\.gamebanana\.com$/.test(url.hostname) && /^\/.*\.zip$/i.test(url.pathname)
}

async function bytes(response, limit) {
  if (!response.ok || !response.body) fail(response.status === 404 ? 404 : 502,'GameBanana could not return that file or mod.')
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body.cancel()
    fail(413,'This file is too large for online import.')
  }
  const chunks = []
  let length = 0
  for await (const chunk of response.body) {
    length += chunk.byteLength
    if (length > limit) fail(413,'This file is too large for online import.')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks,length)
}

export function gameBananaImporter({ approved = '', fetcher = fetch } = {}) {
  const allowed = new Set(approved.split(',').map(entry=>entry.trim()).filter(entry=>/^[1-9]\d{0,9}:[1-9]\d{0,9}$/.test(entry)))
  let cached
  let active = false
  let metadataActive = 0
  const sweep = () => { if (cached && cached.expires <= Date.now()) cached = undefined }

  async function profile(modId) {
    if (!idPattern.test(modId)) fail(400,'Invalid mod ID.')
    if (metadataActive>=4) fail(429,'GameBanana is busy. Try again in a moment.')
    metadataActive++
    try {
      const response = await fetcher(gameBanana+'/apiv11/Mod/'+modId+'/ProfilePage',{
        redirect:'error', signal:AbortSignal.timeout(10000), headers:{Accept:'application/json'}
      })
      const data = JSON.parse((await bytes(response,metaLimit)).toString('utf8'))
      const list = Array.isArray(data._aFiles) ? data._aFiles : []
      const files = list.flatMap(file=>{
        const id = String(file._idRow)
        const name = String(file._sFile || '')
        if (!idPattern.test(id) || !/\.zip$/i.test(name)) return []
        const size = Number(file._nFilesize)
        return [{id,name,size:Number.isFinite(size)&&size>0?size:null,
          approved:allowed.has(modId+':'+id), tooLarge:size>archiveLimit}]
      })
      return {modId,name:String(data._sName||'GameBanana mod'),files}
    } catch (error) {
      if(error.status) throw error
      fail(502,'Could not read the GameBanana mod. Try again shortly.')
    } finally {
      metadataActive--
    }
  }

  async function importPack(modId,fileId,signal) {
    const key=modId+':'+fileId
    if (!allowed.has(key)) fail(403,'This ZIP is not enabled for server import. Ask the server owner to add its mod and file IDs.')
    sweep()
    if (cached?.key === key) {
      cached.expires=Date.now()+cacheAge
      return cached
    }
    if (active) fail(429,'Another pack is being prepared. Try again in a moment.')
    active=true
    cached=undefined
    try {
      const listing=await profile(modId)
      const file=listing.files.find(entry=>entry.id===fileId)
      if (!file) fail(404,'The selected ZIP is no longer listed on this mod.')
      if (file.tooLarge) fail(413,'Online imports support ZIP files up to 64 MiB.')
      const downloadSignal=AbortSignal.any([signal,AbortSignal.timeout(45000)])
      let url=new URL(gameBanana+'/dl/'+file.id)
      let archive
      for (let hop=0; hop<4; hop++) {
        if (!allowedDownload(url)) fail(502,'GameBanana returned an unsupported download host.')
        const response=await fetcher(url,{redirect:'manual',signal:downloadSignal})
        if ([301,302,303,307,308].includes(response.status)) {
          await response.body?.cancel()
          const target=response.headers.get('location')
          if (!target) break
          url=new URL(target,url)
        } else {
          archive=await bytes(response,archiveLimit)
          break
        }
      }
      if (!archive) fail(502,'GameBanana could not resolve the ZIP download.')
      let files
      try { files=Object.entries(extractFiles(archive,expandedLimit)) }
      catch (error) { fail(422,'Could not unpack this ZIP. '+error.message) }
      if (!files.length) fail(422,'This ZIP does not contain compatible voice pack files.')
      const header=Buffer.from(JSON.stringify({name:file.name,files:files.map(([name,data])=>[name,data.byteLength])}))
      if (header.byteLength>metaLimit) fail(422,'This ZIP has too many file names.')
      const prefix=Buffer.alloc(4)
      prefix.writeUInt32BE(header.byteLength)
      cached={key,expires:Date.now()+cacheAge,chunks:[prefix,header,...files.map(([,data])=>data)]}
      return cached
    } catch (error) {
      if (error.status) throw error
      fail(502,'Could not prepare the GameBanana ZIP. Try again shortly.')
    } finally {
      active=false
    }
  }
  return {profile,importPack,sweep}
}
