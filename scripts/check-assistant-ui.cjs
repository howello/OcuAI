// Hidden Electron renderer. No app preload, real accounts, network, or desktop clipboard.
const fs = require('node:fs')
const { join } = require('node:path')

async function render(dir) {
  const { app, BrowserWindow } = require('electron')
  app.setPath('userData',dir)
  app.disableHardwareAcceleration()
  await app.whenReady()
  const db=new (require('node:sqlite').DatabaseSync)(join(dir,'check.sqlite'))
  db.exec("CREATE TABLE test (id TEXT PRIMARY KEY)")
  db.close()
  const win = new BrowserWindow({show:false,width:1028,height:528,useContentSize:true,frame:false,
    webPreferences:{sandbox:true,contextIsolation:true,backgroundThrottling:false,spellcheck:false}})
  try {
    await win.loadFile(join(dir,'index.html'))
    const run = code=>win.webContents.executeJavaScript(code)
    const wait = async selector=>{
      for (let i=0;i<100;i++) {
        if(await run('!!document.querySelector('+JSON.stringify(selector)+')')) return
        await new Promise(resolve=>setTimeout(resolve,40))
      }
      throw new Error('Missing '+selector)
    }
    await wait('.phrase-hits')
    for (const [width,side] of [[1028,'left'],[710,'right'],[310,'below']]) {
      win.setContentSize(width,528)
      await run('switchSide('+JSON.stringify(side)+')')
      await new Promise(resolve=>setTimeout(resolve,130))
      const result = await run(`(()=>{
        const pane=document.querySelector('.phrase-hits .reply-options')
        const bounds=pane.getBoundingClientRect()
        pane.scrollTop=pane.scrollHeight
        const last=pane.lastElementChild.getBoundingClientRect()
        return [innerWidth,innerHeight,bounds.left,bounds.right,bounds.height,pane.scrollTop,last.bottom<=bounds.bottom+1]
      })()`)
      const [w,h,l,x,size,scrolled,visible] = result
      if (l<0||x>w||size<50||scrolled<=0||!visible) throw new Error('Layout '+side+' '+JSON.stringify(result))
    }
    win.setContentSize(1100,800)
    await run("showPanel('phrases')")
    await wait('.material-line')
    if (await run("document.querySelectorAll('.material-line').length")!==10) throw new Error('pagination')
    await run("document.querySelector('.clinic-entry').click()")
    await wait('dialog[open]')
    win.webContents.sendInputEvent({type:'mouseDown',x:4,y:4,button:'left',clickCount:1})
    win.webContents.sendInputEvent({type:'mouseUp',x:4,y:4,button:'left',clickCount:1})
    win.webContents.sendInputEvent({type:'keyDown',keyCode:'Escape'})
    win.webContents.sendInputEvent({type:'keyUp',keyCode:'Escape'})
    await new Promise(resolve=>setTimeout(resolve,100))
    if(!await run("!!document.querySelector('dialog[open]')"))throw new Error('dismissed dialog')
    await run("document.querySelector('dialog .dialog-bar button').click()")
    for (const mode of ['phrases','knowledge']) {
      if(mode==='knowledge') await run("showPanel('knowledge')")
      await wait('[data-mode="'+mode+'"] .material-line')
      if(await run("!!document.querySelector('.delete-selected')")) throw new Error('unexpected delete action')
      await run("document.querySelector('.material-line input').click()")
      await wait('.delete-selected')
      await run("document.querySelector('.delete-selected').click()")
      await wait('dialog[open] .confirm-delete')
      if(!await run("document.querySelector('dialog p').textContent.includes('1 条')")) throw new Error('selection count')
      await run("document.querySelector('dialog .clinic-actions button').click()")
      await run("document.querySelector('.material-line input:checked').click()")
      await wait('.library-selection:not(:has(button))')
      if(await run("!!document.querySelector('.delete-selected')")) throw new Error('delete visible after deselection')
    }
    await run("showPanel('profile')")
    await wait('.profile-head h2 + .profile-generate[title="更新档案"]')
    const gap=await run("document.querySelector('.profile-generate').getBoundingClientRect().left-document.querySelector('.profile-head h2').getBoundingClientRect().right")
    if(gap<0||gap>10) throw new Error('profile action gap '+gap)
    await run("showPanel('style')")
    await wait('.style-stats')
    if(!await run("document.querySelectorAll('.work-card textarea').length===3 && Array.from(document.querySelectorAll('.work-card textarea')).every(t=>t.value.trim())")) throw new Error('empty preferences')
    await run("document.querySelector('.work-card button').click()")
    await wait('dialog .sample-columns')
    if(await run("document.querySelectorAll('.work-card').length")!==4)throw new Error('profile cards')
    await run("showPanel('settings')")
    await wait('.work-planner')
    if(await run("document.querySelectorAll('.work-card').length")!==4)throw new Error('schedules')
    await run("showPanel('prompts')")
    await wait('#prompt-text')
    const promptValue = () => run("document.querySelector('#prompt-text').value")
    if(await promptValue()!=='原内容') throw new Error('custom prompt loading')
    await run("document.querySelector('.prompt-actions button').click()")
    if(await promptValue()!=='默认值') throw new Error('reset preview')
    await run("document.querySelector('.prompt-actions .btn-primary').click()")
    await wait('.prompt-actions .btn-primary:disabled')
    await run("document.querySelectorAll('.prompt-workspace nav button')[1].click()")
    if(await promptValue()!=='档案测试') throw new Error('prompt navigation')
    await run("document.querySelector('.prompt-workspace nav button').click()")
    if(await promptValue()!=='默认值') throw new Error('prompt save')
    win.setContentSize(430,660)
    await new Promise(resolve=>setTimeout(resolve,120))
    if(await run("document.querySelector('.prompt-workspace').scrollWidth > innerWidth")) throw new Error('prompt width')
    win.setContentSize(1100,800)
    await run("showPanel('about')")
    await wait('.about-logo')
    if(await run("/微信聊天记录分析工具|原项目官网|原项目仓库|ChatLab|用户协议|匿名数据收集/.test(document.querySelector('.about-tab').innerText)")) throw new Error('obsolete about text')
    const clickLogo=n=>run("for(let i=0;i<"+n+";i++) document.querySelector('.about-logo').click()")
    for(let i=0;i<2;i++) {
      await clickLogo(9)
      if(await run("!!document.querySelector('dialog[open]')")) throw new Error('password opened before ten clicks')
      await clickLogo(1)
      await wait('dialog[open] input[type="password"]')
      if(!await run("document.activeElement===document.querySelector('#admin-password')")) throw new Error('password input focus')
      if(i===0) await run("document.querySelector('.admin-actions button').click()")
    }
    const submit=()=>run("document.querySelector('#admin-password').value='test'; document.querySelector('.admin-actions button[type=submit]').click()")
    await submit()
    await wait('dialog[open] [role=alert]')
    if(await run("!!document.querySelector('#admin-password').value")) throw new Error('password remained after failure')
    await submit()
    await wait('dialog.admin-password:not([open])')
    console.log('PASS · floating layouts, pagination, deletion selection, profile header, preference defaults, learning, schedules, SQLite, prompt editor and ten-click admin dialog')
    app.exit(0)
  } catch(e) { console.error(e.message);app.exit(1) }
}

