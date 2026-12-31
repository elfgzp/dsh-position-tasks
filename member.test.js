import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {taskView} from './index.js'

const rule={id:'delivery',name:'Delivery',project:'P',kind:'feature',enabled:true,
  steps:[{role:'Dev',work:'Build'},{role:'QA',work:'Inspect'}],device:'Ops',advisor:'Advisor',manager:'Manager'}
const input={release:'a'.repeat(64),project:'P',id:'A',version:1,epoch:1,status:'todo',rule,
  deviceReady:true,busy:false,sourceVerified:true}
const receipt=(ticket,outcome='pass')=>({actionId:ticket.actionId,role:ticket.nextRole,outcome,evidenceRef:'private-proof'})

function fixture(t,{durable=false,verifyReport=()=>true}={}) {
  const dir=durable?mkdtempSync(join(tmpdir(),'member-test-')):null
  if(dir)t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const path=dir?join(dir,'member.sqlite'):':memory:'
  const roles=['Ops','Advisor','Manager','Dev','QA','Editor']
  const api=taskView({version:1,directory:()=>roles.map(role=>({role}))})
  const open=()=>api.openMemberFlow({path,verifyReport})
  const f={api,open,roles,flow:open()}
  t.after(()=>f.flow.close())
  return f
}

test('observe is stable, a verified pass advances once, and replay survives reopening', t=>{
  const f=fixture(t,{durable:true})
  const first=f.flow.observe(input)
  assert.deepEqual([first.name,first.phase,first.index,first.work,first.roles,first.nextRole],
    ['Delivery','ready',0,'Build',['Dev','QA'],'Dev'])
  assert.match(first.actionId,/^[a-f0-9]{64}$/)
  assert.equal(first.events.length,1)
  assert.deepEqual(f.flow.observe(input),first)
  const r=receipt(first)
  assert.equal(f.flow.report(input,r),'recorded')
  f.flow.close()
  f.flow=f.open()
  assert.equal(f.flow.report(input,r),'duplicate')
  assert.equal(f.flow.report(input,{...r,evidenceRef:'other'}),'conflict')
  const second=f.flow.observe(input)
  assert.equal(second.nextRole,'QA')
  assert.equal(second.index,1)
  assert.equal(second.events.length,2)
  assert.equal(f.flow.report(input,receipt(second)),'recorded')
  const done=f.flow.observe(input)
  assert.equal(done.phase,'await-source')
  assert.equal(done.nextRole,null)
  assert.equal(done.events.length,3)
  assert.ok(done.events.every(e=>e.label && Number.isSafeInteger(e.at)))
  assert.doesNotMatch(JSON.stringify(done),/private-proof/)
  assert.equal(f.flow.report(input,{...r,actionId:done.actionId}),'rejected')
})

test('source and busy gates override device routing and never accept an old action after recovery',t=>{
  const {flow}=fixture(t)
  const check=(patch,phase,role)=>{
    const state=flow.observe({...input,...patch})
    assert.deepEqual([state.phase,state.nextRole],[phase,role])
    return state
  }
  const down=check({deviceReady:false},'device','Ops')
  assert.match(down.events.map(e=>e.label).join(' '),/公司设备核验未通过.*Dev.*Ops/)
  assert.doesNotMatch(down.reason,/Dev所在步骤的设备未就绪|转交/)
  assert.equal(flow.report({...input,deviceReady:false},receipt(down,'resolved')),'rejected')
  const ready=check({},'ready','Dev')
  check({busy:true,deviceReady:false},'busy',null)
  const held=check({busy:true,sourceVerified:false},'await-proof',null)
  assert.equal(flow.report({...input,busy:true,sourceVerified:false},{...receipt(held),role:'Dev'}),'rejected')
  check({},'ready','Dev')
  assert.equal(flow.report(input,receipt(ready)),'stale')
  assert.equal(flow.observe(input).events.length,5)
})

test('dispute and escalation return to the original step, rejection sends a fresh ticket to step zero',t=>{
  const {flow}=fixture(t)
  function reply(phase,index,role,outcome,status='recorded') {
    const step=flow.observe(input)
    assert.deepEqual([step.phase,step.index,step.nextRole],[phase,index,role])
    assert.equal(flow.report(input,receipt(step,outcome)),status)
  }
  reply('ready',0,'Dev','pass')
  reply('ready',1,'QA','dispute')
  reply('advisor',1,'Advisor','unresolved')
  const down=flow.observe({...input,deviceReady:false})
  assert.deepEqual([down.phase,down.nextRole,down.index],['device','Ops',1])
  reply('manager',1,'Manager','pass','rejected')
  reply('manager',1,'Manager','unresolved','rejected')
  reply('manager',1,'Manager','resolved')
  reply('ready',1,'QA','dispute')
  reply('advisor',1,'Advisor','resolved')
  reply('ready',1,'QA','reject')
  const first=flow.observe(input)
  reply('ready',0,'Dev','reject')
  assert.notEqual(flow.observe(input).actionId,first.actionId)
})

