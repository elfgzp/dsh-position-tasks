import test from 'node:test'
import assert from 'node:assert/strict'
import { taskView } from './index.js'

const release = 'a'.repeat(64)
const project = {project:'P', manager:'Manager', leader:'Lead', product:'Product',
  quality:'QA', advisor:'Advisor', device:'Ops', budget:'Budget', reportsTo:{Dev:'TechLead'}}
const blocked = {id:'A', project:'P', role:'Dev', owner:'D', version:1, status:'blocked',
  priority:8, blockedBy:'advisor', active:false, busy:false, needsOwner:false, retryAt:null}

function fixture(t, overrides={}) {
  const state = {cards:[blocked], directory:['Manager','Lead','Advisor','Ops','Budget','Product','QA','TechLead','Dev'],
    verified:true, ...overrides}
  const positions = {
    version:1,
    assignment:c=>c.role ? [c.project,c.role,c.owner] : null,
    directory:()=>state.directory.map(role=>({role})),
    async resolve(project, role) {
      const row = state.flow.demand().rows.find(r=>r.project===project && r.reviewRole===role)
      if (!row) return null
      const {id,version,status}=row
      await state.duringResolve?.()
      return {id,version,status,project,role,release,deviceId:'Mac',workspaceId:'W',sessionId:role,...state.seat}
    }
  }
  const source = {
    read:()=>({complete:true, mode:'native', release, cards:state.cards,...state.snapshot}),
    onUpdate:fn=>{state.notify=fn;return ()=>{state.notify=null}},
    verifyReport:()=>state.verified
  }
  state.open=()=>taskView(positions).openFlow({source, path:state.path??':memory:', projects:state.projects??[project]})
  state.flow=state.open()
  t.after(()=>state.flow.close())
  return state
}

test('a technical block nominates the advisor while the developer keeps the original card', async t=>{
  const {flow}=fixture(t)
  const {rows}=flow.demand()
  assert.equal(rows[0].reviewRole,'Advisor')
  assert.equal(rows[0].role,'Dev')
  assert.equal(rows[0].status,'blocked')
  assert.equal((await flow.offer('P','Advisor')).sessionId,'Advisor')
  assert.equal(await flow.offer('P','Manager'),null)
  assert.equal(blocked.reviewRole,undefined)
})

const receipt=(outcome,evidenceRef='ev-1')=>({outcome,evidenceRef})

test('a specialist reports up the chain, the manager rechecks, the same execution role gets the handback', async t=>{
  const {flow}=fixture(t)
  let changes=0
  flow.onUpdate(()=>{changes++})
  const first=await flow.offer('P','Advisor')
  assert.equal(await flow.report(first,receipt('resolved')),'recorded')
  assert.equal(await flow.report(first,receipt('resolved')),'duplicate')
  assert.equal(await flow.report(first,receipt('unresolved')),'conflict')
  assert.equal(changes,1)
  for (const [role,step,outcome] of [['TechLead','report','forward'],['Manager','recheck','ready'],['Dev','return','noted']]) {
    const ticket=await flow.offer('P',role)
    assert.equal(ticket.step,step)
    assert.equal(await flow.report(ticket,receipt(outcome,role)),'recorded')
  }
  assert.deepEqual(flow.demand().rows,[])
  assert.equal(flow.snapshot()[0].step,'await-source')
  assert.equal(flow.history('P','A',1).length,4)
  assert.equal(blocked.status,'blocked')
})

test('unresolved work escalates through supervisors and stops at the leader, never back to execution',async t=>{
  const {flow}=fixture(t)
  for(const [role,outcome] of [['Advisor','unresolved'],['TechLead','escalate'],['Manager','escalate'],['Lead','decision-required']]){
    const ticket=await flow.offer('P',role)
    assert.ok(ticket,role)
    assert.equal(await flow.report(ticket,receipt(outcome)),'recorded')
  }
  assert.equal(flow.snapshot()[0].step,'await-decision')
  assert.deepEqual(flow.demand().rows,[])
})

test('resource waits, missing ownership, missing evidence and terminal states remain distinct',t=>{
  const cases=[
    [{blockedBy:'device'},'Ops'], [{blockedBy:'budget'},'Budget'],
    [{blockedBy:'dependency'},'Manager'], [{blockedBy:'evidence'},'Dev'],
    [{blockedBy:'reviewer'},'QA'], [{status:'todo',role:null},'Manager'],
    [{status:'pending'},'Product'], [{status:'todo'},'Dev']
  ]
  const cards=cases.map(([fields],i)=>({...blocked,id:String(i),blockedBy:null,...fields}))
  for (const fields of [{active:true},{busy:true},{paused:true},{needsOwner:true},{blockedBy:'owner'},
      {retryAt:Date.now()+60000},{status:'in_progress'},{status:'done'},{status:'canceled'},{blockedBy:'something'}])
    cards.push({...blocked,id:String(cards.length),...fields})
  const {flow}=fixture(t,{cards})
  assert.deepEqual(flow.demand().rows.map(r=>r.reviewRole),cases.map(r=>r[1]))
  assert.equal(flow.demand().rows[5].role,null)
})

