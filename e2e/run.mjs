import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'dist')
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }
const server = http.createServer((req, res) => {
  const file = path.join(ROOT, req.url === '/' ? 'index.html' : req.url.split('?')[0])
  if (!fs.existsSync(file)) { res.writeHead(404); return res.end() }
  res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' })
  fs.createReadStream(file).pipe(res)
})
await new Promise((resolve) => server.listen(4173, resolve))

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, args: ['--no-sandbox'] })
const results = []
let page, context

async function fresh() {
  if (context) await context.close()
  context = await browser.newContext({ viewport: { width: 1400, height: 900 } })
  page = await context.newPage()
  page.on('pageerror', (error) => results.push({ name: 'uncaught page error', ok: false, detail: error.message }))
  await page.goto('http://localhost:4173/')
  await page.waitForSelector('.canvas-chart__surface')
  await page.waitForFunction(() => Number(document.querySelector('.canvas-chart')?.dataset.candleCount || 0) >= 200)
  return page
}
const card = (i = 0) => page.locator('.chart-card').nth(i)
const canvas = (i = 0) => card(i).locator('[data-testid="chart-canvas"]')
const chartBox = async (i = 0) => canvas(i).boundingBox()
const at = async (fx, fy, i = 0) => { const b = await chartBox(i); return { x: b.x + b.width * fx, y: b.y + b.height * fy } }
const tool = (name) => page.locator(`.toolstrip button[aria-label="${name} drawing tool"]`)
const timeframe = (name, i = 0) => card(i).getByRole('button', { name, exact: true })
const storedDrawings = async () => page.evaluate(() => {
  const entry = Object.entries(localStorage).find(([key]) => key.startsWith('pcl-drawings:v3:'))
  return entry ? JSON.parse(entry[1]) : []
})
const clickAt = (point) => page.mouse.click(point.x, point.y)
async function drawTwoPoints(fx1 = .3, fy1 = .35, fx2 = .65, fy2 = .65, i = 0) {
  await clickAt(await at(fx1, fy1, i))
  await clickAt(await at(fx2, fy2, i))
  await page.waitForFunction(() => {
    const entry = Object.entries(localStorage).find(([key]) => key.startsWith('pcl-drawings:v3:'))
    return entry && JSON.parse(entry[1]).length > 0
  })
}
async function drawThreePoints(entry, stop, target) {
  await clickAt(await at(entry[0], entry[1]))
  await clickAt(await at(stop[0], stop[1]))
  await clickAt(await at(target[0], target[1]))
  await page.waitForFunction(() => {
    const entry = Object.entries(localStorage).find(([key]) => key.startsWith('pcl-drawings:v3:'))
    return entry && JSON.parse(entry[1]).length === 1
  })
}
async function test(name, fn) {
  try { await fn(); results.push({ name, ok: true }) }
  catch (error) { results.push({ name, ok: false, detail: error.message.split('\n').slice(0, 3).join(' | ') }) }
}
const expect = (condition, message) => { if (!condition) throw new Error(message) }

await test('canvas renders the fetched candle history and navigation controls', async () => {
  await fresh()
  expect(Number(await card().locator('.canvas-chart').getAttribute('data-candle-count')) >= 200, 'expected candles in canvas adapter')
  expect(await card().locator('.canvas-chart__nav-button').count() === 4, 'zoom/history controls are missing')
})

await test('market picker includes non-synthetic Deriv symbols grouped by category', async () => {
  await fresh()
  const select = card().locator('select[aria-label="Market"]')
  await page.waitForFunction(() => !!document.querySelector('select[aria-label="Market"] option[value="frxEURUSD"]'))
  const forex = select.locator('option[value="frxEURUSD"]')
  const group = await forex.evaluate((option) => option.parentElement.label)
  expect(group.startsWith('Forex · Major Pairs'), 'forex pair was not grouped under its market category')
  expect(await select.locator('option[value="frxXAUUSD"]').count() === 1, 'commodity symbol is missing from the picker')
  expect(await select.locator('option[value="R_75"]').count() === 1, 'synthetic symbol disappeared from the picker')
  const chart = card().locator('.canvas-chart')
  await page.waitForFunction(() => document.querySelector('.canvas-chart')?.dataset.priceDecimals === '4')
  await select.selectOption('frxEURUSD')
  await page.waitForFunction(() => document.querySelector('.canvas-chart')?.dataset.priceDecimals === '5')
  await select.selectOption('frxUSDJPY')
  await page.waitForFunction(() => document.querySelector('.canvas-chart')?.dataset.priceDecimals === '3')
  expect(await chart.getAttribute('data-price-decimals') === '3', 'selected symbol precision was not passed to the chart')
})

