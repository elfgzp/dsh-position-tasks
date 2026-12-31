import test from 'node:test'
import assert from 'node:assert/strict'
import {taskView} from './index.js'

test('the company bridge respects current subscriptions and never steals existing host rows',t=>{
  const release='a'.repeat(64)
  const project='Trial'
  const card={project,id:'A',role:'Dev',status:'blocked',version:1,blockedBy:'budget',retryAt:null,active:false,needsOwner:false}
  const sub={project,cardId:'A',version:1,status:'blocked',companyId:'Company',templateVersion:1,epoch:1}
  const registry={complete:true,subscriptions:[sub]}
  const company={snapshot:()=>[card],registry:()=>registry}
  const positions={version:1,directory:()=>[{role:'Budget'}]}
  const host={version:1,roleDevice:()=>({deviceId:'local',release}),onUpdate:()=>()=>{},
    demand:()=>({release,rows:[]})}
  const flow=taskView(positions).connect({company,host,mode:()=>'native',projects:[{
    project,manager:'M',leader:'L',budget:'Budget'}],path:':memory:',verifyReport:()=>false})
  t.after(()=>flow.close())
  const r=flow.resources
  assert.equal(r.version,1)
  assert.deepEqual(r.roleDevice(),host.roleDevice())
  assert.equal(r.demand().rows[0].reviewRole,'Budget')
  const prior=r.demand().rows[0].actionId
  sub.epoch=2
  assert.notEqual(r.demand().rows[0].actionId,prior)
  sub.version=2
  assert.deepEqual(r.demand().rows,[])
  sub.version=1
  const old={...card,reviewRole:'Host',handoffVersion:3}
  host.demand=()=>({release,rows:[old]})
  assert.deepEqual(r.demand().rows,[old])
  assert.deepEqual(flow.demand().rows,[])
  registry.complete=false
  host.demand=()=>({release,rows:[]})
  assert.deepEqual(r.demand().rows,[])
})

test('fill a vacant follow-up on the existing row, never override an occupied or stale slot',t=>{
  const release='0'.repeat(64)
  const card={id:'1',project:'P',version:1,role:'Dev',status:'blocked',blockedBy:'advisor',active:false,
    busy:false,needsOwner:false,priority:42,retryAt:null}
  const company={snapshot:()=>[card], registry:()=>({complete:true,subscriptions:[
    {project:'P',cardId:'1',version:1,status:'blocked',companyId:'C',templateVersion:1,epoch:1}]})}
  const original={...card,reviewRole:null,marker:'existing'}
  const host={version:1,roleDevice:()=>({release}),onUpdate:()=>()=>{},
    demand:()=>({release,rows:[original]})}
  const flow=taskView({version:1,directory:()=>[{role:'Advisor'}]}).connect({company,host,
    path:':memory:',mode:()=>'native',verifyReport:()=>false,
    projects:[{project:'P',manager:'M',leader:'L',advisor:'Advisor'}]})
  t.after(()=>flow.close())
  const {rows}=flow.resources.demand()
  assert.equal(rows.length,1)
  assert.equal(rows[0].reviewRole,'Advisor')
  assert.equal(rows[0].marker,'existing')
  assert.equal(original.reviewRole,null)
  for(const change of [{busy:true},{reviewRole:'Other'},{version:2},{paused:true},{handoffVersion:3},{role:'Other'}]){
    const row={...original,...change}
    host.demand=()=>({release,rows:[row]})
    assert.deepEqual(flow.resources.demand().rows,[row])
    assert.deepEqual(flow.demand().rows,[])
  }
})
