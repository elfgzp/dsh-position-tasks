import { currentCards } from './company.js'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual as same } from 'node:util'

const valid = s => typeof s==='string' && s.trim()===s && s.length>0 && s.length<=256 &&
  !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(s)
const open = new Set(['pending','todo','blocked','in_progress','review'])
const positionId = (project,role) => createHash('sha256').update(JSON.stringify([project,role])).digest('hex')

// Merge only a complete, trusted navigation snapshot. Do not choose a winner
// on duplicate ownership, conflicting device instances or reused sessions.
export function sessionTree(view,links) {
  if (view?.schema!==1 || !Array.isArray(links) || !links.length || links.length>10000) return view
  const result=structuredClone(view)
  const sessions=new Set(), devices=new Map(), posts=new Map(), cards=new Set()
  function target({deviceId,workspaceId,sessionId,instance}) {
    if (![deviceId,workspaceId,sessionId].every(valid)) throw Error('Missing target')
    const key=JSON.stringify([deviceId,sessionId])
    if (sessions.has(key)) throw Error('Conflicting session')
    sessions.add(key)
    if (deviceId==='local' && instance===undefined) return {deviceId,workspaceId,sessionId}
    if (deviceId==='local' || typeof instance!=='string' || !/^[0-9a-f]{32}$/.test(instance) ||
        devices.has(deviceId) && devices.get(deviceId)!==instance) throw Error('Invalid instance')
    devices.set(deviceId,instance)
    return {deviceId,workspaceId,sessionId,instance}
  }
  try {
    for (const post of result.positions) {
      if (posts.has(post.id)) return view
      posts.set(post.id,post)
      target(post.primary)
      for (const task of post.tasks) {
        cards.add(task.id)
        target(task.primary)
        task.others?.forEach(target)
      }
    }
    for (const {project,role,seat,id,version,label,status,primary,others=[]} of links) {
      if (!open.has(status) || ![project,role,id].every(valid) ||
          !Number.isSafeInteger(version) || version<=0) continue
      if (cards.has(id)) return view
      cards.add(id)
      const post=posts.get(positionId(project,role))
      if (!post || !same(post.primary,seat)) continue
      if (post.tasks.length>=256 || !Array.isArray(others) || others.length>32) return view
      const task={id,status,primary:target(primary)}
      if (valid(label)) task.label=label
      if (others.length) task.others=others.map(target)
      post.tasks.push(task)
    }
    return result
  } catch {return view}
}

export function navigationService() {
  let provider
  function registerLinks(read) {
    if (provider || typeof read!=='function') throw Error('Expected a single verified link provider')
    const binding=provider={read}
    return ()=>{if (provider===binding) provider=undefined}
  }
  return {
    sessionTree,registerLinks,
    registerCompanyLinks(company,read) {
      return registerLinks(()=>{
        const data=read()
        if (data?.complete!==true || !Array.isArray(data.links) || data.links.length>10000) return null
        const cards=new Map(currentCards(company).map(card=>[card.id,card]))
        const links=data.links.filter(link=>{
          const card=cards.get(link.id)
          return card && !card.paused && !card.reviewOnly &&
            ['project','role','version','status','stageEpoch'].every(k=>link[k]===card[k]) &&
            ['sessionId','workspaceId','deviceId'].every(k=>card[k]===link.primary?.[k])
        })
        return {...data,links}
      })
    },
    navigation(view) {
      try {
        const binding=provider
        const data=binding?.read()
        if (binding!==provider || data?.complete!==true || !Number.isSafeInteger(data.validUntil) ||
            data.validUntil<=Date.now()) return view
        return sessionTree(view,data.links)
      } catch {return view}
    }
  }
}
