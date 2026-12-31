import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const text = x => typeof x==='string' && x.trim()===x && x.length>0 &&
  !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(x)
const token = x => typeof x==='string' && /^[0-9a-f]{64}$/.test(x)
const positive = x => Number.isSafeInteger(x) && x>0
const exact = (obj,keys) => obj && typeof obj==='object' &&
  Reflect.ownKeys(obj).length===keys.length && keys.every(key=>{
    const prop=Object.getOwnPropertyDescriptor(obj,key)
    return prop?.enumerable && Object.hasOwn(prop,'value')
  })

function identify(positions,input) {
  const {project,id,version,epoch,release,status,revision=0,rule}=input
  if(!token(release)||!positive(version)||!positive(epoch)||!Number.isSafeInteger(revision)||revision<0||
     ![project,id].every(text)||!['todo','blocked','review'].includes(status)||
     ![input.deviceReady,input.busy,input.sourceVerified].every(v=>typeof v==='boolean'))
    throw Error('Invalid member source')
  if(!exact(rule,['id','name','project','kind','enabled','steps','device','advisor','manager'])||
     ![rule.id,rule.name,rule.kind].every(text)||rule.project!==project||rule.enabled!==true||
     !Array.isArray(rule.steps)||rule.steps.length<2||rule.steps.length>8||
     !Array.from(rule.steps).every(s=>exact(s,['role','work'])&&text(s.role)&&text(s.work)))
    throw Error('Invalid member rule')
  const {device,advisor,manager,steps}=rule
  const roles=[device,advisor,manager,...steps.map(s=>s.role)]
  const directory=positions.directory().map(p=>p.role)
  const registered=new Set(directory)
  if(registered.size!==directory.length||!directory.every(text)||
     new Set(roles).size!==roles.length||!roles.every(role=>registered.has(role)))
    throw Error('Missing or ambiguous member role')
  // Key order of the incoming JSON is immaterial. Step order is significant.
  const binding=digest([project,id,version,epoch,release,status,revision,
    rule.id,rule.name,rule.kind,device,advisor,manager,steps.map(s=>[s.role,s.work])])
  return {card:digest([project,id]),binding}
}

function phase(input,state) {
  if(!input.sourceVerified) return 'await-proof'
  if(input.busy) return 'busy'
  if(!input.deviceReady && state.lane!=='await-source') return 'device'
  return state.lane
}

const deviceReason=(role,ops)=>'公司设备核验未通过，暂停'+role+'步骤，待'+ops+'核实'
// Describe older device events without attributing a host-level failure
// to an individual member. The original journal remains untouched.
function eventView(event,rule) {
  for(const {role} of rule.steps) {
    const legacy=role+'所在步骤的设备未就绪，转交'+rule.device+'核实'
    if(event.label===legacy)return {...event,label:deviceReason(role,rule.device)}
  }
  return event
}

function describe(input,state) {
  const {rule}=input
  const {index,phase,actionId}=state
  const roles=rule.steps.map(step=>step.role)
  const nextRole=phase==='ready'?roles[index]:['device','advisor','manager'].includes(phase)?rule[phase]:null
  const reason={
    ready:'等待'+roles[index]+'处理',
    device:deviceReason(roles[index],rule.device),
    advisor:'处理结论有争议，等待'+rule.advisor+'复核',
    manager:'争议未解决，等待'+rule.manager+'裁决',
    busy:'等待原会话空闲',
    'await-proof':'等待核实原单',
    'await-source':'各岗已经通过，等待原单更新'
  }[phase]
  return {name:rule.name,phase,index,work:rule.steps[index].work,reason,roles,nextRole,actionId}
}

function advance(state,outcome,total) {
  switch(state.phase) {
    case 'ready':
      if(outcome==='pass') {
        if(state.index+1<total) state.index++
        else state.lane='await-source'
        return '通过'
      }
      if(outcome==='reject') { state.index=0; return '退回' }
      if(outcome==='dispute') { state.lane='advisor'; return '提出争议' }
      break
    case 'advisor':
      if(outcome==='unresolved') { state.lane='manager'; return '未能解决争议' }
      if(outcome==='resolved') { state.lane='ready'; return '解决争议' }
      break
    case 'manager':
      if(outcome==='resolved') { state.lane='ready'; return '解决争议' }
      break
  }
}

