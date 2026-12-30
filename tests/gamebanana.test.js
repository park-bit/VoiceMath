import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { studioServer } from '../server.js'
import { pack, unpackFiles } from '../packs.js'
import { profileId } from '../gamebanana.js'

test('GameBanana lookup accepts mod pages from the expected domain',()=>{
  assert.equal(profileId('https://www.gamebanana.com/mods/12?source=share'),'12')
  assert.throws(()=>profileId('https://other.example/mods/12'),{status:400})
  assert.throws(()=>profileId('https://gamebanana.com/dl/12'),{status:400})
})

test('GameBanana category browser lists Dub Mode mods, downloads on the server, and reuses the disk cache',async()=>{
  const cacheDir=await mkdtemp(join(tmpdir(),'vm-gb-test-'))
  const original=new Blob([await readFile(new URL('../line1.wav',import.meta.url))],{type:'audio/wav'})
  const archive=await pack({name:'Test scene',lines:[{start:0,duration:3,text:'Hello',original}]})
  let downloadRequests=0
  const fetcher=async url=>{
    const parsed=new URL(url)
    switch(parsed.pathname){
      case '/apiv11/Game/20674/Subfeed':
        assert.equal(parsed.searchParams.get('_aCategoryRowIds[]'),'44064')
        assert.equal(parsed.searchParams.get('_sName'),'test')
        return Response.json({
          _aMetadata:{_nRecordCount:1,_nPerpage:15,_bIsComplete:true},
          _aRecords:[{
            _idRow:12,_sName:'Test mod',
            _aSubmitter:{_sName:'Creator'},
            _aSubCategory:{_sName:'Songs'},
            _aPreviewMedia:{_aImages:[{_sBaseUrl:'https://images.gamebanana.com/img/ss/mods',_sFile220:'220.jpg'}]}
          }]
        })
      case '/apiv11/Mod/12/ProfilePage':
        return Response.json({
          _sName:'Test mod',
          _aGame:{_idRow:20674},
          _aCategory:{_idRow:48401},
          _aSuperCategory:{_idRow:44064},
          _aFiles:[
            {_idRow:34,_sFile:'test.zip',_nFilesize:archive.size},
            {_idRow:36,_sFile:'other.7z',_nFilesize:archive.size}
          ]
        })
      case '/apiv11/Mod/99/ProfilePage':
        return Response.json({
          _sName:'Wrong category',
          _aGame:{_idRow:20674},
          _aCategory:{_idRow:12345},
          _aFiles:[{_idRow:50,_sFile:'wrong.zip',_nFilesize:archive.size}]
        })
      case '/dl/34': return Response.redirect('https://files.gamebanana.com/mods/test.zip')
      case '/mods/test.zip':
        downloadRequests++
        return new Response(archive)
      default: assert.fail('Unexpected request '+url)
    }
  }
  const server=studioServer({gameBananaOptions:{fetcher,cacheDir}})
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve))
  try {
    const base='http://127.0.0.1:'+server.address().port+'/api/'
    const post=(path,body)=>fetch(base+path,{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)
    })

    const listing=await (await fetch(base+'gamebanana/mods?page=1&sort=new&q=test')).json()
    assert.equal(listing.categoryUrl,'https://gamebanana.com/mods/cats/44064')
    assert.equal(listing.mods.length,1)
    assert.equal(listing.mods[0].id,'12')
    assert.equal(listing.mods[0].cached,false)

    assert.equal((await post('gamebanana/load',{modId:'99'})).status,403)

    for(let count=0;count<2;count++){
      const response=await post('gamebanana/load',{modId:'12'})
      assert.equal(response.status,200)
      const manifest=await response.json()
      const files=Object.create(null)
      for(const file of manifest.files){
        const part=await fetch(base+'gamebanana/file/'+manifest.key+'/'+file.index)
        assert.equal(part.status,200)
        files[file.name]=new Uint8Array(await part.arrayBuffer())
      }
      const scene=await unpackFiles(files,manifest.name)
      assert.equal(scene.lines[0].text,'Hello')
      assert.equal(scene.lines[0].original.size,original.size)
    }
    assert.equal(downloadRequests,1)

    const cachedListing=await (await fetch(base+'gamebanana/mods?page=1&sort=new&q=test')).json()
    assert.equal(cachedListing.mods[0].cached,true)
    assert.equal((await fetch(base+'gamebanana/file/bad-key/0')).status,400)

    const loaded=await (await post('gamebanana/load',{modId:'12'})).json()
    const target=base+'gamebanana/file/'+loaded.key+'/'+loaded.files[0].index
    const head=await fetch(target,{method:'HEAD'})
    assert.equal(head.status,200)
    assert.equal(head.headers.get('accept-ranges'),'bytes')
    const partial=await fetch(target,{headers:{Range:'bytes=0-15'}})
    assert.equal(partial.status,206)
    assert.equal((await partial.arrayBuffer()).byteLength,16)
    assert.equal((await fetch(target,{headers:{Range:'bytes=999999999-'}})).status,416)

    const prog=await (await fetch(base+'gamebanana/progress/'+loaded.key)).json()
    assert.equal(prog.stage,'ready')
    assert.equal(prog.manifest.key,loaded.key)
    assert.equal((await fetch(base+'gamebanana/progress/bad-key')).status,400)
  } finally {
    await new Promise(resolve=>server.close(resolve))
    await rm(cacheDir,{recursive:true,force:true})
  }
})

