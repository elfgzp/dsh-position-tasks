import test from 'node:test'
import assert from 'node:assert/strict'
import { taskView } from './index.js'
import { createHash } from 'node:crypto'

const positionId=createHash('sha256').update(JSON.stringify(['P','Dev'])).digest('hex')
const seat={deviceId:'local',workspaceId:'W',sessionId:'seat'}
const view={schema:1,positions:[{id:positionId,label:'Engineer',primary:seat,tasks:[]}]}
const primary={deviceId:'B',workspaceId:'W',sessionId:'worker',instance:'b'.repeat(32)}
const other={...seat,sessionId:'local-work'}
const link={id:'A',role:'Dev',project:'P',status:'blocked',version:7,seat,
  label:'Demo',primary:{...primary,prompt:'never'},others:[other],evidenceRef:'private'}
const tasks=()=>taskView({version:1})

test('open tasks can float across devices with no disclosure of extra data, independent of the seat label',()=>{
  const api=tasks()
  const result=api.sessionTree(view,[link])
  assert.deepEqual(result.positions[0].tasks,[{id:'A',label:'Demo',status:'blocked',primary,others:[other]}])
  assert.deepEqual(view.positions[0].tasks,[])
  for(const change of [{project:'Q'},{role:'QA'},{seat:other},{status:'done'},{primary:seat},
      {primary:{...primary,instance:null}},{others:[primary]},{others:[{...primary,instance:'c'.repeat(32),sessionId:'y'}]}]){
    assert.deepEqual(api.sessionTree(view,[{...link,...change}]),view)
  }
  assert.deepEqual(api.sessionTree(result,[link]),result)
  assert.deepEqual(api.sessionTree(view,[link,{...link,id:'B'}]),view)
  assert.deepEqual(api.sessionTree(view,[link,{...link,version:8}]),view)
})

test('navigation drops expired, partial or withdrawn links on the next read',()=>{
  const api=tasks()
  const snapshot={complete:true,validUntil:Date.now()+5000,links:[link]}
  const stop=api.registerLinks(()=>snapshot)
  assert.throws(()=>api.registerLinks(()=>snapshot))
  assert.equal(api.navigation(view).positions[0].tasks.length,1)
  snapshot.complete=false
  assert.deepEqual(api.navigation(view),view)
  snapshot.complete=true
  snapshot.validUntil=0
  assert.deepEqual(api.navigation(view),view)
  snapshot.validUntil=Date.now()+5000
  stop()
  assert.deepEqual(api.navigation(view),view)
})

test('a company-backed link must still match the current original, subscription and execution session',()=>{
  const api=tasks()
  const card={id:'A',project:'P',role:'Dev',version:7,status:'blocked',...primary}
  const sub={companyId:'C',templateVersion:1,cardId:'A',project:'P',version:7,status:'blocked',epoch:2}
  const company={snapshot:()=>[card],registry:()=>({complete:true,subscriptions:[sub]})}
  const linkWithEpoch={...link,stageEpoch:2}
  const stop=api.registerCompanyLinks(company,()=>({complete:true,validUntil:Date.now()+5000,links:[linkWithEpoch]}))
  assert.equal(api.navigation(view).positions[0].tasks.length,1)
  sub.epoch++
  assert.deepEqual(api.navigation(view),view)
  sub.epoch--
  card.sessionId='changed'
  assert.deepEqual(api.navigation(view),view)
  card.sessionId=primary.sessionId
  card.version++
  assert.deepEqual(api.navigation(view),view)
  stop()
})

test('dynamic links cannot move an already bound static task to another post',()=>{
  const prior=structuredClone(view)
  prior.positions.push({id:'Explicit',label:'Other',primary:{...seat,sessionId:'office'},
    tasks:[{id:'A',primary:{...seat,sessionId:'already-bound'}}]})
  assert.deepEqual(tasks().sessionTree(prior,[link]),prior)
})