// A round groups one uninterrupted binding. Keep older rounds for audit,
// but do not project their decisions on a newly activated rule.
function journal(path) {
  const {DatabaseSync}=createRequire(import.meta.url)('node:sqlite')
  const db=new DatabaseSync(path)
  try {
    db.exec(`PRAGMA busy_timeout=1000;
      CREATE TABLE IF NOT EXISTS member_cards (card TEXT PRIMARY KEY, state TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS member_events (
        seq INTEGER PRIMARY KEY, round TEXT NOT NULL, previous TEXT UNIQUE, proof TEXT,
        label TEXT NOT NULL, at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS member_history ON member_events(round,seq)`)
    const get=db.prepare('SELECT state FROM member_cards WHERE card=?')
    const put=db.prepare('INSERT INTO member_cards VALUES (?,?) ON CONFLICT(card) DO UPDATE SET state=excluded.state')
    const insert=db.prepare('INSERT INTO member_events(round,previous,proof,label,at) VALUES(?,?,?,?,?)')
    const find=db.prepare('SELECT proof FROM member_events WHERE previous=? AND round=?')
    const list=db.prepare('SELECT label,at FROM member_events WHERE round=? ORDER BY seq')
    return {
      read:card=>JSON.parse(get.get(card)?.state??'null'),
      history:round=>list.all(round).map(row=>({...row})),
      proof:(id,round)=>find.get(id,round)?.proof,
      save(card,state,label,previous=null,proof=null) {
        state.actionId=digest([state.binding,state.round,state.index,state.phase,randomUUID()])
        put.run(card,JSON.stringify(state))
        insert.run(state.round,previous,proof,label,Date.now())
      },
      write(fn) {
        db.exec('BEGIN IMMEDIATE')
        try {
          const result=fn()
          db.exec('COMMIT')
          return result
        } catch(error) { db.exec('ROLLBACK'); throw error }
      },
      close:()=>db.close()
    }
  } catch(error) { db.close(); throw error }
}

export function openMemberFlow(positions,{path,verifyReport}) {
  if(typeof path!=='string'||!path.trim()||typeof verifyReport!=='function'||typeof positions.directory!=='function')
    throw Error('Invalid member flow')
  const store=journal(path)
  let closed=false
  function observe(input) {
    if(closed) throw Error('Member flow closed')
    const {card,binding}=identify(positions,input)
    return store.write(()=>{
      let state=store.read(card)
      if(state?.binding!==binding) state={binding,round:randomUUID(),index:0,lane:'ready'}
      const current=phase(input,state)
      if(state.phase!==current) {
        state.phase=current
        store.save(card,state,describe(input,state).reason)
      }
      return {...describe(input,state),events:store.history(state.round).map(event=>eventView(event,input.rule))}
    })
  }
  const verifying=new Set()
  function report(input,receipt) {
    if(closed||!exact(receipt,['actionId','role','outcome','evidenceRef'])) return 'rejected'
    const {card,binding}=identify(positions,input)
    const {actionId,role,outcome,evidenceRef}=receipt
    if(!token(actionId)||!text(role)||!text(evidenceRef)||
       !['pass','reject','dispute','resolved','unresolved'].includes(outcome)) return 'rejected'
    const proof=digest([actionId,role,outcome,evidenceRef])
    function check() {
      const state=store.read(card)
      if(state?.binding!==binding) return 'stale'
      const prior=store.proof(actionId,state.round)
      if(prior) return prior===proof?'duplicate':'conflict'
      if(state.actionId!==actionId||phase(input,state)!==state.phase) return 'stale'
      const target=describe(input,state)
      if(!target.nextRole||target.nextRole!==role) return 'rejected'
      const label=advance(state,outcome,input.rule.steps.length)
      if(!label) return 'rejected'
      return {state,label}
    }
    const current=check()
    if(typeof current==='string') return current
    // The verifier may read another service or trigger a synchronous refresh.
    // Keep it outside the transaction and recheck the action under the lock.
    if(verifying.has(actionId)) return 'rejected'
    verifying.add(actionId)
    try {
      const verified=verifyReport(structuredClone(input),structuredClone(receipt))
      if(verified?.then) void Promise.resolve(verified).catch(()=>{})
      if(verified!==true) return 'rejected'
      if(closed||identify(positions,input).binding!==binding) return 'stale'
    } catch { return 'rejected' }
    finally { verifying.delete(actionId) }
    return store.write(()=>{
      const checked=check()
      if(typeof checked==='string') return checked
      const {state,label}=checked
      state.phase=phase(input,state)
      store.save(card,state,role+label+'，'+describe(input,state).reason,actionId,proof)
      return 'recorded'
    })
  }
  return Object.freeze({observe,report,close() { if(!closed){ closed=true; store.close() } }})
}