await test('all timeframe choices are available as buttons and update the active interval', async () => {
  await fresh()
  for (const name of ['1m', '2m', '5m', '10m', '15m', '30m', '1H', '2H', '4H', '8H', '1D']) {
    expect(await timeframe(name).count() === 1, `missing ${name} timeframe button`)
  }
  await timeframe('1H').click()
  expect(await timeframe('1H').getAttribute('aria-pressed') === 'true', 'selected timeframe was not highlighted')
  expect(await timeframe('15m').getAttribute('aria-pressed') === 'false', 'previous timeframe remained selected')
})

await test('replay transport supports stepping, playback, and exit', async () => {
  await fresh()
  await card().locator('.replay-launch').click()
  expect(await card().locator('.replay-setup').count() === 1, 'replay start selection did not open')
  expect(await card().locator('input[aria-label="Replay start date and time"]').count() === 1, 'replay date/time selector is missing')
  await card().locator('button', { hasText: 'Start 100 bars back' }).click()
  const count = card().locator('.replay-count')
  const initial = Number((await count.innerText()).split('/')[0].replaceAll(',', '').trim())
  await card().locator('button[title="Next candle"]').click()
  const stepped = Number((await count.innerText()).split('/')[0].replaceAll(',', '').trim())
  expect(stepped === initial + 1, 'step-forward did not reveal one candle')
  await card().getByRole('button', { name: 'Play replay' }).click()
  await page.waitForTimeout(650)
  await card().getByRole('button', { name: 'Pause replay' }).click()
  const played = Number((await count.innerText()).split('/')[0].replaceAll(',', '').trim())
  expect(played > stepped, 'playback did not advance the replay')
  await card().locator('button[title="Exit replay"]').click()
  expect(await card().locator('.replay-bar').count() === 0, 'replay controls remained after exit')
})

await test('replay can start from a clicked candle', async () => {
  await fresh()
  await card().locator('.replay-launch').click()
  const chart = card().locator('.canvas-chart')
  const box = await chart.boundingBox()
  await page.mouse.click(box.x + box.width * 0.35, box.y + box.height * 0.45)
  expect(await card().locator('.replay-bar').count() === 1, 'clicking a candle did not start replay')
  expect(Number((await card().locator('.replay-count').innerText()).split('/')[0].replaceAll(',', '').trim()) > 1, 'clicked replay start was not applied')
})

await test('workspace replay stays synchronized across 15m and 1H panels', async () => {
  await fresh()
  await page.locator('.topbar .navbtn').first().click()
  await page.waitForFunction(() => document.querySelectorAll('.chart-card').length === 2)
  await timeframe('15m', 0).click()
  await timeframe('1H', 1).click()
  await page.waitForFunction(() => Number(document.querySelectorAll('.canvas-chart')[1]?.dataset.candleCount || 0) >= 200)
  await card(1).locator('.replay-launch').click()
  await card(1).locator('button', { hasText: 'Start 100 bars back' }).click()
  const firstCount = () => card(0).locator('.canvas-chart').getAttribute('data-candle-count').then((text) => Number(text))
  const secondCount = () => card(1).locator('.replay-count').innerText().then((text) => Number(text.split('/')[0].replaceAll(',', '').trim()))
  const firstInitial = await firstCount()
  const secondInitial = await secondCount()
  for (let i = 0; i < 4; i++) await card(1).locator('button[title="Next candle"]').click()
  expect(await firstCount() >= firstInitial + 4, '15m panel did not advance on the shared replay clock')
  expect(await secondCount() >= secondInitial + 1, '1H panel did not advance on the shared replay clock')
})