test('async load returns 202 and reports progress until ready',async()=>{
  const cacheDir=await mkdtemp(join(tmpdir(),'vm-gb-async-'))
  const original=new Blob([await readFile(new URL('../line1.wav',import.meta.url))],{type:'audio/wav'})
  const archive=await pack({name:'Async scene',lines:[{start:0,duration:3,text:'Hello',original}]})
  const fetcher=async url=>{
    const parsed=new URL(url)
    if(parsed.pathname==='/apiv11/Mod/12/ProfilePage'){
      return Response.json({
        _sName:'Async mod',_aGame:{_idRow:20674},_aCategory:{_idRow:44064},
        _aFiles:[{_idRow:34,_sFile:'async.zip',_nFilesize:archive.size}]
      })
    }
    if(parsed.pathname==='/dl/34') return new Response(archive,{headers:{'Content-Length':String(archive.size)}})
    assert.fail('Unexpected '+url)
  }
  const server=studioServer({gameBananaOptions:{fetcher,cacheDir}})
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve))
  try {
    const base='http://127.0.0.1:'+server.address().port+'/api/'
    const start=await fetch(base+'gamebanana/load',{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({modId:'12',async:true})
    })
    assert.equal(start.status,202)
    const { key }=await start.json()
    let progress
    for(let i=0;i<50;i++){
      progress=await (await fetch(base+'gamebanana/progress/'+key)).json()
      if(progress.stage==='ready') break
      await new Promise(r=>setTimeout(r,20))
    }
    assert.equal(progress.stage,'ready')
    assert.ok(progress.downloadedBytes>0)
    assert.equal(progress.extractedFiles,progress.totalFiles)
    assert.equal(progress.manifest.name,'Async mod')
  } finally {
    await new Promise(resolve=>server.close(resolve))
    await rm(cacheDir,{recursive:true,force:true})
  }
})

