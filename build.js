import {readFileSync,writeFileSync} from 'node:fs'
const read=file=>readFileSync(file,'utf8')
const data=(mime,file)=>'data:'+mime+';base64,'+readFileSync(file).toString('base64')
const modules=['collab.js','video.js','audio.js','maker.js','packs.js','gamebanana-client.js','vendor/fflate/esm/browser.js']
const imports={}
const rewrite=code=>code.replaceAll("from './","from 'local/")
for(const path of modules) imports['local/'+path]='data:text/javascript;base64,'+Buffer.from(rewrite(read(path))).toString('base64')
const lines=Array.from({length:6},(_,i)=>data('audio/wav','line'+(i+1)+'.wav'))
const app=rewrite(read('app.js')).replaceAll("'signal.svg'",JSON.stringify(data('image/svg+xml','signal.svg')))
 .replace("'line'+(i+1)+'.wav'",JSON.stringify(lines)+'[i]')
const html=read('index.html').replace('<base href="/">','').replace(/<link rel="stylesheet" href="(.*?)">/g,(_,path)=>'<style>'+read(path)+'</style>')
 .replace('<script type="module" src="app.js"></script>',()=>'<script type="importmap">'+JSON.stringify({imports})+'</script><script type="module">'+app+'</script>')
writeFileSync('VoiceMath.html',html+'\n<!-- '+read('vendor/fflate/LICENSE')+' -->')
