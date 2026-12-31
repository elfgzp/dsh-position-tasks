import { openFlow } from './flow.js'

const positive = n => Number.isSafeInteger(n) && n > 0

export function currentCards(company) {
  const cards=company.snapshot()
  const registry=company.registry()
  if (registry?.complete!==true) return []
  const subs=new Map(registry.subscriptions.map(s=>[s.cardId,s]))
  if (subs.size!==registry.subscriptions.length) return []
  const active=[]
  for (const card of cards) {
    const sub=subs.get(card.id)
    if (!sub || sub.project!==card.project || sub.version!==card.version ||
        sub.status!==card.status || !sub.companyId || !positive(sub.epoch) || !positive(sub.templateVersion)) continue
    active.push({...card,companyId:sub.companyId,templateVersion:sub.templateVersion,stageEpoch:sub.epoch})
  }
  if (new Set(active.map(c=>c.id)).size!==active.length) return []
  return active
}

// A host can include unassigned cards in its own demand. Fill only an
// exact vacancy; an occupied, suspended or handoff row is host-owned.
function vacant(row,card) {
  return row.reviewRole==null && row.handoffVersion==null && row.blockedBy!=='owner' &&
    !row.busy && !row.active && !row.paused && !row.needsOwner &&
    row.project===card.project && row.version===card.version && row.status===card.status &&
    (row.role??null)===(card.role??null) &&
    (row.blockedBy===undefined || row.blockedBy===card.blockedBy)
}

// Install this adapter at the original resources provider, before companyRoles
// loads. Never register a second issuer or infer a project grant from a seat.
export function connect(positions,{company,host,mode,projects,path,verifyReport}) {
  if (host?.version!==1 || ![host.roleDevice,host.demand,host.onUpdate,company?.snapshot,
    company?.registry,mode,verifyReport].every(fn=>typeof fn==='function')) throw Error('Incomplete company adapter')

  function read() {
    const {release,rows}=host.demand()
    if (mode()!=='native' || release!==host.roleDevice()?.release) return {}
    const existing=new Map(rows.map(row=>[row.id,row]))
    if (existing.size!==rows.length) return {}
    const active=currentCards(company).filter(c=>!existing.has(c.id) || vacant(existing.get(c.id),c))
    return {complete:true,mode:'native',release,cards:active}
  }
  const source={read,verifyReport,onUpdate:fn=>host.onUpdate(fn)}
  const flow=openFlow(positions,{source,projects,path})
  const resources=Object.freeze({
    version:1,
    // Roles scans asynchronously. A receipt followed immediately by a new
    // revision can arrive before its empty scan settles. Read the final state
    // once after this burst instead of stranding the new card until polling.
    onUpdate(fn) {
      let pending
      const stop=flow.onUpdate(()=>{
        if (!pending) pending=setImmediate(()=>{
          pending=undefined
          try {Promise.resolve(fn()).catch(()=>{})} catch {}
        })
      })
      return ()=>{stop(); clearImmediate(pending)}
    },
    roleDevice:()=>host.roleDevice(),
    attachRoleDesk:desk=>host.attachRoleDesk?.(desk),
    demand() {
      const extra=flow.demand()
      const base=host.demand()
      if (!extra.rows.length || base.release!==extra.release) return base
      const remaining=new Map(extra.rows.map(r=>[r.id,r]))
      const rows=base.rows.map(row=>{
        const candidate=remaining.get(row.id)
        remaining.delete(row.id)
        if (!candidate || !vacant(row,candidate)) return row
        return {...row,reviewRole:candidate.reviewRole,priority:row.priority??candidate.priority}
      })
      for (const row of remaining.values()) {
        if (rows.length>=10000) break
        rows.push(row)
      }
      return {...base,rows}
    }
  })
  return Object.freeze({...flow,resources})
}