test('parallel Range downloader reassembles files over 8 MiB accurately',async()=>{
  const { zipSync, strToU8 } = await import('../vendor/fflate/esm/browser.js')
  const cacheDir=await mkdtemp(join(tmpdir(),'vm-gb-parallel-'))
  const big=new Uint8Array(9*1024*1024)
  for(let i=0;i<big.length;i+=4096) big[i]=i&255
  const archive=zipSync({'big.wav':big,'big.txt':strToU8('Voice: Big clip')},{level:0})
  let rangeCalls=0
  const fetcher=async(url,options={})=>{
    const parsed=new URL(url)
    if(parsed.pathname==='/apiv11/Mod/12/ProfilePage'){
      return Response.json({
        _sName:'Parallel mod',_aGame:{_idRow:20674},_aCategory:{_idRow:44064},
        _aFiles:[{_idRow:34,_sFile:'big.zip',_nFilesize:archive.byteLength}]
      })
    }
    if(parsed.pathname==='/dl/34'){
      const range=options.headers?.Range
      if(range){
        rangeCalls++
        const [,s,e]=/bytes=(\d+)-(\d+)/.exec(range)
        const start=Number(s),end=Number(e)
        return new Response(archive.subarray(start,end+1),{
          status:206,
          headers:{'Content-Range':`bytes ${start}-${end}/${archive.byteLength}`,'Content-Length':String(end-start+1)}
        })
      }
      return new Response(archive,{
        headers:{'Content-Length':String(archive.byteLength),'Accept-Ranges':'bytes'}
      })
    }
    assert.fail('Unexpected '+url)
  }
  const server=studioServer({gameBananaOptions:{fetcher,cacheDir}})
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve))
  try {
    const base='http://127.0.0.1:'+server.address().port+'/api/'
    const manifest=await (await fetch(base+'gamebanana/load',{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({modId:'12'})
    })).json()
    assert.ok(rangeCalls>=3)
    const wav=manifest.files.find(f=>f.name==='big.wav')
    const data=new Uint8Array(await (await fetch(base+'gamebanana/file/'+manifest.key+'/'+wav.index)).arrayBuffer())
    assert.equal(data.byteLength,big.byteLength)
    for(let i=0;i<big.length;i+=4096) assert.equal(data[i],big[i])
  } finally {
    await new Promise(resolve=>server.close(resolve))
    await rm(cacheDir,{recursive:true,force:true})
  }
})

