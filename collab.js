export function collaboration({ project, enter, leave, sync, error, busy, importPack, openMaker }) {
  const dialog = document.querySelector('#online')
  const accountButton = document.querySelector('#account')
  const roomsButton = document.querySelector('#rooms')
  const accountPage = document.querySelector('#account-page')
  const roomsView = document.querySelector('#rooms-view')
  const message = document.querySelector('#online-message')
  const lobby = document.querySelector('#lobby')
  let user, room, pending = false, applied = new Map(), timer
  let credentialsOpen=false, returnToRooms=false
  const accountForm = document.querySelector('#account-form')
  const joinForm = document.querySelector('#join-form')

  async function request(path, data) {
    const binary = data instanceof Blob
    const response = await fetch('/api/'+path, data===undefined ? {} : {
      method:'POST',
      headers:{'Content-Type':binary ? data.type : 'application/json'},
      body:binary ? data : JSON.stringify(data)
    })
    const type=response.headers.get('Content-Type')||''
    if (!type.includes('application/json')) {
      if (response.ok && type.startsWith('audio/')) return response.blob()
      throw new Error('Start the VoiceMath server to use accounts and rooms.')
    }
    const result=await response.json()
    if (!response.ok) throw Object.assign(new Error(result.error),{status:response.status})
    return result
  }

  async function fingerprint(pack) {
    async function hash(bytes) {
      const result=await crypto.subtle.digest('SHA-256',bytes)
      return Array.from(new Uint8Array(result), number=>number.toString(16).padStart(2,'0')).join('')
    }
    async function media(blob) { return blob ? hash(await blob.arrayBuffer()) : null }
    const manifest=[]
    for(const cue of pack.lines) {
      manifest.push([cue.speaker||'Voice',cue.text,cue.start,cue.duration,await media(cue.original),await media(cue.image)])
    }
    return hash(new TextEncoder().encode(JSON.stringify([manifest,await media(pack.video),await media(pack.backing)])))
  }

  function status(text) {
    message.textContent=text
    document.querySelector('#account-message').textContent=text
  }
  function route(path) {
    history.pushState(null,'',path)
    renderPage()
  }
  function renderPage() {
    accountPage.hidden=location.pathname!=='/user/'
    document.body.classList.toggle('show-account',!accountPage.hidden)
    draw()
  }
  function show(view) {
    status('')
    if(view==='account'){
      if(dialog.open)dialog.close()
      route('/user/')
      return
    }
    roomsView.hidden=false
    dialog.querySelector('h2').textContent='Multiplayer Mode'
    if(!dialog.open) dialog.showModal()
    draw()
  }
  function button(label, fn) {
    const control=document.createElement('button')
    control.className='box'
    control.type='button'
    control.textContent=label
    control.onclick=()=>run(fn)
    return control
  }
  function draw() {
    accountButton.textContent=user||'Login'
    roomsButton.textContent=room?'Room '+room.code:'Multiplayer'
    accountForm.hidden=!!user||!credentialsOpen
    document.querySelector('#credentials').hidden=!!user||credentialsOpen
    document.querySelector('#signin-heading').hidden=!!user
    document.querySelector('#profile').hidden=!user
    document.querySelector('#profile-name').textContent=user||''
    joinForm.hidden=!!room||!user
    document.querySelector('#room-auth').hidden=!!user
    document.querySelector('#room-pack-name').textContent=project()?.name||'No pack selected'
    lobby.hidden=!room
    if (!room) return
    lobby.replaceChildren()
    const code=document.createElement('p')
    code.textContent='Room '+room.code
    lobby.append(code,button('Copy invite',async()=>{
      const invite=new URL(location.href)
      invite.searchParams.set('room',room.code)
      await navigator.clipboard.writeText(invite.href)
      status('Invite copied.')
    }))
    const cast=document.createElement('ul')
    for (const player of room.players) {
      const item=document.createElement('li')
      item.textContent=player.name+(player.name===room.host?' (host)':'')+
        (player.roles.length?' · '+player.roles.join(', '):'')+(player.ready?' · Ready':'')
      cast.append(item)
    }
    lobby.append(cast)
    const me=room.players.find(p=>p.name===user)
    if (!room.started) {
      const roles=document.createElement('fieldset')
      const legend=document.createElement('legend')
      legend.textContent='Choose your roles'
      roles.append(legend)
      for (const role of new Set(room.speakers)) {
        const label=document.createElement('label')
        const check=document.createElement('input')
        check.type='checkbox'
        check.checked=me.roles.includes(role)
        check.disabled=room.players.some(p=>p.name!==user && p.roles.includes(role))
        check.onchange=()=>run(async()=>{
          const chosen=check.checked?[...me.roles,role]:me.roles.filter(value=>value!==role)
          room=await request('roles',{code:room.code,roles:chosen,ready:false})
        })
        label.append(check,' '+role)
        roles.append(label)
      }
      lobby.append(roles,button(me.ready?'Cancel ready':'Ready',async()=>{
        if (!me.roles.length) throw new Error('Choose at least one role.')
        room=await request('roles',{code:room.code,roles:me.roles,ready:!me.ready})
      }))
      if (user===room.host) lobby.append(button('Start recording',async()=>{
        room=await request('start',{code:room.code})
      }))
    } else {
      const progress=document.createElement('p')
      const recorded=Object.keys(room.takes).length
      progress.textContent=recorded===room.speakers.length?'All takes shared. Preview or export the dub in the studio.':
        recorded+' / '+room.speakers.length+' takes shared. Record the lines assigned to you.'
      lobby.append(progress,button('Back to studio',()=>dialog.close()))
    }
    lobby.append(button(user===room.host?'Close room':'Leave room',exit))
  }

  async function run(fn) {
    if(pending || busy()) return
    pending=true
    try { status(''); await fn() }
    catch (e) { status(e.message) }
    finally { pending=false; draw(); sync() }
  }
  async function exit() {
    if(room) await request('leave',{code:room.code})
    reset()
  }
  function reset() {
    clearInterval(timer)
    const hadRoom=!!room
    room=null
    if(hadRoom) leave()
    applied=new Map()
  }
  async function refresh() {
    if(pending || busy() || !room) return
    pending=true
    try {
      const next=await request('room?'+new URLSearchParams({code:room.code}))
      room=next
      const current=project()
      for(const [index,id] of Object.entries(next.takes)) {
        if (applied.get(index)===id) continue
        const audio=await request('take?'+new URLSearchParams({code:next.code,cue:index,id}))
        if (busy()) break
        current.lines[index].take=audio
        applied.set(index,id)
      }
      // Rebuild the lobby only when state changes, so polling preserves focus.
      const state=JSON.stringify(room)
      if (state!==refresh.state) { refresh.state=state; draw() }
    } catch (e) {
      if(e.status===401 || e.status===403 || e.status===404 && /Room expired/.test(e.message)) {
        reset()
        if(e.status===401)user=null
        draw()
        sync()
      }
      error(e)
    } finally {
      pending=false
      sync()
    }
  }

  if(location.protocol==='file:') {
    return { canRecord:()=>true, active:()=>false, owns:()=>true }
  }
  document.querySelector('#online-close').onclick=()=>dialog.close()
  accountButton.onclick=()=>show('account')
  roomsButton.onclick=()=>show('rooms')
  const find=id=>document.getElementById(id)
  for(const id of ['coop-open','room-library'])find(id).onclick=()=>show('rooms')
  find('rooms-signin').onclick=()=>{returnToRooms=true;show('account')}
  find('credentials').onclick=()=>{credentialsOpen=true;draw();accountForm.elements.name.focus()}
  find('account-back').onclick=find('account-footer-back').onclick=()=>route('/')
  find('account-maker').onclick=()=>{route('/');openMaker()}
  window.addEventListener('popstate',renderPage)
  find('room-import').onclick=importPack
  function showRoomMode(join){
    find('join-tab').setAttribute('aria-pressed',join)
    find('create-tab').setAttribute('aria-pressed',!join)
    find('room-code').hidden=!join
    const submit=joinForm.querySelector('.room-submit')
    submit.value=join?'join':'create'
    submit.textContent=join?'Join room':'Create room'
  }
  find('join-tab').onclick=()=>showRoomMode(true)
  find('create-tab').onclick=()=>showRoomMode(false)
  document.querySelector('#logout').onclick=()=>run(async()=>{
    await exit()
    await request('logout',{})
    user=null
  })
  accountForm.onsubmit=event=>{
    event.preventDefault()
    const values=Object.fromEntries(new FormData(accountForm))
    run(async()=>{
      user=(await request(event.submitter?.value||'login',values)).user
      accountForm.reset()
      if(returnToRooms){
        returnToRooms=false
        route(invitation?'/?room='+encodeURIComponent(invitation):'/')
        show('rooms')
      }
    })
  }
  const invitation=new URL(location.href).searchParams.get('room')
  if(invitation){joinForm.elements.code.value=invitation;showRoomMode(true)}
  joinForm.onsubmit=event=>{
    event.preventDefault()
    const create=event.submitter?.value==='create'
    run(async()=>{
      const current=project()
      if (room) return
      if (!current) throw new Error('Import the voice pack before creating or joining a room.')
      const pack=await fingerprint(current)
      if (busy()||project()!==current) throw new Error('The selected pack changed. Please try again.')
      room=await request(create?'create':'join',create?{pack,speakers:current.lines.map(l=>l.speaker||'Voice')}:
        {pack,code:joinForm.elements.code.value.trim()})
      enter(current)
      timer=setInterval(refresh,1000)
    })
  }
  request('account').then(result=>{
    user=result.user
    accountButton.hidden=roomsButton.hidden=false
    find('coop').hidden=find('room-library').hidden=false
    renderPage()
    if(invitation) show('rooms')
  }).catch(error)

  const owns = index => !room || Boolean(room.players.find(p=>p.name===user)?.roles.includes(room.speakers[index]))
  return {
    packChanged:draw,
    canRecord:index=>!pending && (!room || room.started && owns(index)),
    active:()=>Boolean(room),
    owns,
    async share(index, blob) {
      const next=await request('take?'+new URLSearchParams({code:room.code,cue:index}),blob)
      room=next
      applied.set(String(index),next.takes[index])
      draw()
    }
  }
}
