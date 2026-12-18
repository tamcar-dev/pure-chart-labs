import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const html = readFileSync(join(here, '..', 'index.html'), 'utf8')
const timeframePairs = [
  ['30s', 30_000], ['1m', 60_000], ['2m', 120_000], ['3m', 180_000],
  ['5m', 300_000], ['10m', 600_000], ['15m', 900_000], ['30m', 1_800_000],
  ['1H', 3_600_000], ['2H', 7_200_000], ['4H', 14_400_000],
  ['6H', 21_600_000], ['8H', 28_800_000], ['12H', 43_200_000],
  ['1D', 86_400_000], ['1W', 604_800_000], ['1M', 2_592_000_000],
  ['1.75D', 151_200_000],
]

function createContext() {
  const sandbox = {
    TIMEFRAMES: timeframePairs.map(([label, ms]) => ({ label, ms })),
    CUSTOM_TFS: [],
    HistDB: { get: async () => null, put: async () => undefined },
    setTimeout: () => 1,
    clearTimeout() {},
  }
  sandbox.getTimeframe = (label) => sandbox.TIMEFRAMES.find((tf) => tf.label === label)
    || sandbox.CUSTOM_TFS.find((tf) => tf.label === label)
    || sandbox.TIMEFRAMES[1]
  sandbox.allTimeframes = () => sandbox.TIMEFRAMES.concat(sandbox.CUSTOM_TFS)
  sandbox.isValidCandle = (c) => !!c && Number.isFinite(c.timestamp) && c.timestamp > 0
    && [c.open, c.high, c.low, c.close].every(Number.isFinite)
    && c.high >= Math.max(c.open, c.close, c.low)
    && c.low <= Math.min(c.open, c.close, c.high)
  sandbox.anchorMs = (timestamp, ms) => Math.floor(timestamp / ms) * ms
  sandbox.weekAnchor = (timestamp) => {
    const date = new Date(timestamp)
    const day = date.getUTCDay()
    date.setUTCDate(date.getUTCDate() - (day === 0 ? 6 : day - 1))
    date.setUTCHours(0, 0, 0, 0)
    return date.getTime()
  }
  sandbox.monthAnchor = (timestamp) => Date.UTC(new Date(timestamp).getUTCFullYear(), new Date(timestamp).getUTCMonth(), 1)
  sandbox.yearAnchor = (timestamp) => Date.UTC(new Date(timestamp).getUTCFullYear(), 0, 1)
  sandbox.getAnchor = (timestamp, tf) => tf.label === '1W' ? sandbox.weekAnchor(timestamp)
    : tf.label === '1M' ? sandbox.monthAnchor(timestamp)
      : tf.label === '1Y' ? sandbox.yearAnchor(timestamp)
        : sandbox.anchorMs(timestamp, tf.ms)
  sandbox.aggregateByMs = (candles, tf) => {
    const buckets = new Map()
    for (const candle of candles || []) {
      const timestamp = sandbox.getAnchor(candle.timestamp, tf)
      const bucket = buckets.get(timestamp)
      if (!bucket) buckets.set(timestamp, { timestamp, open: candle.open, high: candle.high, low: candle.low, close: candle.close })
      else {
        bucket.high = Math.max(bucket.high, candle.high)
        bucket.low = Math.min(bucket.low, candle.low)
        bucket.close = candle.close
      }
    }
    return [...buckets.values()].sort((a, b) => a.timestamp - b.timestamp)
  }
  sandbox.ticksToCandles = (ticks, seconds) => {
    const buckets = new Map()
    const ms = seconds * 1000
    for (const tick of ticks || []) {
      const timestamp = Math.floor(tick.timestamp / ms) * ms
      const candle = buckets.get(timestamp)
      if (!candle) buckets.set(timestamp, { timestamp, open: tick.price, high: tick.price, low: tick.price, close: tick.price })
      else {
        candle.high = Math.max(candle.high, tick.price)
        candle.low = Math.min(candle.low, tick.price)
        candle.close = tick.price
      }
    }
    return [...buckets.values()].sort((a, b) => a.timestamp - b.timestamp)
  }

  const start = html.indexOf('const HIST_LAYER_CAP =')
  const end = html.indexOf('/* =====================================================================\n   ChartCanvas', start)
  assert.notEqual(start, -1, 'HistStore source marker should exist')
  assert.notEqual(end, -1, 'HistStore end marker should exist')
  const storeSource = html.slice(start, end) + '\n;globalThis.HistStore = HistStore;'
  vm.runInNewContext(storeSource, sandbox)

  const sourceStart = html.indexOf('const NATIVE_GRANULARITY = {')
  const targetStart = html.indexOf('function sourceForTarget(targetLabel) {', sourceStart)
  const sourceEnd = html.indexOf('\n}\n', targetStart) + 2
  assert.notEqual(sourceStart, -1, 'sourceForTarget source marker should exist')
  vm.runInNewContext(html.slice(sourceStart, sourceEnd) + '\n;globalThis.sourceForTarget = sourceForTarget;', sandbox)
  return sandbox
}