test('R2 cache uploads packs atomically, indexes manifests, and serves cached packs without hitting GameBanana',async()=>{
  const { createR2Cache } = await import('../r2.js')
  const { writeFile } = await import('node:fs/promises')
  const dir=await mkdtemp(join(tmpdir(),'vm-r2-test-'))
  const objects=new Map()
  const authHeaders=[]
  const r2Fetcher=async(url,options={})=>{
    const parsed=new URL(url)
    const auth=options.headers?.Authorization||''
    authHeaders.push(auth)
    assert.ok(auth.startsWith('AWS4-HMAC-SHA256 Credential=test-key/'))
    if(parsed.searchParams.get('list-type')==='2'){
      const keys=[...objects.keys()].map(k=>`<Contents><Key>${k}</Key></Contents>`).join('')
      return new Response(`<ListBucketResult><IsTruncated>false</IsTruncated>${keys}</ListBucketResult>`,{
        headers:{'Content-Type':'application/xml'}
      })
    }
    const key=parsed.pathname.replace(/^\/voicemath-test\//,'')
    if(options.method==='PUT'){
      const chunks=[]
      if(options.body?.getReader){
        const reader=options.body.getReader()
        while(true){const {done,value}=await reader.read();if(done)break;chunks.push(value)}
      } else if(options.body){
        chunks.push(new Uint8Array(options.body))
      }
      const total=chunks.reduce((s,c)=>s+c.byteLength,0)
      const buf=Buffer.concat(chunks.map(c=>Buffer.from(c)),total)
      objects.set(key,{buf,type:options.headers?.['Content-Type']||'application/octet-stream'})
      return new Response('',{status:200})
    }
    const obj=objects.get(key)
    if(!obj) return new Response('Not found',{status:404})
    const range=options.headers?.Range
    if(range){
      const [,s,e]=/bytes=(\d+)-(\d+)/.exec(range)
      const start=Number(s),end=Math.min(Number(e),obj.buf.length-1)
      return new Response(obj.buf.subarray(start,end+1),{
        status:206,
        headers:{
          'Content-Type':obj.type,
          'Content-Length':String(end-start+1),
          'Content-Range':`bytes ${start}-${end}/${obj.buf.length}`
        }
      })
    }
    return new Response(obj.buf,{
      headers:{'Content-Type':obj.type,'Content-Length':String(obj.buf.length)}
    })
  }
  try {
    const r2=createR2Cache({
      accountId:'acct123',bucket:'voicemath-test',
      accessKeyId:'test-key',secretAccessKey:'test-secret',
      publicUrl:'https://cdn.example.com',fetcher:r2Fetcher
    })
    assert.equal(r2.enabled,true)
    const samplePath=join(dir,'0')
    await writeFile(samplePath,'hello r2 audio')
    await r2.uploadPack({
      key:'12-34',modId:'12',fileId:'34',name:'Cached Mod',size:14,
      files:[{name:'01.wav',size:14,type:'audio/wav',path:samplePath}]
    })
    assert.ok(objects.has('packs/12-34/0'))
    assert.ok(objects.has('packs/12-34/manifest.json'))

    const freshR2=createR2Cache({
      accountId:'acct123',bucket:'voicemath-test',
      accessKeyId:'test-key',secretAccessKey:'test-secret',
      publicUrl:'https://cdn.example.com',fetcher:r2Fetcher
    })
    await freshR2.refreshIndex()
    assert.equal(freshR2.hasPack('12-34'),true)
    assert.equal(freshR2.hasMod('12'),true)

    const manifest=await freshR2.getManifest('12-34')
    assert.equal(manifest.files[0].url,'https://cdn.example.com/packs/12-34/0')

    const partial=await freshR2.openObject('12-34','0','bytes=0-4')
    assert.equal(partial.size,5)
    assert.equal(partial.totalSize,14)
    const chunks=[]
    for await (const chunk of partial.stream) chunks.push(chunk)
    assert.equal(Buffer.concat(chunks).toString('utf8'),'hello')

    // Verify a server backed by freshR2 serves loadPack without downloading from GameBanana
    let gameBananaDownloads=0
    const gbFetcher=async url=>{
      if(new URL(url).pathname==='/apiv11/Mod/12/ProfilePage'){
        return Response.json({
          _sName:'Cached Mod',_aGame:{_idRow:20674},_aCategory:{_idRow:44064},
          _aFiles:[{_idRow:34,_sFile:'cached.zip',_nFilesize:100}]
        })
      }
      gameBananaDownloads++
      assert.fail('Should not download from GameBanana when cached in R2: '+url)
    }
    const server=studioServer({gameBananaOptions:{fetcher:gbFetcher,cacheDir:join(dir,'empty'),r2:freshR2}})
    await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve))
    try {
      const base='http://127.0.0.1:'+server.address().port+'/api/'
      const loaded=await (await fetch(base+'gamebanana/load',{
        method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({modId:'12',async:true})
      })).json()
      assert.equal(loaded.cached,true)
      assert.equal(loaded.source,'r2')
      assert.equal(loaded.manifest.files[0].url,'https://cdn.example.com/packs/12-34/0')
      assert.equal(gameBananaDownloads,0)
    } finally {
      await new Promise(resolve=>server.close(resolve))
    }
    assert.ok(authHeaders.length>=4)
  } finally {
    await rm(dir,{recursive:true,force:true})
  }
})

test('object storage cache infers Backblaze B2 region from endpoint and normalizes missing https scheme',async()=>{
  const { createR2Cache } = await import('../r2.js')
  let capturedAuth=''
  const cache=createR2Cache({
    endpoint:'s3.us-east-005.backblazeb2.com',
    bucket:'voicemath-packs',
    accessKeyId:'key-id',
    secretAccessKey:'secret-key',
    fetcher:async(_url,options)=>{
      capturedAuth=options.headers?.Authorization||''
      return new Response('',{status:404})
    }
  })
  assert.equal(await cache.getManifest('12-34'),null)
  assert.match(capturedAuth,/\/us-east-005\/s3\/aws4_request/)
})

