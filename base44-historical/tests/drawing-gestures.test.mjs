import test from 'node:test'
import assert from 'node:assert/strict'
import '../drawing-gestures.js'

const { isDoubleTap, drawingIdAt } = globalThis.PureChartGestureHelpers

test('double-tap detection accepts a nearby second tap inside the time window', () => {
  assert.equal(isDoubleTap({ x: 100, y: 80, time: 1000 }, 120, 80, 1299), true)
})

test('double-tap detection rejects missing, late, or distant taps', () => {
  const first = { x: 100, y: 80, time: 1000 }
  assert.equal(isDoubleTap(null, 100, 80, 1100), false)
  assert.equal(isDoubleTap(first, 100, 80, 1300), false)
  assert.equal(isDoubleTap(first, 124, 80, 1100), false)
})

test('drawing hit resolution prefers anchors, then edges, then bodies', () => {
  assert.equal(drawingIdAt({ drawingId: 'anchor' }, { drawingId: 'edge' }, 'body'), 'anchor')
  assert.equal(drawingIdAt(null, { drawingId: 'edge' }, 'body'), 'edge')
  assert.equal(drawingIdAt(null, null, 'body'), 'body')
  assert.equal(drawingIdAt(null, null, null), null)
})
