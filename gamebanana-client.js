import { unpackFiles } from './packs.js'

async function request(path, data, signal) {
  const response = await fetch('/api/gamebanana/'+path,{
    method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(data), signal
  })
  if (!response.ok) {
    const details=await response.json().catch(()=>null)
    throw new Error(details?.error||'The import server is unavailable.')
  }
  return response
}

async function importMedia(response) {
  const payload=await response.arrayBuffer()
  if (payload.byteLength<4) throw new Error('The pack transfer was incomplete.')
  const length=new DataView(payload).getUint32(0)
  let offset=4+length
  if (length>2*1024*1024 || offset>payload.byteLength) throw new Error('Invalid pack transfer.')
  const manifest=JSON.parse(new TextDecoder().decode(new Uint8Array(payload,4,length)))
  const files=Object.create(null)
  for (const [name,size] of manifest.files) {
    if (!Number.isSafeInteger(size) || size<0 || offset+size>payload.byteLength)
      throw new Error('The pack transfer was incomplete.')
    files[name]=new Uint8Array(payload,offset,size)
    offset+=size
  }
  if (offset!==payload.byteLength) throw new Error('Unexpected data in pack transfer.')
  return unpackFiles(files,manifest.name)
}

export function gameBananaForm(onImport, dialog) {
  const form=document.createElement('form')
  form.className='gamebanana-import'
  form.innerHTML='<label>GameBanana mod URL<input name="url" type="url" placeholder="https://gamebanana.com/mods/…" required></label>'
    +'<button class="box">Find ZIP files</button><label hidden>ZIP file<select name="file"></select></label>'
    +'<p role="status"></p>'
  const link=form.elements.url
  const select=form.elements.file
  const choose=select.parentElement
  const submit=form.querySelector('button')
  const status=form.querySelector('p')
  const controller=new AbortController()
  dialog.addEventListener('close',()=>controller.abort(),{once:true})
  let found=false

  link.oninput=()=>{
    found=false
    choose.hidden=true
    submit.textContent='Find ZIP files'
    status.textContent=''
  }
  form.onsubmit=async event=>{
    event.preventDefault()
    if (submit.disabled) return
    submit.disabled=link.readOnly=true
    try {
      const url=link.value.trim()
      if (!found) {
        status.textContent='Checking GameBanana…'
        const listing=await (await request('profile',{url},controller.signal)).json()
        select.replaceChildren()
        for (const file of listing.files) {
          const unavailable=file.tooLarge?' — exceeds 64 MiB':!file.approved?' — needs approval ('+listing.modId+':'+file.id+')':''
          const option=new Option(file.name+unavailable,file.id)
          option.disabled=Boolean(unavailable)
          select.add(option)
        }
        choose.hidden=!listing.files.length
        const eligible=listing.files.find(file=>file.approved&&!file.tooLarge)
        if (eligible) {
          select.value=eligible.id
          found=true
          submit.textContent='Open in studio'
          status.textContent=listing.name
        } else status.textContent=listing.files.length
          ? 'No ZIP is enabled for server import. The server owner can approve individual files.'
          : 'No ZIP files are listed on this mod.'
      } else {
        status.textContent='Preparing the pack on the server…'
        const response=await request('import',{url,fileId:select.value},controller.signal)
        const project=await importMedia(response)
        if (!controller.signal.aborted) onImport(project)
      }
    } catch (error) {
      if (!controller.signal.aborted) status.textContent=error.message
    } finally {
      submit.disabled=link.readOnly=false
    }
  }
  return form
}