test('GameBanana browse uses Mod/Index sort keys and profile strips HTML safely',async()=>{
  const cacheDir=await mkdtemp(join(tmpdir(),'vm-gb-sort-'))
  const seenSorts=[]
  const fetcher=async url=>{
    const parsed=new URL(url)
    if(parsed.pathname==='/apiv11/Mod/Index'){
      seenSorts.push(parsed.searchParams.get('_sSort'))
      assert.equal(parsed.searchParams.get('_aFilters[Generic_Category]'),'44064')
      return Response.json({_aMetadata:{_nRecordCount:1,_nPerpage:15,_bIsComplete:true},_aRecords:[{_idRow:12,_sName:'Sorted Mod'}]})
    }
    if(parsed.pathname==='/apiv11/Mod/12/ProfilePage'){
      return Response.json({
        _sName:'Detail Mod',
        _sText:'Line one<br><b>Bold</b> &amp; clean<script>alert(1)</script>',
        _nViewCount:42,_nLikeCount:7,_nDownloadCount:19,
        _aSubmitter:{_sName:'Author',_sProfileUrl:'https://gamebanana.com/members/55'},
        _aGame:{_idRow:20674},_aCategory:{_idRow:48401,_sName:'Songs'},_aSuperCategory:{_idRow:44064,_sName:'Dub Mode'},
        _aPreviewMedia:{_aImages:[{_sBaseUrl:'https://images.gamebanana.com/img/ss/mods',_sFile530:'shot.jpg'},{_sBaseUrl:'https://images.gamebanana.com/img/ss/mods'}]},
        _aFiles:[{_idRow:34,_sFile:'pack.zip',_nFilesize:1234,_nDownloadCount:5,_sDescription:'Main ZIP'}]
      })
    }
    assert.fail('Unexpected '+url)
  }
  const server=studioServer({gameBananaOptions:{fetcher,cacheDir}})
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve))
  try {
    const base='http://127.0.0.1:'+server.address().port+'/api/'
    await fetch(base+'gamebanana/mods?page=1&sort=downloads')
    await fetch(base+'gamebanana/mods?page=1&sort=likes')
    await fetch(base+'gamebanana/mods?page=1&sort=views')
    await fetch(base+'gamebanana/mods?page=1&sort=oldest')
    assert.deepEqual(seenSorts,['Generic_MostDownloaded','Generic_MostLiked','Generic_MostViewed','Generic_Oldest'])

    const profile=await (await fetch(base+'gamebanana/profile',{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({modId:'12'})
    })).json()
    assert.equal(profile.description,'Line one\nBold & clean')
    assert.deepEqual(profile.images,['https://images.gamebanana.com/img/ss/mods/shot.jpg'])
    assert.equal(profile.views,42)
    assert.equal(profile.likes,7)
    assert.equal(profile.downloads,19)
    assert.equal(profile.authorUrl,'https://gamebanana.com/members/55')
    assert.equal(profile.files[0].downloads,5)
    assert.equal(profile.files[0].description,'Main ZIP')
  } finally {
    await new Promise(resolve=>server.close(resolve))
    await rm(cacheDir,{recursive:true,force:true})
  }
})

test('streaming ZIP extractor supports deflate and store entries and ignores unsafe paths',async()=>{
  const { zipSync, strToU8 } = await import('../vendor/fflate/esm/browser.js')
  const { writeFile } = await import('node:fs/promises')
  const { extractArchive } = await import('../archive.js')
  const dir=await mkdtemp(join(tmpdir(),'vm-zip-stream-'))
  try {
    const zipPath=join(dir,'sample.zip')
    const outDir=join(dir,'out')
    const data=zipSync({
      'clip1.txt':strToU8('Alex: Hello from deflate!'.repeat(20)),
      'clip2.wav':strToU8('RAW_AUDIO'),
      '../escape.txt':strToU8('nope'),
      '__MACOSX/._clip1.txt':strToU8('junk')
    },{level:6})
    await writeFile(zipPath,data)
    const files=await extractArchive(zipPath,outDir,'zip',{expandedLimit:1024*1024})
    assert.deepEqual(files.map(f=>f.name),['clip1.txt','clip2.wav'])
    assert.equal(await readFile(files[0].path,'utf8'),'Alex: Hello from deflate!'.repeat(20))
    assert.equal(await readFile(files[1].path,'utf8'),'RAW_AUDIO')
  } finally {
    await rm(dir,{recursive:true,force:true})
  }
})