await test('drawing tools apply only to the active chart', async () => {
  await fresh()
  await page.locator('.topbar .navbtn').first().click()
  await page.waitForFunction(() => document.querySelectorAll('.chart-card').length === 2)
  await page.waitForFunction(() => Number(document.querySelectorAll('.canvas-chart')[1]?.dataset.candleCount || 0) >= 200)
  expect(await card(1).getAttribute('class').then((value) => value.includes('is-active')), 'new chart was not made active')
  await tool('Line').click()
  await drawTwoPoints(.3, .35, .65, .65, 1)
  expect(await card().locator('.canvas-chart').getAttribute('data-drawing-count') === '0', 'inactive chart received the drawing')
  expect(await card(1).locator('.canvas-chart').getAttribute('data-drawing-count') === '1', 'active chart did not receive the drawing')
})

await test('Line tool creates a time/price anchored line and persists it', async () => {
  await fresh(); await tool('Line').click(); await drawTwoPoints()
  const drawings = await storedDrawings()
  expect(drawings.length === 1 && drawings[0].type === 'trend', 'expected one persisted trend line')
  expect(Number.isFinite(drawings[0].a.time) && Number.isFinite(drawings[0].b.price), 'line is not anchored in time/price coordinates')
})

await test('Vertical Line tool creates a persisted time anchor', async () => {
  await fresh(); await tool('Vertical Line').click(); await clickAt(await at(.52, .42))
  await page.waitForFunction(() => {
    const entry = Object.entries(localStorage).find(([key]) => key.startsWith('pcl-drawings:v3:'))
    return entry && JSON.parse(entry[1]).length === 1
  })
  const drawing = (await storedDrawings())[0]
  expect(drawing.type === 'vertical' && Number.isFinite(drawing.a.time), 'expected a persisted vertical line')
  expect(!drawing.b, 'vertical line should use a single time anchor')
})

await test('Horizontal Line tool creates a persisted price anchor', async () => {
  await fresh(); await tool('Horizontal Line').click(); await clickAt(await at(.52, .42))
  await page.waitForFunction(() => {
    const entry = Object.entries(localStorage).find(([key]) => key.startsWith('pcl-drawings:v3:'))
    return entry && JSON.parse(entry[1]).length === 1
  })
  const drawing = (await storedDrawings())[0]
  expect(drawing.type === 'horizontal' && Number.isFinite(drawing.a.price), 'expected a persisted horizontal line')
  expect(!drawing.b, 'horizontal line should use a single price anchor')
})

await test('Fibonacci tool creates a persisted two-point retracement', async () => {
  await fresh(); await tool('Fibonacci').click(); await drawTwoPoints(.32, .30, .68, .70)
  const drawing = (await storedDrawings())[0]
  expect(drawing.type === 'fibonacci' && Number.isFinite(drawing.a.price) && Number.isFinite(drawing.b.price), 'expected a persisted Fibonacci retracement')
})

await test('Box tool creates a persisted rectangle', async () => {
  await fresh(); await tool('Box').click(); await drawTwoPoints()
  const drawings = await storedDrawings()
  expect(drawings.length === 1 && drawings[0].type === 'rectangle', 'expected a persisted rectangle')
})

await test('Long Position creates a persisted overlay with a calculated risk/reward ratio', async () => {
  await fresh(); await tool('Long Position').click()
  await drawThreePoints([.40,.48], [.40,.66], [.64,.28])
  const drawing = (await storedDrawings())[0]
  const risk = Math.abs(drawing.a.price - drawing.b.price)
  const reward = Math.abs(drawing.c.price - drawing.a.price)
  expect(drawing.type === 'position' && drawing.direction === 'long', 'expected a persisted Long Position')
  expect(drawing.b.price < drawing.a.price && drawing.c.price > drawing.a.price, 'Long stop/target levels are on the wrong sides of entry')
  expect(drawing.b.time === drawing.c.time && risk > 0 && reward > 0 && Number.isFinite(reward / risk), 'position anchors or reward/risk ratio are invalid')
  expect(await card().locator('.canvas-chart').getAttribute('data-position-count') === '1', 'canvas did not render the position overlay')
  await page.keyboard.press('Control+z')
  await page.waitForFunction(() => {
    const entry = Object.entries(localStorage).find(([key]) => key.startsWith('pcl-drawings:v3:'))
    return entry && JSON.parse(entry[1]).length === 0
  })
  await page.keyboard.press('Control+Shift+z')
  await page.waitForFunction(() => {
    const entry = Object.entries(localStorage).find(([key]) => key.startsWith('pcl-drawings:v3:'))
    return entry && JSON.parse(entry[1]).length === 1
  })
  await page.reload()
  await page.waitForFunction(() => document.querySelector('.canvas-chart')?.dataset.positionCount === '1')
  expect((await storedDrawings())[0].direction === 'long', 'Long Position did not persist after reload')
})

