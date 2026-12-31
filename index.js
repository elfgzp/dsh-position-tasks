import { connect } from './company.js'
import { navigationService } from './navigation.js'
import { openFlow } from './flow.js'
import { openMemberFlow } from './member.js'

export const name = 'dsh-position-tasks'
export const inject = ['positions']
export const provide = 'positionTasks'

// Legacy groups and children return indices within the supplied snapshot.
export function taskView(positions) {
  if (positions?.version !== 1) throw Error('Expected positions v1')
  return Object.freeze({
    version: 1,
    ...navigationService(),
    openFlow: options => openFlow(positions, options),
    openMemberFlow: options => openMemberFlow(positions, options),
    connect: options => connect(positions, options),
    // The adapter supplies a verified seat and a single device's SDK snapshot.
    // A run ending is not a decision on the underlying company card.
    children(seat, cards, {deviceId,events}) {
      const valid = id => typeof id === 'string' && id.trim() && id.trim() === id
      if (!valid(deviceId) || seat.deviceId !== deviceId || !valid(seat.sessionId) ||
          !positions.assignment(seat) || !Array.isArray(events)) return []
      const parents = new Map()
      for (const event of events) {
        const child = event?.childSessionId
        if (!valid(child)) continue
        const parent = event.parentSessionId
        if (parents.has(child) && parents.get(child) !== parent) parents.set(child,null)
        else parents.set(child,parent)
      }
      return cards.flatMap((card,i) =>
        card.deviceId === deviceId && card.project === seat.project && card.role === seat.role &&
        card.sessionId !== seat.sessionId && parents.get(card.sessionId) === seat.sessionId ? [i] : [])
    },
    groups(cards) {
      const groups = new Map()
      cards.forEach((card,index) => {
        const assignment = positions.assignment(card)
        if (!assignment) return
        const key = JSON.stringify(assignment)
        if (!groups.has(key)) groups.set(key,[])
        groups.get(key).push(index)
      })
      return [...groups.values()]
    }
  })
}

export function apply(ctx) {
  const api = taskView(ctx.positions)
  ctx.effect(() => ctx.reflect.provide(provide,api))
}
