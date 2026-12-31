import test from 'node:test'
import assert from 'node:assert/strict'
import { taskView } from './index.js'

test('a fresh view follows the original cards and isolates people and projects',()=>{
  const api=taskView({version:1,assignment:({project,role,owner})=>role?[project,role,owner]:null})
  const card=Object.freeze({project:'P',role:'Dev',owner:'A',sessionId:'private',status:'todo'})
  const cards=[card,{...card,owner:'B'},{...card,project:'Q'},{...card,role:null},{...card,status:'done'}]
  assert.deepEqual(api.groups(cards),[[0,4],[1],[2]])
  assert.deepEqual(api.groups([]),[])
  assert.equal(api.move,undefined)
})

test('only a confirmed local parent and exact execution session link a task',()=>{
  const api=taskView({version:1,assignment:({project,role,owner})=>[project,role,owner]})
  const seat={deviceId:'D',project:'P',role:'Dev',sessionId:'parent'}
  const card={...seat,sessionId:'worker',owner:'A',status:'review'}
  const edge={parentSessionId:'parent',childSessionId:'worker',status:'ok',lastAssistantMessage:'private'}
  const query=(events,rows=[card])=>api.children(seat,rows,{deviceId:'D',events})
  assert.deepEqual(query([edge,edge]),[0])
  assert.deepEqual(query([edge,{...edge,parentSessionId:'other'}]),[])
  assert.deepEqual(query([edge],[{...card,project:'Q'},{...card,deviceId:'other'},{...card,role:'Test'}]),[])
  assert.deepEqual(query([], [{...card,parent:'parent'}]),[])
  assert.equal(card.status,'review')
})