await test('Short Position has inverse stop/target levels and editable stop with undo', async () => {
  await fresh(); await tool('Short Position').click()
  await drawThreePoints([.40,.48], [.40,.28], [.64,.68])
  const before = (await storedDrawings())[0]
  expect(before.type === 'position' && before.direction === 'short', 'expected a persisted Short Position')
  expect(before.b.price > before.a.price && before.c.price < before.a.price, 'Short stop/target levels are on the wrong sides of entry')
  await page.locator('.iconbtn[title="Cursor"]').click()
  const handle = await at(.64,.28), destination = await at(.64,.22)
  await page.mouse.move(handle.x, handle.y); await page.mouse.down()
  await page.mouse.move(destination.x, destination.y, { steps: 8 }); await page.mouse.up()
  await page.waitForFunction((original) => {
    const entry = Object.entries(localStorage).find(([key]) => key.startsWith('pcl-drawings:v3:'))
    if (!entry) return false
    const drawing = JSON.parse(entry[1])[0]
    return drawing && drawing.b.price !== original.b.price
  }, before)
  await page.keyboard.press('Control+z')
  await page.waitForFunction((original) => {
    const entry = Object.entries(localStorage).find(([key]) => key.startsWith('pcl-drawings:v3:'))
    if (!entry) return false
    const drawing = JSON.parse(entry[1])[0]
    return drawing && drawing.b.price === original.b.price
  }, before)
})

await test('Box can also be placed with a drag gesture', async () => {
  await fresh(); await tool('Box').click()
  const a = await at(.32,.32), b = await at(.62,.62)
  await page.mouse.move(a.x,a.y); await page.mouse.down()
  await page.mouse.move(b.x,b.y,{steps:8}); await page.mouse.up()
  await page.waitForFunction(() => {
    const entry = Object.entries(localStorage).find(([key]) => key.startsWith('pcl-drawings:v3:'))
    return entry && JSON.parse(entry[1]).length === 1
  })
  expect((await storedDrawings())[0].type === 'rectangle', 'drag-to-draw did not create a rectangle')
})

await test('Escape cancels a pending Line anchor and prevents a stale completion', async () => {
  await fresh(); await tool('Line').click()
  await clickAt(await at(.3, .35)); await page.keyboard.press('Escape')
  await clickAt(await at(.65, .65)); await page.waitForTimeout(50)
  expect((await storedDrawings()).length === 0, 'cancelled anchor completed a stale line')
})

await test('switching from Line to Box cancels partial placement', async () => {
  await fresh(); await tool('Line').click(); await clickAt(await at(.3, .35))
  await tool('Box').click(); await drawTwoPoints()
  const drawings = await storedDrawings()
  expect(drawings.length === 1 && drawings[0].type === 'rectangle', 'partial Line anchor leaked into Box placement')
})

await test('selected drawing can be deleted; undo and redo restore it', async () => {
  await fresh(); await tool('Line').click(); await drawTwoPoints()
  const a = await at(.3, .35)
  await page.locator('.iconbtn[title="Cursor"]').click()
  await clickAt(a)
  await page.waitForTimeout(50)
  expect(!!await card().locator('.canvas-chart').getAttribute('data-selected-drawing'), 'canvas did not select the line at its first endpoint')
  await page.keyboard.press('Delete')
  await page.waitForFunction(() => {
    const entry = Object.entries(localStorage).find(([key]) => key.startsWith('pcl-drawings:v3:'))
    return entry && JSON.parse(entry[1]).length === 0
  })
  await page.keyboard.press('Control+z')
  await page.waitForFunction(() => {
    const entry = Object.entries(localStorage).find(([key]) => key.startsWith('pcl-drawings:v3:'))
    return entry && JSON.parse(entry[1]).length === 1
  })
  await page.keyboard.press('Control+Shift+z')
  await page.waitForFunction(() => {
    const entry = Object.entries(localStorage).find(([key]) => key.startsWith('pcl-drawings:v3:'))
    return entry && JSON.parse(entry[1]).length === 0
  })
})