test('project and card are isolated, every binding change creates a new round even on A to B to A',t=>{
  const {flow}=fixture(t)
  const initial=flow.observe(input)
  const other={...input,project:'Q',rule:{...rule,project:'Q'}}
  const otherState=flow.observe(other)
  const reordered={...input,revision:0,rule:Object.fromEntries(Object.entries(rule).reverse())}
  assert.deepEqual(flow.observe(reordered),initial)
  for(const patch of [{revision:1},{version:2},{epoch:2},{status:'review'},{release:'f'.repeat(64)},
    {rule:{...rule,name:'Edited'}},{rule:{...rule,kind:'other'}},{rule:{...rule,manager:'Editor'}},
    {rule:{...rule,steps:[rule.steps[0],{role:'QA',work:'Read again'}]}}]) {
    const next={...input,...patch}
    const prior=flow.observe(input)
    const r=receipt(prior)
    assert.equal(flow.report(input,r),'recorded')
    const waiting=flow.observe(input)
    assert.equal(flow.report(next,receipt(waiting)),'stale')
    assert.deepEqual(flow.observe(input),waiting)
    const reset=flow.observe(next)
    assert.equal(reset.index,0)
    assert.notEqual(reset.actionId,prior.actionId)
    assert.equal(flow.observe(input).events.length,1)
    assert.equal(flow.report(input,r),'stale')
    assert.equal(flow.report(input,receipt(waiting)),'stale')
  }
  assert.deepEqual(flow.observe(other),otherState)
})

test('invalid sources, rules and missing directory entries cannot start a round',t=>{
  const {flow,roles}=fixture(t)
  const good=flow.observe(input)
  for(const patch of [{epoch:0},{version:1.1},{revision:-1},{revision:1.2},{status:'done'},
    {busy:null},{deviceReady:1},{sourceVerified:'yes'},{release:'not-a-release'},{project:'Q'},{id:''}])
    assert.throws(()=>flow.observe({...input,...patch}))
  for(const patch of [{enabled:false},{kind:''},{id:''},{name:''},{steps:rule.steps.slice(1)},
    {steps:Array(9).fill(rule.steps[0])},{steps:[rule.steps[0],rule.steps[0]]},
    {steps:[rule.steps[0],{role:'QA',work:''}]},{advisor:'QA'},{manager:'Ops'},{device:'missing'}])
    assert.throws(()=>flow.observe({...input,rule:{...rule,...patch}}))
  roles.push('QA')
  assert.throws(()=>flow.observe(input))
  roles.pop()
  assert.deepEqual(flow.observe(input),good)
})

test('only the current role with an exact verified receipt can report, including after a failed verifier',t=>{
  let result, calls=0
  const {flow}=fixture(t,{verifyReport:(current,r)=>{
    calls++
    assert.equal(current.id,input.id)
    assert.equal(r.role,'Dev')
    return result()
  }})
  const first=flow.observe(input)
  const r=receipt(first)
  for(const invalid of [null,{}, {...r,role:'QA'}, {...r,actionId:'invalid'}, {...r,outcome:'resolved'},
    {...r,evidenceRef:' '}, {...r,evidenceRef:null}, {...r,evidenceRef:'\n'}])
    assert.equal(flow.report(input,invalid),'rejected')
  assert.equal(calls,0)
  for(result of [()=>false,()=>1,()=>{throw Error('unavailable')},async()=>true,async()=>{throw Error('unavailable')}]){
    assert.equal(flow.report(input,r),'rejected')
    assert.deepEqual(flow.observe(input),first)
  }
  result=()=>true
  assert.equal(flow.report(input,r),'recorded')
  assert.equal(flow.report(input,r),'duplicate')
  assert.equal(calls,6)
  flow.close()
  assert.equal(flow.report(input,r),'rejected')
  assert.throws(()=>flow.observe(input))
})

test('a competing connection or a change during proof verification cannot advance twice',t=>{
  let during
  const f=fixture(t,{durable:true,verifyReport:()=>{during?.();return true}})
  const second=f.open()
  t.after(()=>second.close())
  const first=f.flow.observe(input),r=receipt(first)
  during=()=>{during=null;assert.equal(second.report(input,r),'recorded')}
  assert.equal(f.flow.report(input,r),'duplicate')
  const next=f.flow.observe(input)
  assert.equal(next.nextRole,'QA')
  during=()=>second.observe({...input,revision:1})
  assert.equal(f.flow.report(input,receipt(next)),'stale')
  assert.equal(second.observe({...input,revision:1}).index,0)
})
