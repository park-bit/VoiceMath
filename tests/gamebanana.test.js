import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { studioServer } from '../server.js'
import { pack, unpackFiles } from '../packs.js'
import { profileId } from '../gamebanana.js'

test('GameBanana lookup accepts mod pages from the expected domain',()=>{
  assert.equal(profileId('https://www.gamebanana.com/mods/12?source=share'),'12')
  assert.throws(()=>profileId('https://other.example/mods/12'),{status:400})
  assert.throws(()=>profileId('https://gamebanana.com/dl/12'),{status:400})
})

test('signed-in GameBanana import downloads approved files, unpacks them and reuses the cache',async()=>{
  const original=new Blob([await readFile(new URL('../line1.wav',import.meta.url))],{type:'audio/wav'})
  const archive=await pack({name:'Test scene',lines:[{start:0,duration:3,text:'Hello',original}]})
  let downloadRequests=0
  const fetcher=async url=>{
    const path=new URL(url).pathname
    switch(path){
      case '/apiv11/Mod/12/ProfilePage':
        return Response.json({_sName:'Test mod',_aFiles:[
          {_idRow:34,_sFile:'test.zip',_nFilesize:archive.size},
          {_idRow:35,_sFile:'other.zip',_nFilesize:archive.size},
          {_idRow:36,_sFile:'other.7z',_nFilesize:archive.size}
        ]})
      case '/dl/34': return Response.redirect('https://files.gamebanana.com/mods/test.zip')
      case '/mods/test.zip':
        downloadRequests++
        return new Response(archive)
      default: assert.fail('Unexpected request '+url)
    }
  }
  const server=studioServer(':memory:',{gameBananaOptions:{approved:'12:34',fetcher}})
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve))
  try {
    const base='http://127.0.0.1:'+server.address().port+'/api/'
    let cookie
    const post=(path,body)=>fetch(base+path,{
      method:'POST',headers:{'Content-Type':'application/json',...(cookie?{Cookie:cookie}:{})},body:JSON.stringify(body)
    })
    const url='https://gamebanana.com/mods/12'
    assert.equal((await post('gamebanana/profile',{url})).status,401)
    const registration=await post('register',{name:'test-user',password:'independent-test-password'})
    assert.equal(registration.status,200)
    cookie=registration.headers.get('set-cookie').split(';')[0]
    const profile=await (await post('gamebanana/profile',{url})).json()
    assert.deepEqual(profile.files.map(file=>[file.id,file.approved]),[['34',true],['35',false]])
    assert.equal((await post('gamebanana/import',{url,fileId:'35'})).status,403)
    for(let count=0;count<2;count++){
      const response=await post('gamebanana/import',{url,fileId:'34'})
      assert.equal(response.status,200)
      const payload=Buffer.from(await response.arrayBuffer())
      const length=payload.readUInt32BE()
      const header=JSON.parse(payload.subarray(4,4+length))
      const files=Object.create(null)
      let offset=4+length
      for(const [name,size] of header.files){
        files[name]=payload.subarray(offset,offset+size)
        offset+=size
      }
      assert.equal(offset,payload.length)
      const scene=await unpackFiles(files,header.name)
      assert.equal(scene.lines[0].text,'Hello')
      assert.equal(scene.lines[0].original.size,original.size)
    }
    assert.equal(downloadRequests,1)
  } finally {
    await new Promise(resolve=>server.close(resolve))
  }
})