await test('line endpoint drag updates its saved time/price anchor', async () => {
  await fresh(); await tool('Line').click(); await drawTwoPoints()
  const before = (await storedDrawings())[0].a
  const start = await at(.3,.35), end = await at(.42,.25)
  await page.mouse.move(start.x,start.y); await page.mouse.down()
  await page.mouse.move(end.x,end.y,{steps:8}); await page.mouse.up()
  await page.waitForFunction((original) => {
    const entry = Object.entries(localStorage).find(([key]) => key.startsWith('pcl-drawings:v3:'))
    if (!entry) return false
    const drawing = JSON.parse(entry[1])[0]
    return drawing && (drawing.a.time !== original.time || drawing.a.price !== original.price)
  }, before)
  expect((await storedDrawings())[0].a.time !== before.time, 'dragged anchor timestamp did not change')
  await page.keyboard.press('Control+z')
  await page.waitForFunction((original) => {
    const entry = Object.entries(localStorage).find(([key]) => key.startsWith('pcl-drawings:v3:'))
    if (!entry) return false
    const drawing = JSON.parse(entry[1])[0]
    return drawing && drawing.a.time === original.time && drawing.a.price === original.price
  }, before)
})

await test('rectangle edge drag resizes one side and is undoable', async () => {
  await fresh(); await tool('Box').click(); await drawTwoPoints(.3,.35,.65,.65)
  const before = (await storedDrawings())[0]
  const edge = await at(.475,.35), target = await at(.475,.25)
  await page.mouse.move(edge.x,edge.y); await page.mouse.down()
  await page.mouse.move(target.x,target.y,{steps:8}); await page.mouse.up()
  await page.waitForFunction((original) => {
    const entry = Object.entries(localStorage).find(([key]) => key.startsWith('pcl-drawings:v3:'))
    if (!entry) return false
    const drawing = JSON.parse(entry[1])[0]
    return drawing && (drawing.a.price !== original.a.price || drawing.b.price !== original.b.price)
  }, before)
  await page.keyboard.press('Control+z')
  await page.waitForFunction((original) => {
    const entry = Object.entries(localStorage).find(([key]) => key.startsWith('pcl-drawings:v3:'))
    if (!entry) return false
    const drawing = JSON.parse(entry[1])[0]
    return drawing && drawing.a.price === original.a.price && drawing.b.price === original.b.price
  }, before)
})

await test('drawing remains persisted after reload and is scoped to its chart and market', async () => {
  await fresh(); await tool('Line').click(); await drawTwoPoints()
  await page.reload()
  await page.waitForSelector('.canvas-chart__surface')
  await page.waitForFunction(() => Number(document.querySelector('.canvas-chart')?.dataset.candleCount || 0) >= 200)
  expect((await storedDrawings()).length === 1, 'drawing did not survive reload')
  await timeframe('1m').click()
  expect((await storedDrawings()).length === 1, 'switching timeframe hid the saved drawing')
  await timeframe('15m').click()
  expect((await storedDrawings()).length === 1, 'drawing was lost after switching back')
})

