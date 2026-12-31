// Run with COMPANY_DIR, POSITION_DIR and DSH_MODULES. Only the SDK and
// private source are simulated. No real sessions, network or model calls.
import {mkdtempSync, mkdirSync, realpathSync, writeFileSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'
import * as tasks from './index.js'

const load=(env,path)=>import(pathToFileURL(join(process.env[env],path)))
const {Context}=await load('DSH_MODULES','@deepseek-ai/cordis/lib/index.js')
const root=realpathSync(mkdtempSync(join(tmpdir(),'position-integration-')))
process.env.DSH_HOME=root
const ctx=new Context()
let app, flow
try {
  const company=await load('COMPANY_DIR','index.js')
  const roles=await load('COMPANY_DIR','plugins/dsh-company-roles/index.js')
  const position=await load('POSITION_DIR','index.js')
  const release='e'.repeat(64)
  const project='Trial'
  const binding=role=>({project,role,workspaceId:'w-'+role,sessionId:'s-'+role,allowCreate:false})
  const bindings=['Dev','Advisor','Manager','Lead','QA','Product'].map(binding)
  function write(part,name,data) {
    const dir=join(root,'state',part)
    mkdirSync(dir,{mode:0o700,recursive:true})
    writeFileSync(join(dir,name),JSON.stringify(data),{mode:0o600})
  }
  write('company-roles','roster.json',{schema:1,deviceId:'local',release,bindings})
  write('dsh-position','positions.json',{schema:1,positions:bindings.map(({role})=>
    ({role,scope:'demo',host:'Desk',kind:'local'}))})
  const agents=new Map(), spaces=[], routes=new Map()
  for (const {workspaceId,sessionId:id} of bindings) {
    agents.set(id,{id,session:{id,preset:'read-only'},status:'idle',inbox:{nextTurn:[],nextStep:[]}})
    spaces.push({id:workspaceId,sessionIds:[id]})
  }
  const services={
    agents,workspaceRegistry:{list:()=>spaces,archivedSessionIds:[]},
    permissionPresets:{current:s=>s.preset,resolve:()=>({sandbox:'read-only'})},
    sessionQuery:{},sessionController:{state:async()=>({active:true,running:false,queue:[],pendingInput:[],cursor:1})},
    connection:{},'connection.authentication':{},
    webServer:{register(route){routes.set(route.path,route);return ()=>routes.delete(route.path)}}
  }
  for (const [name,service] of Object.entries(services)) ctx.reflect.provide(name,service)
  await ctx.plugin(position)
  await ctx.plugin(tasks)
  await ctx.plugin(company)
  app=ctx.companyPolicies.openCompany(':memory:',{id:'trial',version:1,projects:[project]},{
    onChange:()=>flow?.refresh()
  })
  const host={version:1,roleDevice:()=>({release,deviceId:'local',canCreate:false}),
    demand:()=>({release,rows:[]}),onUpdate:()=>()=>{}}
  flow=ctx.positionTasks.connect({company:app,host,mode:()=>'native',path:join(root,'reports.sqlite'),
    projects:[{project,manager:'Manager',leader:'Lead',advisor:'Advisor',quality:'QA',product:'Product'}],
    verifyReport:(ticket,result)=>result.evidenceRef==='e-'+ticket.sessionId})
  ctx.reflect.provide('companyResources',flow.resources)
  await ctx.plugin(roles)
  const send=(version,fields)=>app.receive({source:'sample',eventId:'e'+version,version,
    card:{project,id:'A',role:'Dev',priority:7,active:false,busy:false,needsOwner:false,retryAt:null,...fields}})
  send(1,{status:'blocked',blockedBy:'advisor'})
  async function check(role,outcome) {
    await new Promise(setImmediate)
    const ticket=await flow.offer(project,role)
    assert.equal(ticket?.sessionId,'s-'+role,JSON.stringify([ctx.companyRoles.snapshot(),flow.snapshot(),app.registry()]))
    const result={outcome,evidenceRef:'e-'+ticket.sessionId}
    assert.equal(await flow.report(ticket,result),'recorded')
    assert.equal(await flow.report(ticket,result),'duplicate')
  }
  agents.get('s-Advisor').status='running'
  await ctx.companyRoles.refresh()
  assert.equal(await flow.offer(project,'Advisor'),null)
  agents.get('s-Advisor').status='idle'
  flow.refresh()
  await check('Advisor','resolved')
  await check('Manager','ready')
  await check('Dev','noted')
  assert.equal(app.snapshot()[0].status,'blocked')
  const primary={deviceId:'remote',workspaceId:'w2',sessionId:'job',instance:'a'.repeat(32)}
  send(2,{status:'review',delivered:true,...primary})
  for(const role of ['QA','Product','Manager','Lead']) await check(role,'pass')
  assert.equal(flow.snapshot()[0].step,'await-acceptance')
  assert.equal(app.snapshot()[0].status,'review')
  const seat={deviceId:'local',workspaceId:'w-Dev',sessionId:'s-Dev'}
  const detach=ctx.positionTasks.registerCompanyLinks(app,()=>({complete:true,validUntil:Date.now()+5000,
    links:[{project,role:'Dev',seat,id:'A',status:'review',version:2,stageEpoch:2,primary}]}))
  async function list(){
    const endpoint=routes.get('/plugins/dsh-position/sessions')
    const response={setHeader(){},end(body){this.body=body}}
    await endpoint.handler({method:'GET',headers:{}},response,{principal:{kind:'owner'}})
    assert.equal(response.statusCode,200)
    return JSON.parse(response.body).positions.find(p=>p.label==='Dev').tasks
  }
  assert.deepEqual(await list(),[{id:'A',status:'review',primary}])
  send(3,{status:'done'})
  assert.deepEqual(await list(),[])
  detach()
  assert.deepEqual(flow.snapshot(),[])
  console.log('PASS Cordis + Company + registered Roles + Position + Tasks: busy, resolve, return, acceptance, navigation, detach, retire')
} finally {
  await ctx.fiber.dispose()
  flow?.close()
  await app?.close()
  rmSync(root,{recursive:true,force:true})
}