test('VOICEMATH_GAMEBANANA_FILES restricts downloads when configured',async()=>{
  const cacheDir=await mkdtemp(join(tmpdir(),'vm-gb-allow-'))
  const fetcher=async()=>Response.json({
    _sName:'Test mod',
    _aGame:{_idRow:20674},
    _aCategory:{_idRow:44064},
    _aFiles:[{_idRow:34,_sFile:'test.zip',_nFilesize:100},{_idRow:35,_sFile:'other.zip',_nFilesize:100}]
  })
  const server=studioServer({gameBananaOptions:{approved:'12:34',fetcher,cacheDir}})
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve))
  try {
    const base='http://127.0.0.1:'+server.address().port+'/api/'
    const post=(path,body)=>fetch(base+path,{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)
    })
    const profile=await (await post('gamebanana/profile',{modId:'12'})).json()
    assert.deepEqual(profile.files.map(file=>[file.id,file.approved]),[['34',true],['35',false]])
    assert.equal((await post('gamebanana/load',{modId:'12',fileId:'35'})).status,403)
  } finally {
    await new Promise(resolve=>server.close(resolve))
    await rm(cacheDir,{recursive:true,force:true})
  }
})

function makeWav(seconds, sampleRate=8000) {
  const samples = Math.floor(seconds * sampleRate)
  const dataSize = samples * 2
  const buf = Buffer.alloc(44 + dataSize)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(36 + dataSize, 4)
  buf.write('WAVE', 8, 'ascii')
  buf.write('fmt ', 12, 'ascii')
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36, 'ascii')
  buf.writeUInt32LE(dataSize, 40)
  return buf
}

test('cue index extracts characters, WAV durations, backing size, and streams selected bundle',async()=>{
  const { zipSync, strToU8 } = await import('../vendor/fflate/esm/browser.js')
  const cacheDir=await mkdtemp(join(tmpdir(),'vm-gb-index-'))
  const wavAlex=makeWav(1.5)
  const wavSam=makeWav(2.0)
  const wavBed=makeWav(3.0)
  const archive=zipSync({
    'pack/_backing_track.wav':wavBed,
    'pack/01_Alex.wav':wavAlex,
    'pack/01_Alex.ini':strToU8('[data]\ncaption="[Alex] Hello"\ndub_timestamps=[0.5]\ndub_characters=["Alex"]'),
    'pack/02_Sam.wav':wavSam,
    'pack/02_Sam.ini':strToU8('[data]\ncaption="[Sam] Hi back"\ndub_timestamps=[2.5]\ndub_characters=["Sam"]')
  })
  const fetcher=async url=>{
    const parsed=new URL(url)
    if(parsed.pathname==='/apiv11/Mod/55/ProfilePage'){
      return Response.json({
        _sName:'Indexed Pack',_aGame:{_idRow:20674},_aCategory:{_idRow:44064},
        _aFiles:[{_idRow:77,_sFile:'indexed.zip',_nFilesize:archive.byteLength}]
      })
    }
    if(parsed.pathname==='/dl/77'){
      return new Response(archive,{headers:{'Content-Type':'application/zip','Content-Length':String(archive.byteLength)}})
    }
    assert.fail('Unexpected URL '+url)
  }
  const server=studioServer({gameBananaOptions:{fetcher,cacheDir}})
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve))
  try {
    const base='http://127.0.0.1:'+server.address().port+'/api/'
    const manifest=await (await fetch(base+'gamebanana/load',{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({modId:'55'})
    })).json()
    assert.equal(manifest.index.version,1)
    assert.equal(manifest.index.cues.length,2)
    assert.equal(manifest.index.cues[0].speaker,'Alex')
    assert.equal(manifest.index.cues[0].duration,1.5)
    assert.equal(manifest.index.cues[1].speaker,'Sam')
    assert.equal(manifest.index.cues[1].duration,2)
    assert.equal(manifest.index.backingSize,wavBed.byteLength)

    const idxRes=await (await fetch(base+'gamebanana/index/55-77')).json()
    assert.equal(idxRes.cueCount,2)
    assert.deepEqual(idxRes.characters.map(c=>[c.name,c.lines,c.bytes]),[
      ['Alex',1,wavAlex.byteLength],
      ['Sam',1,wavSam.byteLength]
    ])

    const wanted=[manifest.index.backingIndex,manifest.index.cues[1].audioIndex]
    const bundleRes=await fetch(base+'gamebanana/bundle/55-77',{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({indices:wanted})
    })
    assert.equal(bundleRes.status,200)
    const raw=Buffer.from(await bundleRes.arrayBuffer())
    const received=new Map()
    let offset=0
    while(offset+8<=raw.byteLength){
      const fileIndex=raw.readUInt32BE(offset)
      const len=raw.readUInt32BE(offset+4)
      offset+=8
      received.set(fileIndex,raw.subarray(offset,offset+len))
      offset+=len
    }
    assert.equal(offset,raw.byteLength)
    assert.equal(received.size,2)
    assert.ok(received.get(manifest.index.backingIndex).equals(wavBed))
    assert.ok(received.get(manifest.index.cues[1].audioIndex).equals(wavSam))
  } finally {
    await new Promise(resolve=>server.close(resolve))
    await rm(cacheDir,{recursive:true,force:true})
  }
})