await test('Box drawn across the 1H viewport is framed and visible on 5m with the same anchors', async () => {
  await fresh()
  await timeframe('1H').click()
  await page.waitForFunction(() => Number(document.querySelector('.canvas-chart')?.dataset.candleCount || 0) >= 200)
  await tool('Box').click(); await drawTwoPoints(.30,.35,.65,.65)
  const blueHandlePixels = () => canvas().evaluate((el) => {
    const { data } = el.getContext('2d').getImageData(0, 0, el.width, el.height)
    let count = 0
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] > 55 && data[i] < 100 && data[i + 1] > 130 && data[i + 1] < 190 && data[i + 2] > 220 && data[i + 3] > 0) count++
    }
    return count
  })
  const before = (await storedDrawings())[0]
  expect(before.type === 'rectangle', 'expected a saved Box on 1H')
  const sharedKey = await page.evaluate(() => Object.keys(localStorage).find((key) => key.startsWith('pcl-drawings:v3:')))
  expect(await card().locator('.canvas-chart').getAttribute('data-drawing-count') === '1', '1H canvas did not receive the Box')
  expect(await blueHandlePixels() > 0, 'Box handles were not rendered on 1H')

  await timeframe('5m').click()
  await page.waitForFunction(() => Number(document.querySelector('.canvas-chart')?.dataset.candleCount || 0) >= 200)
  const after = (await storedDrawings())[0]
  expect(after.id === before.id && after.a.time === before.a.time && after.a.price === before.a.price, 'Box anchors changed on 5m')
  expect(await card().locator('.canvas-chart').getAttribute('data-drawing-count') === '1', '5m canvas did not receive the shared Box')
  expect(await blueHandlePixels() > 0, 'Box handles were not visible on 5m')
  expect(await page.evaluate(() => Object.keys(localStorage).find((key) => key.startsWith('pcl-drawings:v3:'))) === sharedKey, 'timeframe switch changed the drawings storage key')
})

await test('legacy timeframe-specific drawings migrate together to the shared key', async () => {
  await fresh()
  const legacy = await page.evaluate(() => {
    const panel = JSON.parse(localStorage.getItem('pcl-panels:v1'))[0]
    const point = { time: Math.floor(Date.now()/1000), price: 101 }
    const box = { id: 'legacy-box', type: 'rectangle', a: point, b: { time: point.time + 3600, price: 99 } }
    const line = { id: 'legacy-line', type: 'trend', a: point, b: { time: point.time + 1800, price: 100 } }
    localStorage.setItem(`pcl-drawings:v2:${panel.id}:${panel.symbol}:3600`, JSON.stringify([box]))
    localStorage.setItem(`pcl-drawings:v2:${panel.id}:${panel.symbol}:300`, JSON.stringify([line]))
    return { panel, ids: [box.id, line.id] }
  })
  await timeframe('1H').click()
  await page.waitForFunction(() => Number(document.querySelector('.canvas-chart')?.dataset.candleCount || 0) >= 200)
  const migrated = await storedDrawings()
  expect(migrated.length === 2 && legacy.ids.every((id) => migrated.some((drawing) => drawing.id === id)), 'legacy drawings from both intervals were not merged')
  const migrationState = await page.evaluate(({ panelId, symbol }) => ({
    shared: localStorage.getItem(`pcl-drawings:v3:${panelId}:${symbol}`) !== null,
    oldKeys: Object.keys(localStorage).filter((key) => key.startsWith(`pcl-drawings:v2:${panelId}:${symbol}:`))
  }), { panelId: legacy.panel.id, symbol: legacy.panel.symbol })
  expect(migrationState.shared && migrationState.oldKeys.length === 0, 'legacy storage was not migrated/retired safely')
  await timeframe('5m').click()
  expect((await storedDrawings()).length === 2, 'migrated drawings were not shared on 5m')
})

await test('canvas responds to zoom and pan input', async () => {
  await fresh()
  const before = await canvas().evaluate((el) => el.toDataURL())
  await card().locator('.canvas-chart__nav-button[title="Zoom in"]').click()
  await page.waitForTimeout(80)
  const afterZoom = await canvas().evaluate((el) => el.toDataURL())
  expect(before !== afterZoom, 'zoom control did not change rendered chart pixels')
  const box = await chartBox()
  await page.mouse.move(box.x + box.width * .75, box.y + box.height * .5)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width * .55, box.y + box.height * .5, { steps: 6 })
  await page.mouse.up()
  await page.waitForTimeout(50)
})

await test('no uncaught page errors during canvas interactions', async () => {
  const errors = results.filter((result) => result.name === 'uncaught page error')
  expect(errors.length === 0, errors.map((error) => error.detail).join('; '))
})

if (context) await context.close()
await browser.close()
server.close()
const failed = results.filter((result) => !result.ok)
for (const result of results) console.log(`${result.ok ? 'PASS' : 'FAIL'}  ${result.name}${result.ok ? '' : `\n      ${result.detail}`}`)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
process.exit(failed.length ? 1 : 0)
