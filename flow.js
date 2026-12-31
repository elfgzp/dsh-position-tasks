import { isDeepStrictEqual as same } from 'node:util'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { nextStep, wait, independent } from './steps.js'

const text = s => typeof s === 'string' && s.trim() === s && s.length > 0 && s.length <= 160 && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(s)
const validRelease = s => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s)
const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex')
const key = (project,id,version) => JSON.stringify([project,id,version])
const stages = new Set(['pending','todo','blocked','review','in_progress'])
const flags = ['busy','paused','resolved','delivered','reviewed']
const empty = () => ({release:null,rows:[]})

function organization(projects) {
  const teams=new Map()
  for (const team of structuredClone(projects)) {
    const {project,manager,leader,reportsTo={}}=team
    if (teams.has(project) || ![project,manager,leader].every(text) || manager===leader)
      throw Error('Invalid or duplicate project')
    const parents=new Map(Object.entries(reportsTo))
    if (parents.has(leader) || parents.has(manager) && parents.get(manager)!==leader)
      throw Error('Invalid project management chain')
    for (const [child,parent] of parents) {
      if (!text(child) || !text(parent)) throw Error('Invalid supervisor')
      const visited=new Set()
      for (let p=child; parents.has(p); p=parents.get(p)) {
        if (visited.has(p)) throw Error('Reporting cycle')
        visited.add(p)
      }
    }
    const assignments=['manager','leader','product','quality','advisor','device','budget'].map(k=>team[k])
    if (assignments.some(name=>name!=null && !text(name))) throw Error('Invalid position')
    const reporting=[...parents].sort(([a],[b])=>a<b ? -1 : a>b ? 1 : 0)
    teams.set(project,{...team,parents,policy:digest([project,assignments,reporting])})
  }
  return teams
}

function validCard(c) {
  return text(c.project) && Number.isSafeInteger(c.version) && c.version>0 &&
    (c.origin===undefined || c.origin==='original') && (c.role==null || text(c.role)) &&
    (c.priority===undefined || Number.isSafeInteger(c.priority)) &&
    (c.retryAt===null || Number.isSafeInteger(c.retryAt) && c.retryAt>=0) &&
    typeof c.active==='boolean' && typeof c.needsOwner==='boolean' &&
    flags.every(f=>c[f]===undefined || typeof c[f]==='boolean')
}