test('history routing uses only supported native intervals and valid divisor layers', () => {
  const context = createContext()
  const store = new context.HistStore('R_75')
  const supported = [60, 120, 180, 300, 600, 900, 1800, 3600, 7200, 14400, 28800, 86400]
  for (const [label, ms] of timeframePairs) {
    const source = context.sourceForTarget(label)
    const layerName = store.historyLayerName(context.getTimeframe(label))
    if (ms < 60_000) continue
    const targetSeconds = ms / 1000
    const expected = label === '1W' || label === '1M' || (ms > 86_400_000 && ms % 86_400_000 === 0)
      ? 86_400
      : Math.max(...supported.filter((seconds) => seconds <= targetSeconds && targetSeconds % seconds === 0))
    assert.ok(supported.includes(source.granularity), `${label} must request a documented granularity`)
    assert.equal(source.granularity, expected, `${label} should use the largest supported divisor`)
    assert.equal(source.native, source.granularity === targetSeconds, `${label} native flag should match its source interval`)
    assert.equal(store.granularityForLayer(layerName), expected, `${label} should reuse the matching persistent cache layer`)
    store.mergeLayer(layerName, [0, 1, 2].map((i) => ({
      timestamp: (i + 1) * expected * 1000,
      open: 100, high: 101, low: 99, close: 100,
    })))
    assert.equal(store.layerFor(context.getTimeframe(label)).name, layerName, `${label} should derive from its routed layer`)
  }
})

test('native 15m candles are selected directly and survive persistence', () => {
  const context = createContext()
  const store = new context.HistStore('R_75')
  const start = Date.UTC(2026, 11, 18, 0, 0, 0)
  const rows = Array.from({ length: 4 }, (_, i) => ({
    timestamp: start + i * 900_000,
    open: 100 + i,
    high: 102 + i,
    low: 99 + i,
    close: 101 + i,
  }))

  assert.equal(store.historyLayerName(context.getTimeframe('15m')), 'g900')
  store.mergeLayer('g900', rows)
  store.markLayerFetched('g900')
  const selected = store.layerFor(context.getTimeframe('15m'))
  assert.equal(selected.name, 'g900')
  assert.equal(selected.gran, 900)
  assert.equal(store.deriveSeries(context.getTimeframe('15m')).candles.length, 4)

  const restored = new context.HistStore('R_75')
  restored.adopt(store.serialize())
  assert.equal(restored.getLayer('g900').length, 4)
  assert.equal(restored.layerFetchedAt.g900, store.layerFetchedAt.g900)
})

test('a live tick updates each cached native intraday layer', () => {
  const context = createContext()
  const store = new context.HistStore('R_75')
  const timestamp = Date.UTC(2026, 11, 18, 0, 0, 0)
  store.mergeLayer('g900', [{ timestamp, open: 100, high: 101, low: 99, close: 100 }])
  store.applyTick({ timestamp: timestamp + 60_000, price: 103 })
  const candle = store.getLayer('g900')[0]
  assert.equal(candle.timestamp, timestamp)
  assert.equal(candle.open, 100)
  assert.equal(candle.high, 103)
  assert.equal(candle.low, 99)
  assert.equal(candle.close, 103)
})