test('delivery crosses independent quality, product, project and lead checks without marking the card done',async t=>{
  const card={...blocked,blockedBy:null,status:'review',delivered:true}
  const {flow}=fixture(t,{cards:[card]})
  for(const role of ['QA','Product','Manager','Lead']){
    const ticket=await flow.offer('P',role)
    assert.ok(ticket,role)
    assert.equal(await flow.report(ticket,receipt('pass')),'recorded')
  }
  assert.equal(flow.snapshot()[0].step,'await-acceptance')
  assert.equal(card.status,'review')
})

test('failed review returns to the original post for corrections, never self-reviews',async t=>{
  const card={...blocked,blockedBy:null,status:'review',delivered:true}
  const state=fixture(t,{cards:[card]})
  const ticket=await state.flow.offer('P','QA')
  assert.equal(await state.flow.report(ticket,receipt('reject')),'recorded')
  assert.equal((await state.flow.offer('P','Dev')).step,'correct')
  state.cards=[{...card,version:2,role:'QA'}]
  assert.deepEqual(state.flow.demand().rows,[])
  assert.equal(state.flow.snapshot()[0].step,'independent-review-required')
})

test('an unverified or rebound seat, stale candidate, conflicting card or inactive source cannot advance',async t=>{
  const state=fixture(t)
  const {flow}=state
  const first=await flow.offer('P','Advisor')
  for(const override of [{id:'B'},{version:2},{release:'e'.repeat(64)},{role:'Lead'},{handoffVersion:2}]) {
    state.seat=override
    assert.equal(await flow.offer('P','Advisor'),null)
  }
  state.seat={}
  state.verified=false
  assert.equal(await flow.report(first,receipt('resolved')),'rejected')
  state.verified=true
  assert.equal(await flow.report({...first,deviceId:'Other'},receipt('resolved')),'rejected')
  assert.equal(await flow.report(first,receipt('pass')),'rejected')
  state.duringResolve=()=>{state.cards=[{...blocked,version:2}];state.notify()}
  assert.equal(await flow.offer('P','Advisor'),null)
  assert.notEqual(await flow.report(first,receipt('resolved')),'recorded')
  state.cards=[blocked,blocked]
  assert.deepEqual(flow.demand().rows,[])
  state.cards=[blocked]
  for (const snapshot of [{mode:'shadow'},{complete:false},{release:'bad'},{paused:true}]){
    state.snapshot=snapshot
    assert.deepEqual(flow.demand().rows,[])
  }
})

test('directory and supervisory gaps are visible but never create routable work', t=>{
  const state=fixture(t,{directory:['Dev']})
  assert.equal(state.flow.snapshot()[0].step,'unregistered')
  assert.deepEqual(state.flow.demand().rows,[])
  const opts={path:':memory:',source:{read(){},onUpdate(){},verifyReport(){}}}
  const open=projects=>taskView({version:1}).openFlow({...opts,projects})
  assert.throws(()=>open([project,project]),/project/)
  assert.throws(()=>open([{...project,reportsTo:{Dev:'B',B:'Dev'}}]),/cycle/)
})

test('a restart preserves receipts, new revisions start independently and same-version stage changes cannot inherit approvals',async t=>{
  const {mkdtempSync,rmSync}=await import('node:fs')
  const {tmpdir}=await import('node:os')
  const {join}=await import('node:path')
  const dir=mkdtempSync(join(tmpdir(),'post-test-'))
  t.after(()=>rmSync(dir,{recursive:true}))
  const state=fixture(t,{path:join(dir,'history.sqlite')})
  const ticket=await state.flow.offer('P','Advisor')
  await state.flow.report(ticket,receipt('resolved'))
  state.flow.close()
  state.flow=state.open()
  assert.equal(await state.flow.report(ticket,receipt('resolved')),'duplicate')
  assert.equal(state.flow.snapshot()[0].step,'report')
  state.cards=[{...blocked,blockedBy:'evidence'}]
  assert.equal(state.flow.snapshot()[0].step,'correct')
  state.cards=[{...blocked,version:2}]
  assert.equal(state.flow.snapshot()[0].step,'assist')
})