// Persist follow-up outcomes only. There is no duplicate company card store.
function journal(path) {
  if (typeof path!=='string' || !path.trim()) throw Error('Expected a private journal path')
  const {DatabaseSync}=createRequire(import.meta.url)('node:sqlite')
  const db=new DatabaseSync(path)
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS position_reports (
      card TEXT NOT NULL, stage TEXT NOT NULL, seq INTEGER NOT NULL, action TEXT NOT NULL UNIQUE,
      proof TEXT NOT NULL, entry TEXT NOT NULL, PRIMARY KEY(card,stage,seq)
    ) STRICT`)
    const list=db.prepare('SELECT entry FROM position_reports WHERE card=? AND stage=? ORDER BY seq')
    const all=db.prepare('SELECT entry FROM position_reports WHERE card=? ORDER BY rowid')
    const recorded=db.prepare('SELECT proof FROM position_reports WHERE action=?')
    const insert=db.prepare('INSERT OR IGNORE INTO position_reports VALUES(?,?,?,?,?,?)')
    return {
      log:(card,stage)=>list.all(card,stage).map(r=>JSON.parse(r.entry)),
      history:(...args)=>all.all(key(...args)).map(r=>JSON.parse(r.entry)),
      proof:action=>recorded.get(action)?.proof,
      append:(card,stage,seq,action,proof,entry)=>
        insert.run(card,stage,seq,action,proof,JSON.stringify(entry)).changes===1,
      close:()=>db.close()
    }
  } catch (error) { db.close(); throw error }
}

export function openFlow(positions,{source,projects,path}) {
  const teams=organization(projects)
  const store=journal(path)
  const listeners=new Set()
  const issued=new Map()
  let closed=false
  function changed() {
    for (const fn of [...listeners]) {
      try { Promise.resolve(fn()).catch(()=>{}) } catch {}
    }
  }
  let off
  try { off=source.onUpdate(changed) } catch (error) {store.close();throw error}

  function read() {
    if (closed) return empty()
    const {complete,mode,release,cards,paused}=source.read()
    if (complete!==true || mode!=='native' || paused || !validRelease(release) ||
        !Array.isArray(cards) || cards.length>10000) return empty()
    const directory=positions.directory().map(p=>p.role)
    const registered=new Set(directory)
    if (registered.size!==directory.length || !directory.every(text)) return empty()
    const seen=new Set(), rows=[]
    const now=Date.now()
    for (const card of cards) {
      if (!text(card?.id) || seen.has(card.id)) return empty()
      seen.add(card.id)
      const {id,project,version,status,role=null,priority=0}=card
      const team=teams.get(project)
      if (!team || !stages.has(status) || !validCard(card)) continue
      // The company can change stage on an execution receipt without a new source revision.
      const stage=digest([release,team.policy,card.companyId,card.templateVersion,status,role,card.owner,card.blockedBy,card.stageEpoch,
        card.delivered,card.resolved,card.sessionId,card.deviceId,card.workspaceId])
      const log=store.log(key(project,id,version),stage)
      let next=nextStep(team,card,log,now)
      if (next.reviewRole!==null && !registered.has(next.reviewRole)) next=wait('unregistered')
      const seq=log.length
      const actionId=digest([release,project,id,version,stage,next,seq])
      const execution=card.sessionId ? digest([card.deviceId,card.sessionId]) : null
      rows.push({id,project,version,status,role,priority,release,...next,actionId,stage,seq,execution,
        blockedBy:card.blockedBy ?? null})
    }
    return {release,rows}
  }
  function current() {
    try {
      const snapshot=read()
      if (issued.size) {
        const live=new Set(snapshot.rows.map(row=>row.id))
        for (const id of issued.keys()) if (!live.has(id)) issued.delete(id)
      }
      return snapshot
    } catch {return empty()}
  }
  function demand() {
    const {release,rows}=current()
    return {release,rows:rows.filter(r=>r.reviewRole)}
  }
  async function resolve(project,role,reportedAction) {
    const before=demand()
    if (!before.rows.some(r=>r.project===project && r.reviewRole===role)) return null
    let seat
    try {seat=await positions.resolve(project,role)} catch {return null}
    if (!seat || seat.project!==project || seat.role!==role || seat.release!==before.release ||
        seat.handoffVersion!==undefined || ![seat.sessionId,seat.workspaceId,seat.deviceId].every(text)) return null
    const head=before.rows.find(r=>r.id===seat.id && r.version===seat.version &&
      r.status===seat.status && r.project===project && r.reviewRole===role)
    if (!head) return null
    // A higher priority card can lead the same desk after an offer. For a
    // report, use that verification only to confirm the seat. The card and
    // proof must still match the original, previously issued action.
    const row=reportedAction ? before.rows.find(r=>r.actionId===reportedAction &&
      r.project===project && r.reviewRole===role) : head
    if (!row || !demand().rows.some(item=>same(item,row))) return null
    const {deviceId,workspaceId,sessionId}=seat
    if (independent(row.step,row.blockedBy) && row.execution &&
        [digest([deviceId,sessionId]),digest([null,sessionId])].includes(row.execution)) return null
    const log=store.log(key(project,row.id,row.version),row.stage)
    if (log.length!==row.seq) return null
    return {...row,deviceId,workspaceId,sessionId,previous:log.at(-1)??null}
  }
  async function offer(project,role) {
    const ticket=await resolve(project,role)
    if (!ticket || closed) return null
    issued.set(ticket.id,ticket)
    return structuredClone(ticket)
  }
  async function report(input,reportData) {
    let ticket,result
    try {
      ticket=structuredClone(input)
      result=structuredClone(reportData)
    } catch {return 'rejected'}
    if (closed || !validRelease(ticket?.actionId) || !text(result?.evidenceRef) || !text(result.outcome))
      return 'rejected'
    const {id,project,version,reviewRole,step,actionId,stage,seq,deviceId,workspaceId,sessionId}=ticket
    const {outcome,evidenceRef}=result
    const proof=digest([actionId,deviceId,workspaceId,sessionId,outcome,evidenceRef])
    const prior=store.proof(actionId)
    if (prior) return prior===proof?'duplicate':'conflict'
    const card=key(project,id,version)
    if (!issued.has(id) || !same(ticket,issued.get(id)) || !ticket.outcomes.includes(outcome)) return 'rejected'
    const fresh=await resolve(project,reviewRole,actionId)
    if (closed) return 'stale'
    const concurrent=store.proof(actionId)
    if (concurrent) return concurrent===proof?'duplicate':'conflict'
    if (!same(fresh,ticket) || !same(ticket,issued.get(id))) return 'stale'
    try {
      const verified=source.verifyReport(structuredClone(ticket),result)
      if (verified?.then) void Promise.resolve(verified).catch(()=>{})
      if (verified!==true) return 'rejected'
    } catch {return 'rejected'}
    if (!same(ticket,issued.get(id)) || !demand().rows.some(row=>row.actionId===actionId)) return 'stale'
    const entry={step,reviewRole,outcome,evidenceRef,actionId}
    if (!store.append(card,stage,seq,actionId,proof,entry)) return 'conflict'
    issued.delete(id)
    changed()
    return 'recorded'
  }
  function close() {
    if (closed) return
    closed=true
    listeners.clear()
    issued.clear()
    try {off()} finally {store.close()}
  }
  return Object.freeze({refresh:changed,snapshot:()=>current().rows,demand,offer,report,history:store.history,close,
    onUpdate(fn) {listeners.add(fn);return ()=>listeners.delete(fn)}
  })
}