test('presignGet produces AWS4 query URLs and role-first join works for GameBanana rooms',async()=>{
  const { createR2Cache } = await import('../r2.js')
  const r2=createR2Cache({
    endpoint:'https://s3.us-west-004.backblazeb2.com',
    bucket:'vm-test',accessKeyId:'key123',secretAccessKey:'secret456',direct:true
  })
  const signed=new URL(r2.presignGet('55-77',2,600))
  assert.equal(signed.hostname,'s3.us-west-004.backblazeb2.com')
  assert.equal(signed.pathname,'/vm-test/packs/55-77/2')
  assert.equal(signed.searchParams.get('X-Amz-Algorithm'),'AWS4-HMAC-SHA256')
  assert.equal(signed.searchParams.get('X-Amz-Expires'),'600')
  assert.ok(/^[a-f0-9]{64}$/.test(signed.searchParams.get('X-Amz-Signature')))

  const roomCacheDir=await mkdtemp(join(tmpdir(),'vm-room-'))
  const server=studioServer({gameBananaOptions:{cacheDir:roomCacheDir}})
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve))
  try {
    const base='http://127.0.0.1:'+server.address().port+'/api/'
    const post=(path,body,cookie='')=>fetch(base+path,{
      method:'POST',
      headers:{'Content-Type':'application/json',...(cookie?{Cookie:cookie}:{})},
      body:JSON.stringify(body)
    })
    const hash='a'.repeat(64)
    const gbCreate=await post('create',{name:'Host',pack:hash,packKey:'55-77',packName:'Indexed Pack',speakers:['Alex','Sam']})
    const hostCookie=gbCreate.headers.get('set-cookie').split(';')[0]
    const room=await gbCreate.json()
    assert.equal(room.packKey,'55-77')

    const info=await (await fetch(base+'room-info?code='+room.code)).json()
    assert.equal(info.packKey,'55-77')
    assert.equal(info.packName,'Indexed Pack')
    assert.deepEqual(info.speakers,['Alex','Sam'])

    const roleJoin=await post('join',{name:'Guest',code:room.code,roleFirst:true})
    assert.equal(roleJoin.status,200)
    const joined=await roleJoin.json()
    assert.equal(joined.players.length,2)

    const localCreate=await post('create',{name:'Host2',pack:'b'.repeat(64),speakers:['Pip']},hostCookie)
    const localRoom=await localCreate.json()
    assert.equal(localRoom.packKey,null)
    const rejected=await post('join',{name:'Guest2',code:localRoom.code,roleFirst:true})
    assert.equal(rejected.status,409)
  } finally {
    await new Promise(resolve=>server.close(resolve))
    await rm(roomCacheDir,{recursive:true,force:true})
  }
})