if (process.versions.electron) {
  render(process.argv[2]).catch(e=>{console.error(e.message);process.exit(1)})
} else {
  const dir = fs.mkdtempSync(join(require('node:os').tmpdir(),'ocuai-ui-'))
  try {
    const code = require('esbuild').buildSync({
      stdin:{resolveDir:process.cwd(),loader:'tsx',contents:`
        const React=require('react'), {createRoot}=require('react-dom/client')
        const {defaultWork}=require('./shared/assistantWork')
        const {defaultPreferences}=require('./shared/clinic')
        let attempts=0
        const {queueOptions}=require('./shared/assistantQueue')
        const state={chatAvailable:true,accountScope:'demo',unlocked:true,useChatHistory:true}
        const rows=[{name:'示例',key:'demo',token:'test',since:Date.now()/1000,state:'已生成'}]
        const matches=Array.from({length:16},(_,i)=>({id:String(i),title:'合成话术 '+i,body:'测试文本'.repeat(9),hits:['测试']}))
        const queue={matches,rows,options:queueOptions(),side:'left',selected:'demo',detail:{state:'ready',requestId:1,choices:['甲','乙','丙']}}
        const sub=()=>()=>{}
        const profile={stats:{count:0},preferred:{count:0},preferences:{...defaultPreferences,excluded:[]},byStage:{}}
        const view={preferences:defaultWork,profile,status:'',running:false,last:{},next:{},errors:{}}
        window.electronAPI={
          assistantFloating:{getQueue:async()=>queue,onQueue:sub,onStream:sub,onSide:cb=>{window.switchSide=cb;return sub()},
            onStatus:cb=>{cb({state:'picker',query:'',history:true,people:[]});return sub()},cancel:()=>{}},
          assistant:{work:async()=>view,getPeople:async()=>[{key:'demo',name:'示例',hint:'同名'}],
            prompts:async()=>[{id:'reply',group:'接待',label:'生成回复',text:'原内容',defaultText:'默认值'},{id:'summary',group:'接待',label:'档案',text:'档案测试',defaultText:'档案测试'}],
            savePrompt:async edit=>({id:edit.id,group:'接待',label:'生成回复',text:edit.text,defaultText:'默认值'}),
            getProfile:async()=>({summary:'模拟档案',locked:[],fields:{},events:[]}),
            advancedMenus:async code=>code==='test'&&++attempts===2,
            getClinic:async()=>({scope:'demo',conflicts:[],knowledge:[
              ...matches.map(m=>({...m,kind:'常用话术',stage:'',keywords:'测试',aliases:'',questions:''})),
              {id:'k',kind:'常见问答',title:'测试',body:'示例',keywords:'测试',aliases:'',questions:''}
            ]})}
        }
        const Floating=require('./src/pages/AssistantFloatingPage').default
        const {ClinicPanel}=require('./src/components/ClinicPanel')
        const {PromptSettings}=require('./src/components/PromptSettings')
        const {AboutSettings}=require('./src/components/AboutSettings')
        const {AssistantWorkPanel}=require('./src/components/AssistantWorkPanel')
        const root=createRoot(document.querySelector('#root'))
        window.showPanel=mode=>root.render(mode==='prompts'?<PromptSettings/>:mode==='about'?<AboutSettings version="1.2.3" advanced={false}/>:
          <section className="assistant-panel" key={mode} data-mode={mode}>{['phrases','knowledge','profile'].includes(mode)?
            <ClinicPanel section={mode} state={state}/>:<AssistantWorkPanel mode={mode} state={state}/>}</section>)
        root.render(<Floating/>)
      `},
      bundle:true,write:false,platform:'browser',jsx:'automatic',loader:{'.scss':'empty'},define:{'process.env.NODE_ENV':'"production"'}
    }).outputFiles[0].text
    const css=['pages/AssistantFloatingPage','components/AssistantPanel','components/ClinicPanel','components/AssistantWorkPanel','components/CustomerProfilePanel','components/AboutSettings','components/PromptSettings']
      .map(name=>require('sass').compile('src/'+name+'.scss').css).join('\n')
    fs.writeFileSync(join(dir,'index.html'),`<!doctype html><html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'unsafe-inline'"><style>html,body,#root{margin:0;height:100%}*{box-sizing:border-box}${css}</style><div id="root"></div><script src="./fixture.js"></script></html>`)
    fs.writeFileSync(join(dir,'fixture.js'),code)
    const result = require('node:child_process').spawnSync(require('electron'),[__filename,dir],{stdio:'inherit',windowsHide:true,timeout:30000})
    process.exitCode = result.status ?? 1
  } finally {
    fs.rmSync(dir,{recursive:true,force:true,maxRetries:3})
  }
}
