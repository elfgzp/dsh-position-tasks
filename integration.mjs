// Isolated integration check. Set COMPANY_DIR and POSITION_DIR to source checkouts,
// DSH_MODULES to the profile node_modules containing @deepseek-ai/cordis,
// and PLAYWRIGHT_DIR to a playwright-core directory. Requires Chrome.
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
function load(key,path){
  if (!process.env[key]) throw Error('Set '+key)
  return import(pathToFileURL(resolve(process.env[key],path)))
}
const {Context}=await load('DSH_MODULES','@deepseek-ai/cordis/lib/index.js')
const {chromium}=await load('PLAYWRIGHT_DIR','index.mjs')
const position=await load('POSITION_DIR','index.js')
import * as tasks from './index.js'
const company=await load('COMPANY_DIR','index.js')
const {openDesk}=await load('COMPANY_DIR','plugins/dsh-company-roles/desk.js')
import assert from 'node:assert/strict'
const ctx=new Context()
const desk=openDesk({
 resources:{demand:()=>({release:'1'.repeat(64),rows:[{project:'P',id:'a',status:'todo',version:1,reviewRole:'Lead',priority:1}]}),onUpdate:()=>()=>{}},
 deviceId:'local',bindings:()=>[{project:'P',role:'Lead',workspaceId:'W'}],
 slots:{resolve:async()=>({state:'idle',sessionId:'lead'})}
})
await desk.refresh()
ctx.reflect.provide('companyRoles',desk)
await ctx.plugin(position)
const fiber=ctx.plugin(tasks)
await fiber
assert.equal((await ctx.positions.resolve('P','Lead')).sessionId,'lead')
let route
ctx.reflect.provide('connection',{})
ctx.reflect.provide('connection.authentication',{})
ctx.reflect.provide('webServer',{register(r){route=r;return ()=>{}}})
await ctx.plugin(company)
const app=ctx.companyPolicies.openCompany(':memory:',{id:'demo',version:1,projects:['P']})
const send=(id,version,status,owner)=>app.receive({source:'demo',eventId:id+version,version,card:{id,project:'P',role:'Dev',title:id,status,owner,active:false,needsOwner:false,retryAt:null}})
ctx.companyPolicies.registerView(()=>({mode:'native',cards:app.snapshot()}))
const html=async()=>{
 const res={setHeader(){},end(x){this.body=x}}
 await route.handler({method:'GET'},res,{principal:{kind:'owner'}})
 assert.equal(res.statusCode,200)
 return res.body
}
send('one',1,'todo','A')
send('two',1,'blocked','B')
send('three',1,'review','A')
send('one',2,'review','A')
send('one',2,'review','A')
const body=await html()
assert.ok(body.includes('P · Dev · A（2）'))
const browser=await chromium.launch({channel:'chrome',headless:true})
try{
 const page=await browser.newPage()
 page.on('pageerror',e=>console.error(e))
 await page.setContent(body)
 await page.selectOption('#assignment',{label:'P · Dev · A（2）'})
 assert.equal(await page.locator('#rows .row:visible').count(),2)
 await page.selectOption('#status','review')
 assert.equal(await page.locator('#rows .row:visible').count(),2)
 await page.click('#clear')
 assert.equal(await page.locator('#rows .row:visible').count(),3)
 await page.setViewportSize({width:390,height:844})
 assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
 send('one',3,'done','A')
 await page.goto("about:blank")
 await page.setContent(await html())
 await page.selectOption('#assignment',{label:'P · Dev · A（2）'})
 await page.selectOption('#status','done')
 assert.equal(await page.locator('#rows .row:visible').count(),1)
 await fiber.dispose()
 assert.ok(!(await html()).includes('id="assignment"'))
 console.log('PASS Cordis + company + original events + Chrome + detach')
}finally{await browser.close();await app.close();desk.close();await ctx.fiber.dispose()}