test('no stale approval after release, stage or binding changes',async t=>{
  const state=fixture(t)
  const {flow}=state
  const first=await flow.offer('P','Advisor')
  state.seat={sessionId:'another'}
  state.notify()
  assert.notEqual(await flow.report(first,receipt('resolved')),'recorded')
  state.seat={}
  assert.equal(await flow.report(await flow.offer('P','Advisor'),receipt('resolved')),'recorded')
  state.snapshot={release:'b'.repeat(64)}
  assert.equal(flow.snapshot()[0].step,'assist')
  state.snapshot={}
  state.cards=[{...blocked,stageEpoch:2}]
  assert.equal(flow.snapshot()[0].step,'assist')
})

test('same session under a different role cannot sign independent acceptance',async t=>{
  const card={...blocked,blockedBy:null,status:'review',delivered:true,deviceId:'Mac',sessionId:'QA',workspaceId:'W'}
  const {flow}=fixture(t,{cards:[card]})
  assert.equal(await flow.offer('P','QA'),null)
})

test('a manager cannot escalate an unresolved dependency back down to the team',async t=>{
  const {flow}=fixture(t,{cards:[{...blocked,blockedBy:'dependency'}]})
  await flow.report(await flow.offer('P','Manager'),receipt('unresolved'))
  assert.equal(flow.snapshot()[0].reviewRole,'Lead')
})

test('a supervisor receives the reason and last verified evidence, never another stage’s report',async t=>{
  const state=fixture(t)
  const {flow}=state
  const ticket=await flow.offer('P','Advisor')
  assert.equal(ticket.blockedBy,'advisor')
  assert.equal(ticket.previous,null)
  const results=await Promise.all([flow.report(ticket,receipt('unresolved')),flow.report(ticket,receipt('unresolved'))])
  assert.deepEqual(results.sort(),['duplicate','recorded'])
  const supervisor=await flow.offer('P','TechLead')
  assert.equal(supervisor.previous.evidenceRef,'ev-1')
  assert.equal(supervisor.previous.reviewRole,'Advisor')
  assert.equal(supervisor.previous.outcome,'unresolved')
  assert.equal(flow.demand().rows[0].previous,undefined)
  assert.equal(flow.history('P','A',1).length,1)
})

test('a rejected decision cannot be converted into an automatic approval by source data changes',async t=>{
  const state=fixture(t)
  const ticket=await state.flow.offer('P','Advisor')
  state.cards=[{...blocked,needsOwner:true}]
  assert.equal(await state.flow.report(ticket,receipt('resolved')),'stale')
  assert.equal(state.flow.snapshot()[0].step,'await-decision')
  assert.equal(state.flow.history('P','A',1).length,0)
})

test('a priority change on the same verified seat does not discard an earlier report',async t=>{
  const state=fixture(t)
  const first=await state.flow.offer('P','Advisor')
  state.cards=[{...blocked,id:'B',priority:90},blocked]
  state.notify()
  assert.equal((await state.flow.offer('P','Advisor')).id,'B')
  assert.equal(await state.flow.report(first,receipt('resolved')),'recorded')
  assert.equal(state.flow.snapshot().find(c=>c.id==='A').reviewRole,'TechLead')
  assert.equal(state.flow.history('P','B',1).length,0)
})

test('an independent blocker review cannot return to the same role or session',async t=>{
  const state=fixture(t,{cards:[{...blocked,role:'QA',blockedBy:'reviewer'}]})
  assert.equal(state.flow.snapshot()[0].step,'independent-review-required')
  state.cards=[{...blocked,blockedBy:'reviewer',sessionId:'QA',deviceId:'Mac'}]
  assert.equal(await state.flow.offer('P','QA'),null)
})

test('reordering equivalent policy fields cannot restart the same request',async t=>{
  const state=fixture(t)
  const first=await state.flow.offer('P','Advisor')
  const reversed=Object.fromEntries(Object.entries(project).reverse())
  const other=fixture(t,{projects:[reversed]})
  const second=await other.flow.offer('P','Advisor')
  assert.equal(first.actionId,second.actionId)
})

test('a rejected asynchronous verifier is not a receipt and cannot break the host',async t=>{
  const state=fixture(t)
  const ticket=await state.flow.offer('P','Advisor')
  state.verified=Promise.reject(Error('no evidence'))
  assert.equal(await state.flow.report(ticket,receipt('resolved')),'rejected')
  await new Promise(setImmediate)
  assert.equal(state.flow.history('P','A',1).length,0)
})
