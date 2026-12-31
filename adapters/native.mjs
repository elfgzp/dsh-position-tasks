// Optional server-side projection for Company hosts with a local SQLite inbox.
// No issuer, second scheduler, mutation of native tables, or model calls.
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { lstatSync,realpathSync,openSync,readSync,closeSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { isDeepStrictEqual as same } from 'node:util'

const idOf=(project,role)=>createHash('sha256').update(JSON.stringify([project,role])).digest('hex')
const valid=x=>typeof x==='string'&&x.trim()===x&&x.length>0
const stages=new Set(['pending','todo','blocked','in_progress','review'])
const facts=new Set(['accepted','tool.result','stopped','unobserved'])

function open(path){
  const file=lstatSync(path)
  if (!isAbsolute(path)||realpathSync(path)!==path||!file.isFile()||file.nlink!==1||
      file.mode&0o022||process.getuid&&file.uid!==process.getuid()) throw Error('Untrusted inbox')
  for(const suffix of ['-wal','-shm','-journal']){
    if(lstatSync(path+suffix,{throwIfNoEntry:false}))throw Error('Active journal')
  }
  const fd=openSync(path,'r'),header=Buffer.alloc(20)
  try{
    if(readSync(fd,header,0,20,0)!==20||header[18]!==1||header[19]!==1)throw Error('Unsupported journal')
  }finally{closeSync(fd)}
  const db=new DatabaseSync(path,{readOnly:true})
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=50; BEGIN')
    return db
  } catch(e){db.close();throw e}
}

// Receipts are observations only. Never infer acceptance from a terminal turn
// or consume a receipt belonging to a different version, operation or writer.
function readFacts(db,card,control){
  const attempts=db.prepare('SELECT id,state FROM attempts WHERE json_extract(state,\'$.cardId\')=? AND json_extract(state,\'$.version\')=? LIMIT 2').all(card.id,card.version)
  if(attempts.length!==1)return []
  const {id,state}=attempts[0], a=JSON.parse(state)
  if(a.operationId!==id||a.deviceId!==card.deviceId||a.sessionId!==card.sessionId||
     !Number.isSafeInteger(a.epoch)||a.epoch<1||!Number.isSafeInteger(a.sequence)||a.sequence<1||a.sequence>1024)return []
  const rows=db.prepare('SELECT sequence,fact FROM receipts WHERE id=? AND epoch=? ORDER BY sequence LIMIT 1025').all(id,a.epoch)
  if(rows.length!==a.sequence)return []
  const result=[]
  let stateNow=control.bindAttempt(null,a)
  for(const {sequence,fact} of rows){
    const data=JSON.parse(fact)
    if(!Array.isArray(data)||![5,8].includes(data.length)||sequence!==result.length+1||!facts.has(data[0]))return []
    const [type,evidenceRef,activeUntil,writerStopped,reconciled,turn,startSeq,toolSeq]=data.map(x=>x??undefined)
    const next=control.reduceReceipt(stateNow,{...a,sequence,type,evidenceRef,activeUntil,writerStopped,reconciled,turn,startSeq,toolSeq})
    if(next===stateNow||next.sequence!==sequence)return []
    result.push({sequence,type})
    stateNow=next
  }
  return result
}

export function attachNative({api,host,path,readView,placed,control}){
  let closed=false
  function sample(query){
    if(closed)return null
    let db
    try{
      const device=host.roleDevice(), demand=host.demand()
      const deviceReady=valid(device?.deviceId)&&/^[a-f0-9]{64}$/.test(device.release)&&device.release===demand?.release
      if(!Array.isArray(demand?.rows)||demand.rows.length>10000)return null
      const byId=new Map(demand.rows.map(r=>[r.id,r]))
      const view=readView(),posts=new Map(view.positions.map(p=>[p.id,p]))
      if(byId.size!==demand.rows.length||view.schema!==1||posts.size!==view.positions.length)return null
      db=open(path)
      const spec=JSON.parse(db.prepare('SELECT spec FROM company_definition WHERE slot=1').get().spec)
      if(!Array.isArray(spec)||spec.length!==4||spec[0]!=='native'||!Array.isArray(spec[2])||spec[3]!==false)return null
      const rows=db.prepare(`SELECT c.id,c.version,c.card,s.epoch,s.subscription
        FROM inbox_cards c JOIN company_stages s ON c.id=s.id
        WHERE s.subscription IS NOT NULL LIMIT 10001`).all()
      if(rows.length>10000||new Set(rows.map(r=>r.id)).size!==rows.length)return null
      // When the host withholds the role device, health may still count its
      // subscriptions. Do not project a single seat, title or receipt.
      if(!deviceReady)return {deviceReady:false,total:rows.length,tracked:byId.size,links:[],cards:[],subscriptions:[],receipts:[]}
      const links=[],cards=[],subscriptions=[]
      let receipts=[]
      for(const {id,version,card,epoch,subscription} of rows){
        const row=byId.get(id)
        if(!row)continue
        const c=JSON.parse(card), s=JSON.parse(subscription)
        const {project,role,status,workspaceId,sessionId}=c
        if(![project,role,workspaceId,sessionId,id].every(valid)||!stages.has(status)||
          c.paused||c.reviewOnly||c.deviceId!==device.deviceId||c.id!==id||row.version!==version||
          !Number.isSafeInteger(version)||version<1||!Number.isSafeInteger(epoch)||epoch<1||
          !['project','role','status'].every(k=>row[k]===c[k])||s.cardId!==id||s.epoch!==epoch||
          s.companyId!==spec[0]||s.templateVersion!==spec[1]||!spec[2].includes(project)||
          s.key!==JSON.stringify([s.companyId,s.templateVersion,project,id,status,version])||
          !valid(s.companyId)||!Number.isSafeInteger(s.templateVersion)||s.templateVersion<1||
          s.version!==version||s.status!==status||s.project!==project)continue
        const seat=posts.get(idOf(project,role))?.primary
        if(seat?.deviceId!=='local'||seat.sessionId===sessionId||
           placed(seat.workspaceId,seat.sessionId)!==true||placed(workspaceId,sessionId)!==true)continue
        const primary={deviceId:'local',workspaceId,sessionId}
        cards.push({id,version,status,project,role,...primary})
        subscriptions.push(s)
        links.push({id,version,status,project,role,seat,primary,stageEpoch:epoch,label:c.title})
        if(query&&same(query,[project,id,version]))receipts=readFacts(db,{...c,version},control)
      }
      if(closed||!same(device,host.roleDevice())||!same(demand,host.demand()))return null
      return {deviceReady:true,total:rows.length,links,cards,subscriptions,receipts,tracked:byId.size}
    }catch{return null}finally{db?.close()}
  }
  // The callbacks run synchronously in registerCompanyLinks. Each navigation
  // replaces the entire projection, including on failure.
  let current
  const detach=api.registerCompanyLinks({
    snapshot:()=>current?.cards??[],
    registry:()=>({complete:current?.deviceReady===true,subscriptions:current?.subscriptions??[]})
  },()=>{
    current=sample()
    return current?.deviceReady&&{complete:true,validUntil:Date.now()+1000,links:current.links}
  })
  return Object.freeze({
    health(){
      const s=sample()
      return s?{sourceRead:true,deviceReady:s.deviceReady,subscriptions:s.total,tracked:s.tracked,linked:s.links.length}:{sourceRead:false,deviceReady:false}
    },
    receipts:(project,id,version)=>sample([project,id,version])?.receipts??[],
    close(){closed=true;current=null;detach()}
  })
}
