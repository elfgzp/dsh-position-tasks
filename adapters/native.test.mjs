import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { navigationService } from '../navigation.js'
import { attachNative } from './native.mjs'

const control=process.env.COMPANY_DIR
  ? await import(join(process.env.COMPANY_DIR,'packages/control/index.js'))
  : {bindAttempt:()=>({sequence:0}),reduceReceipt:(s,e)=>
      e.sequence===s.sequence+1&&e.type===(s.sequence?'tool.result':'accepted')?e:s}
const card={id:'T',project:'P',role:'Dev',deviceId:'host',sessionId:'run',workspaceId:'ws',status:'blocked',title:'task'}
const role={deviceId:'local',workspaceId:'room',sessionId:'seat'}
const seatId=createHash('sha256').update(JSON.stringify(['P','Dev'])).digest('hex')
const view={schema:1,positions:[{id:seatId,label:'Dev',primary:role,tasks:[]}]}
function fixture(t){
  const tmp=mkdtempSync(join(tmpdir(),'pos-'))
  const path=join(realpathSync(tmp),'source.db'),db=new DatabaseSync(path)
  t.after(()=>{ db.close();rmSync(tmp,{recursive:true}) })
  db.exec(`
    CREATE TABLE company_definition(slot INTEGER PRIMARY KEY, spec TEXT);
    INSERT INTO company_definition VALUES(1,'["native",1,["P"],false]');
    CREATE TABLE inbox_cards(id TEXT PRIMARY KEY, version INTEGER, card TEXT);
    CREATE TABLE company_stages(id TEXT PRIMARY KEY, epoch INTEGER, subscription TEXT);
    CREATE TABLE attempts(id TEXT PRIMARY KEY, state TEXT);
    CREATE TABLE receipts(id TEXT,epoch INTEGER,sequence INTEGER,fact TEXT);
  `)
  db.prepare('INSERT INTO inbox_cards VALUES(?,1,?)').run('T',JSON.stringify(card))
  db.prepare('INSERT INTO company_stages VALUES(?,4,?)').run('T',JSON.stringify({companyId:'native',key:JSON.stringify(['native',1,'P','T','blocked',1]),templateVersion:1,epoch:4,version:1,project:'P',cardId:'T',status:'blocked'}))
  db.prepare('INSERT INTO attempts VALUES(?,?)').run('op',JSON.stringify({operationId:'op',cardId:'T',version:1,epoch:2,sessionId:'run',deviceId:'host',sequence:2,runId:'run1',phase:'active',turn:3,startSeq:4,toolSeq:5}))
  db.prepare('INSERT INTO receipts VALUES(?,2,1,?)').run('op',JSON.stringify(['accepted',null,null,null,null]))
  db.prepare('INSERT INTO receipts VALUES(?,2,2,?)').run('op',JSON.stringify(['tool.result','private-reference',1234567,null,null,3,4,5]))
  const api=navigationService()
  const host={roleDevice:()=>({deviceId:'host',release:'a'.repeat(64)}),demand:()=>({release:'a'.repeat(64),rows:[{id:'T',project:'P',role:'Dev',status:'blocked',version:1}]})}
  const opts={control,api,host,path,readView:()=>view,placed:(ws,sid)=>ws==='room'&&sid==='seat'||ws==='ws'&&sid==='run'}
  const service=attachNative(opts)
  return {db,service,api,host}
}
test('native source joins host demand, current subscription and local execution, reports facts without payload',t=>{
  const {service,api,db}=fixture(t)
  const task=api.navigation(view).positions[0].tasks[0]
  assert.equal(task.id,'T')
  assert.deepEqual(task.primary,{deviceId:'local',workspaceId:'ws',sessionId:'run'})
  assert.deepEqual(service.receipts('P','T',1),[{type:'accepted',sequence:1},{type:'tool.result',sequence:2}])
  db.exec('UPDATE attempts SET state=json_set(state,\'$.sessionId\',\'other\')')
  assert.deepEqual(service.receipts('P','T',1),[])
  db.exec('UPDATE company_stages SET subscription=NULL')
  assert.deepEqual(api.navigation(view),view)
  service.close()
})
test('unverified binding or release, stale stage and disposal never publish a link', t=>{
  const {db,service,api,host}=fixture(t)
  const prev=host.roleDevice
  host.roleDevice=()=>null
  assert.deepEqual(service.health(),{sourceRead:true,deviceReady:false,subscriptions:1,tracked:1,linked:0})
  assert.deepEqual(service.receipts('P','T',1),[])
  assert.deepEqual(api.navigation(view),view)
  host.roleDevice=prev
  for(const sql of ["UPDATE company_stages SET epoch=5","UPDATE inbox_cards SET card=json_set(card,'$.workspaceId','other')","UPDATE inbox_cards SET version=2","UPDATE inbox_cards SET card=json_set(card,'$.role',null)"]){
    db.exec(sql)
    assert.deepEqual(api.navigation(view),view)
    assert.deepEqual(service.receipts('P','T',1),[])
    db.exec('UPDATE company_stages SET epoch=4')
    db.prepare('UPDATE inbox_cards SET version=1,card=?').run(JSON.stringify(card))
  }
  service.close()
  assert.deepEqual(api.navigation(view),view)
  assert.deepEqual(service.receipts('P','T',1),[])
})

test('suspended or unrelated native project and stale subscription key are ignored',t=>{
  const {db,service,api}=fixture(t)
  for(const spec of [['native',1,['P'],true],['native',2,['P'],false],['native',1,['Q'],false],['old',1,['P'],false]]){
    db.prepare('UPDATE company_definition SET spec=?').run(JSON.stringify(spec))
    assert.deepEqual(api.navigation(view),view)
  }
  db.prepare('UPDATE company_definition SET spec=?').run(JSON.stringify(['native',1,['P'],false]))
  db.exec("UPDATE company_stages SET subscription=json_set(subscription,'$.key','old')")
  assert.deepEqual(service.receipts('P','T',1),[])
  assert.deepEqual(api.navigation(view),view)
  service.close()
})
test('malformed or out of order facts and WAL mode fail closed',t=>{
  const {db,service,api}=fixture(t)
  for(const fact of [['accepted'],['tool.result','x',1234,null,null]]){
    db.prepare('UPDATE receipts SET fact=? WHERE sequence=1').run(JSON.stringify(fact))
    assert.deepEqual(service.receipts('P','T',1),[])
  }
  db.exec('PRAGMA journal_mode=WAL')
  assert.deepEqual(api.navigation(view),view)
  service.close()
})
