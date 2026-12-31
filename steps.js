// Steps request reviews only. The original source owns execution, delegation
// and acceptance. A role cannot change these by reporting a result.
const ask = (step, reviewRole, ...outcomes) => ({step,reviewRole,outcomes})
export const wait = step => ({step,reviewRole:null,outcomes:[]})
const specialists = new Map([
  ['budget','budget'], ['device','device'], ['dependency','manager'],
  ['advisor','advisor'], ['reviewer','quality']
])
const reviews = ['quality','product','manager','leader']

function initial(team,card) {
  const {role,status,blockedBy}=card
  if (status==='pending') return ask('clarify',team.product,'submitted')
  if (!role) return ask('assign',team.manager,'proposed')
  if (blockedBy==='evidence') return ask('correct',role,'submitted')
  if (card.resolved===true) return ask('recheck',team.manager,'ready','escalate')
  if (status==='blocked' || blockedBy) {
    const post=blockedBy==null ? 'manager' : specialists.get(blockedBy)
    return post ? ask('assist',team[post],'resolved','unresolved') : wait('unknown-blocker')
  }
  if (status==='review' || card.delivered===true) {
    if (card.delivered!==true) return ask('correct',role,'submitted')
    return ask('quality',team.quality,'pass','reject')
  }
  return ask('prepare',role,'noted')
}

function follow(team,card,log) {
  const last=log.at(-1)
  if (!last) return initial(team,card)
  const {step,outcome,reviewRole}=last
  const review=reviews.indexOf(step)
  if (review!==-1) {
    if (outcome==='reject') return ask('correct',card.role,'submitted')
    const next=reviews[review+1]
    return next ? ask(next,team[next],'pass','reject') : wait('await-acceptance')
  }
  if (outcome==='decision-required') return wait('await-decision')
  if (step==='assist' || step==='report' || step==='escalate' || outcome==='escalate') {
    // Consult the execution role's line manager, not the specialist's.
    const from=step==='assist' && reviewRole!==team.manager && reviewRole!==team.parents.get(card.role)
      ? card.role : reviewRole
    const supervisor=team.parents.get(from) ?? team.manager
    if (outcome==='unresolved' || outcome==='escalate') {
      if (from===team.leader) return wait('await-decision')
      if (from===team.manager || supervisor===team.leader)
        return ask('decide',team.leader,'resolved','decision-required')
      return ask('escalate',supervisor,'resolved','escalate')
    }
    if (from!==team.manager && supervisor!==team.manager)
      return ask('report',supervisor,'forward')
    return ask('recheck',team.manager,'ready','escalate')
  }
  if (step==='decide') return ask('recheck',team.manager,'ready')
  if (step==='recheck') return ask('return',card.role,'noted')
  return wait('await-source')
}

export function independent(step,blockedBy) {
  return step==='quality' || step==='product' || step==='assist' && blockedBy==='reviewer'
}

export function nextStep(team, card, log, now) {
  if (card.paused || card.busy || card.active) return wait('occupied')
  if (card.needsOwner || card.blockedBy==='owner') return wait('await-decision')
  if (card.retryAt>now) return wait('backoff')
  if (card.status==='in_progress') return wait('observe')
  const next=follow(team,card,log)
  if (independent(next.step,card.blockedBy) && next.reviewRole===card.role)
    return wait('independent-review-required')
  return next
}
