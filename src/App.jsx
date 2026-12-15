import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import ChartCanvas from './ChartCanvas'
import DrawingProperties from './DrawingProperties'
import { connectDeriv, fetchActiveSymbols, MARKET_FALLBACKS, CANDLE_HISTORY_LIMIT } from './deriv'
import { loadCandles, loadWorkspaceValue, saveCandles, saveWorkspaceValue } from './db'
import { parseCandleCSV } from './csv'
import { getBrowserStorage, loadPanels, parsePanels, savePanels } from './panels'
import { calculatePositionMetrics, commit, createHistory, drawingsStorageKey, parseStoredDrawings, redo, undo } from './drawings'

const TIMEFRAMES = [
  ['1m',60],['2m',120],['5m',300],['10m',600],['15m',900],['30m',1800],
  ['1H',3600],['2H',7200],['4H',14400],['8H',28800],['1D',86400]
]
const makeId = () => globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`
const makePanel = (symbol='R_75') => ({ id: makeId(), symbol, tf:900 })
const CANVAS_THEME = {
  bg: '#0b0f0d', scaleBg: '#111711', text: '#829184', grid: '#1e281f',
  bull: '#26a69a', bear: '#ef5350', crosshair: '#68745f'
}

function readDrawings(key, panelId, symbol) {
  try {
    const storage = localStorage
    const merged = new Map(parseStoredDrawings(storage.getItem(key)).map((drawing) => [drawing.id, drawing]))
    const legacyPrefix = `pcl-drawings:v2:${panelId}:${symbol}:`
    const legacyKeys = []
    for (let i = 0; i < storage.length; i++) {
      const storedKey = storage.key(i)
      if (storedKey?.startsWith(legacyPrefix)) legacyKeys.push(storedKey)
    }
    const panelLegacyKey = `pcl-drawings:${panelId}`
    if (storage.getItem(panelLegacyKey) !== null) legacyKeys.push(panelLegacyKey)
    if (!legacyKeys.length) return [...merged.values()]

    for (const legacyKey of legacyKeys.sort()) {
      for (const drawing of parseStoredDrawings(storage.getItem(legacyKey))) {
        if (!merged.has(drawing.id)) merged.set(drawing.id, drawing)
      }
    }
    const items = [...merged.values()]
    if (writeDrawings(key, items)) legacyKeys.forEach((legacyKey) => storage.removeItem(legacyKey))
    return items
  } catch { return [] }
}
function writeDrawings(key, items) {
  try { localStorage.setItem(key, JSON.stringify(items)); saveWorkspaceValue(`drawings:${key}`, items).catch(() => {}); return true }
  catch (e) { console.warn('Drawing save failed', e); return false }
}

function ChartPanel({ panel, markets, onChange, onRemove, onMinimize, tool, activePanel, onActivate, onDrawingCreated, workspaceReplay, onWorkspaceReplayBegin, onWorkspaceReplayStartAt, onWorkspaceReplayStartDate, onWorkspaceReplayRecent, onWorkspaceReplayStep, onWorkspaceReplayStepBack, onWorkspaceReplayTogglePlay, onWorkspaceReplayExit, onReplayDataRange }) {
  const canvasRef = useRef(null)
  const timeframeStripRef = useRef(null)
  const barsRef = useRef([])
  const modeRef = useRef('LIVE')
  const panelIdRef = useRef(panel.id)
  panelIdRef.current = panel.id

  const [status,setStatus] = useState(navigator.onLine ? 'connecting' : 'offline')
  const [price,setPrice] = useState(null)
  const [loaded,setLoaded] = useState(false)
  const [bars,setBars] = useState([])
  const [formingIndex,setFormingIndex] = useState(-1)
  const [mode,setMode] = useState('LIVE')
  const [replayIndex,setReplayIndex] = useState(0)
  const [isPlaying,setIsPlaying] = useState(false)
  const [replayStartInput,setReplayStartInput] = useState('')
  const [store,setStore] = useState(null)
  const historyReadyRef = useRef(false)
  const editBaseRef = useRef(null)

  // Drawings are shared across timeframes for this chart and market, anchored to time/price.
  const ctxKey = drawingsStorageKey(panel.id, panel.symbol)
  const drawContextRef = useRef({ panelId: panel.id, symbol: panel.symbol })
  drawContextRef.current = { panelId: panel.id, symbol: panel.symbol }
  const keyRef = useRef(ctxKey)
  keyRef.current = ctxKey
  const view = store?.key === ctxKey
    ? store
    : { key: ctxKey, history: createHistory(readDrawings(ctxKey, panel.id, panel.symbol)), selectedId: null }
  const updateView = (fn) => setStore((current) => {
    const key = keyRef.current
    const base = current?.key === key
      ? current
      : { key, history: createHistory(readDrawings(key, drawContextRef.current.panelId, drawContextRef.current.symbol)), selectedId: null }
    return { ...base, ...fn(base) }
  })

  useEffect(() => {
    if (store?.key === ctxKey) writeDrawings(ctxKey, store.history.present)
  }, [store, ctxKey])

  useEffect(() => {
    let alive = true
    loadWorkspaceValue(`drawings:${ctxKey}`).then((items) => {
      if (!alive || !Array.isArray(items) || items.length === 0) return
      setStore((current) => {
        const base = current?.key === ctxKey
          ? current
          : { key: ctxKey, history: createHistory(readDrawings(ctxKey, panel.id, panel.symbol)), selectedId: null }
        return base.history.present.length === 0 ? { ...base, history: createHistory(items) } : base
      })
    }).catch(() => {})
    return () => { alive = false }
  }, [ctxKey])

  const selectedMarket = markets.find((m) => m.symbol === panel.symbol)
  const label = selectedMarket?.display_name || panel.symbol
  const priceDecimals = selectedMarket?.decimals ?? null
  const timeframe = TIMEFRAMES.find((x) => x[1] === panel.tf)?.[0] || `${panel.tf}s`
  const activeTool = tool === 'trend' ? 'trendline' : tool === 'vertical' ? 'vertical' : tool === 'horizontal' ? 'horizontal' : tool === 'fibonacci' ? 'fibonacci' : tool === 'rectangle' ? 'rectangle' : tool === 'long' ? 'long_position' : tool === 'short' ? 'short_position' : 'cursor'
  const marketGroups = useMemo(() => {
    const groups = new Map()
    for (const market of markets) {
      const group = market.group || 'Other Markets'
      if (!groups.has(group)) groups.set(group, [])
      groups.get(group).push(market)
    }
    return [...groups.entries()]
  }, [markets])

  // Existing Deriv data and IndexedDB cache are kept intact; only the canvas adapter converts epoch seconds to ms.
  useEffect(() => {
    let cancelled = false
    historyReadyRef.current = false
    barsRef.current = []
    setBars([])
    setFormingIndex(-1)
    setLoaded(false)
    setPrice(null)
    setMode('LIVE')
    setReplayIndex(0)
    setStatus(navigator.onLine ? 'connecting' : 'offline')
    ;(async () => {
      try {
        const cached = await loadCandles(panel.symbol, panel.tf, CANDLE_HISTORY_LIMIT)
        if (cancelled) return
        const merged = new Map(cached.map((bar) => [bar.time, bar]))
        barsRef.current.forEach((bar) => merged.set(bar.time, bar))
        const next = [...merged.values()].sort((a,b) => a.time-b.time).slice(-CANDLE_HISTORY_LIMIT)
        barsRef.current = next
        setBars(next)
        if (next.length) setPrice(next.at(-1).close)
      } catch (error) { console.warn('Candle cache read failed', error) }
      if (!cancelled) setLoaded(true)
    })()

    const cleanup = connectDeriv({
      symbol: panel.symbol,
      granularity: panel.tf,
      onStatus: (next) => { if (!cancelled) setStatus(next) },
      onCandles: (incoming) => {
        if (cancelled || !incoming.length) return
        historyReadyRef.current = true
        const map = new Map(barsRef.current.map((bar) => [bar.time, bar]))
        incoming.forEach((bar) => map.set(bar.time, bar))
        const next = [...map.values()].sort((a,b) => a.time-b.time).slice(-CANDLE_HISTORY_LIMIT)
        barsRef.current = next
        setBars(next)
        setFormingIndex(next.length ? next.length - 1 : -1)
        saveCandles(panel.symbol, panel.tf, incoming).catch((error) => console.warn('Candle cache write failed', error))
        if (next.length) setPrice(next.at(-1).close)
      },
      onTick: (tick) => {
        // Do not let a live tick render as a one-candle chart while the new
        // timeframe is still synchronizing its historical bars.
        if (cancelled || !historyReadyRef.current || !Number.isFinite(tick.price)) return
        const start = Math.floor(tick.time / panel.tf) * panel.tf
        const nextBars = [...barsRef.current]
        const last = nextBars.at(-1)
        let next
        if (last && last.time === start) {
          next = { ...last, high: Math.max(last.high, tick.price), low: Math.min(last.low, tick.price), close: tick.price }
          nextBars[nextBars.length - 1] = next
        } else if (!last || start > last.time) {
          next = { time: start, open: tick.price, high: tick.price, low: tick.price, close: tick.price }
          nextBars.push(next)
        } else return
        if (nextBars.length > CANDLE_HISTORY_LIMIT) nextBars.splice(0, nextBars.length-CANDLE_HISTORY_LIMIT)
        barsRef.current = nextBars
        setBars(nextBars)
        setFormingIndex(nextBars.length - 1)
        if (modeRef.current !== 'REPLAY') setPrice(tick.price)
        saveCandles(panel.symbol, panel.tf, [next]).catch((error) => console.warn('Candle cache write failed', error))
      }
    })
    return () => { cancelled = true; cleanup() }
  }, [panel.symbol,panel.tf,panel.refresh])

  useEffect(() => { modeRef.current = mode }, [mode])

  useEffect(() => {
    if (!workspaceReplay) return
    setMode(workspaceReplay.mode)
    setIsPlaying(workspaceReplay.isPlaying)
  }, [workspaceReplay])

  useEffect(() => {
    if (bars.length && onReplayDataRange) onReplayDataRange(panel.id, bars[0].time + panel.tf, bars.at(-1).time + panel.tf)
  }, [bars, panel.id, onReplayDataRange])

  useEffect(() => {
    timeframeStripRef.current?.querySelector('.selected')?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' })
  }, [panel.tf])

  useEffect(() => {
    if (mode !== 'REPLAY' || !isPlaying) return
    const timer = window.setInterval(() => {
      setReplayIndex((index) => Math.min(index + 1, barsRef.current.length))
    }, 500)
    return () => window.clearInterval(timer)
  }, [mode, isPlaying])

  useEffect(() => {
    if (mode === 'REPLAY' && replayIndex >= bars.length) setIsPlaying(false)
  }, [mode, replayIndex, bars.length])

  const displayedBars = useMemo(() => {
    if (workspaceReplay?.mode === 'REPLAY' && Number.isFinite(workspaceReplay.cursor)) {
      return bars.filter((bar) => bar.time + panel.tf <= workspaceReplay.cursor)
    }
    return mode === 'REPLAY' ? bars.slice(0, replayIndex) : bars
  }, [bars, mode, replayIndex, workspaceReplay])
  const canvasCandles = useMemo(() => displayedBars.map((bar) => ({
    timestamp: bar.time * 1000, open: bar.open, high: bar.high, low: bar.low, close: bar.close
  })), [displayedBars])
  const visibleFormingIndex = (workspaceReplay?.mode === 'REPLAY' || mode === 'REPLAY') ? -1 : Math.min(formingIndex, canvasCandles.length - 1)
  const canvasDrawings = useMemo(() => view.history.present.filter((drawing) => drawing.allTimeframes !== false || !drawing.timeframes?.length || drawing.timeframes.includes(timeframe)).map((drawing) => ({
    id: drawing.id,
    type: drawing.type === 'position' ? `${drawing.direction}_position` : drawing.type === 'trend' ? 'trendline' : drawing.type === 'rectangle' ? 'rectangle' : drawing.type,
    points: (drawing.type === 'position' ? [drawing.a, drawing.b, drawing.c] : [drawing.a, drawing.b].filter(Boolean))
      .map((point) => ({ timestamp: point.time * 1000, price: point.price })),
    color: drawing.color,
    hidden: drawing.hidden,
    name: drawing.name,
    lineWidth: drawing.lineWidth,
    lineStyle: drawing.lineStyle,
    opacity: drawing.opacity,
    fill: drawing.fill,
    fillOpacity: drawing.fillOpacity,
    locked: drawing.locked,
    allTimeframes: drawing.allTimeframes,
    timeframes: drawing.timeframes,
    showPrice: drawing.showPrice,
    showLabels: drawing.showLabels
  })), [view.history.present, timeframe])

  const beginReplaySelection=()=>{
    if (!barsRef.current.length) return
    if (workspaceReplay) {
      onWorkspaceReplayBegin?.()
      return
    }
    setReplayStartInput('')
    setIsPlaying(false)
    setMode('SELECT')
  }
  const startReplayAt=(index)=>{
    const last = barsRef.current.length - 1
    if (last < 0) return
    const safe = Math.max(0, Math.min(last, Math.round(index)))
    setReplayIndex(safe + 1)
    setIsPlaying(false)
    setMode('REPLAY')
  }
  const startReplayAtPoint=(index)=>{
    if (workspaceReplay) {
      const safe = Math.max(0, Math.min(barsRef.current.length - 1, Math.round(index)))
      onWorkspaceReplayStartAt?.((barsRef.current[safe]?.time ?? 0) + panel.tf)
      return
    }
    startReplayAt(index)
  }
  const startReplayFromRecent=()=>workspaceReplay ? onWorkspaceReplayRecent?.() : startReplayAt(Math.max(0, barsRef.current.length - 101))
  const startReplayFromDate=()=>{
    if (workspaceReplay) {
      onWorkspaceReplayStartDate?.(workspaceReplay.startInput)
      return
    }
    const time = Date.parse(replayStartInput)
    if (!Number.isFinite(time) || !barsRef.current.length) return
    const seconds = time / 1000
    let index = barsRef.current.findIndex((bar) => bar.time >= seconds)
    if (index < 0) index = barsRef.current.length - 1
    startReplayAt(index)
  }
  const step=()=>workspaceReplay ? onWorkspaceReplayStep?.() : setReplayIndex((index) => Math.min(index + 1, barsRef.current.length))
  const stepBack=()=>workspaceReplay ? onWorkspaceReplayStepBack?.() : setReplayIndex((index) => Math.max(1, index - 1))
  const exit=()=>workspaceReplay ? onWorkspaceReplayExit?.() : (()=>{ setIsPlaying(false); setMode('LIVE'); setReplayIndex(0); canvasRef.current?.goToLatest() })()
  const replayMode = workspaceReplay?.mode || mode
  const replayPlaying = workspaceReplay?.isPlaying ?? isPlaying
  const replayCount = workspaceReplay ? displayedBars.length : replayIndex
  const undoDrawing = () => updateView((v) => ({ history: undo(v.history), selectedId: null }))
  const redoDrawing = () => updateView((v) => ({ history: redo(v.history), selectedId: null }))
  const clearDrawings = () => updateView((v) => ({ history: commit(v.history, []), selectedId: null }))
  const beginDrawingEdit = () => { editBaseRef.current = view.history.present }
  const endDrawingEdit = () => {
    const original = editBaseRef.current
    editBaseRef.current = null
    if (!original) return
    updateView((v) => v.history.present === original ? {} : {
      history: commit({ ...v.history, present: original }, v.history.present)
    })
  }
  const canUndo = view.history.past.length > 0
  const canRedo = view.history.future.length > 0
  const hasDrawings = view.history.present.length > 0

  function addCanvasDrawing(drawing) {
    if (drawing.type === 'long_position' || drawing.type === 'short_position') {
      const [entry, stop, target] = drawing.points || []
      if (!entry || !stop || !target) return
      const targetTime = target.timestamp / 1000
      const saved = {
        id: drawing.id,
        type: 'position',
        direction: drawing.type === 'long_position' ? 'long' : 'short',
        ratioLock: false,
        color: drawing.color,
        lineWidth: drawing.lineWidth,
        lineStyle: drawing.lineStyle,
        opacity: drawing.opacity,
        fill: drawing.fill,
        fillOpacity: drawing.fillOpacity,
        locked: drawing.locked,
        allTimeframes: drawing.allTimeframes,
        timeframes: drawing.timeframes,
        showPrice: drawing.showPrice,
        showLabels: drawing.showLabels,
        a: { time: entry.timestamp / 1000, price: entry.price },
        b: { time: targetTime, price: stop.price },
        c: { time: targetTime, price: target.price },
      }
      updateView((v) => ({ history: commit(v.history, [...v.history.present, saved]), selectedId: null }))
      onDrawingCreated?.()
      return
    }
    const type = drawing.type === 'trendline' ? 'trend' : drawing.type === 'vertical' ? 'vertical' : drawing.type === 'horizontal' ? 'horizontal' : drawing.type === 'fibonacci' ? 'fibonacci' : drawing.type === 'rectangle' ? 'rectangle' : null
    const needsTwoPoints = type !== 'horizontal' && type !== 'vertical'
    if (!type || drawing.points.length < (needsTwoPoints ? 2 : 1)) return
    const [a,b] = drawing.points
    const saved = {
      id: drawing.id,
      type,
      a: { time: a.timestamp / 1000, price: a.price },
      color: drawing.color,
      lineWidth: drawing.lineWidth,
      lineStyle: drawing.lineStyle,
      opacity: drawing.opacity,
      fill: drawing.fill,
      fillOpacity: drawing.fillOpacity,
      locked: drawing.locked,
      allTimeframes: drawing.allTimeframes,
      timeframes: drawing.timeframes,
      showPrice: drawing.showPrice,
      showLabels: drawing.showLabels,
    }
    if (b) saved.b = { time: b.timestamp / 1000, price: b.price }
    updateView((v) => ({ history: commit(v.history, [...v.history.present, saved]), selectedId: null }))
    onDrawingCreated?.()
  }

  function deleteDrawing(id) {
    updateView((v) => ({ history: commit(v.history, v.history.present.filter((d) => d.id !== id)), selectedId: null }))
  }

  function applyDrawingProperties(draft) {
    const toPoint = (point) => ({
      time: Number.isFinite(point?.time) ? point.time : Number(point?.timestamp) / 1000,
      price: Number(point?.price),
    })
    updateView((v) => ({ history: commit(v.history, v.history.present.map((drawing) => {
      if (drawing.id !== draft.id) return drawing
      const points = (draft.points || []).map(toPoint)
      const next = {
        ...drawing,
        name: draft.name?.trim() || drawing.name,
        color: draft.color,
        lineWidth: Number(draft.lineWidth) || 2,
        lineStyle: draft.lineStyle || 'solid',
        opacity: Number(draft.opacity) || 100,
        fill: draft.fill !== false,
        fillOpacity: Number(draft.fillOpacity) || 15,
        hidden: draft.hidden === true,
        locked: draft.locked === true,
        allTimeframes: draft.allTimeframes !== false,
        timeframes: Array.isArray(draft.timeframes) ? draft.timeframes : [],
        showPrice: draft.showPrice !== false,
        showLabels: draft.showLabels !== false,
      }
      if (drawing.type === 'position') return { ...next, a: points[0] || drawing.a, b: points[1] || drawing.b, c: points[2] || drawing.c }
      return { ...next, a: points[0] || drawing.a, ...(drawing.b ? { b: points[1] || drawing.b } : {}) }
    })), selectedId: null }))
  }

  function updatePoint(id, pointIndex, point) {
    const converted = { time: point.timestamp / 1000, price: point.price }
    updateView((v) => ({ history: { ...v.history, present: v.history.present.map((d) => {
      if (d.id !== id) return d
      if (d.type === 'position') {
        if (pointIndex === 0) return { ...d, a: converted }
        const current = calculatePositionMetrics(d.direction, d.a.price, d.b.price, d.c.price)
        if (d.ratioLock && current.valid) {
          if (pointIndex === 1) {
            const risk = Math.abs(d.a.price - converted.price)
            const reward = risk * current.ratio
            const targetPrice = d.direction === 'long' ? d.a.price + reward : d.a.price - reward
            return { ...d, b: converted, c: { ...d.c, time: converted.time, price: targetPrice } }
          }
          if (pointIndex === 2) {
            const reward = Math.abs(converted.price - d.a.price)
            const risk = reward / current.ratio
            const stopPrice = d.direction === 'long' ? d.a.price - risk : d.a.price + risk
            return { ...d, b: { ...d.b, time: converted.time, price: stopPrice }, c: converted }
          }
        }
        if (pointIndex === 1) return { ...d, b: converted, c: { ...d.c, time: converted.time } }
        if (pointIndex === 2) return { ...d, b: { ...d.b, time: converted.time }, c: converted }
      }
      return pointIndex === 0 ? { ...d, a: converted } : { ...d, b: converted }
    }) } }))
  }

  function togglePositionRatioLock(id) {
    updateView((v) => ({ history: commit(v.history, v.history.present.map((d) => {
      if (d.id !== id || d.type !== 'position') return d
      const metrics = calculatePositionMetrics(d.direction, d.a.price, d.b.price, d.c.price)
      return metrics.valid ? { ...d, ratioLock: !d.ratioLock } : d
    })) }))
  }

  function moveDrawing(id, deltaMs, deltaPrice) {
    const deltaSeconds = deltaMs / 1000
    updateView((v) => ({ history: { ...v.history, present: v.history.present.map((d) => d.id !== id ? d : {
      ...d,
      a: { time: d.a.time + deltaSeconds, price: d.a.price + deltaPrice },
      ...(d.b ? { b: { time: d.b.time + deltaSeconds, price: d.b.price + deltaPrice } } : {}),
      ...(d.c ? { c: { time: d.c.time + deltaSeconds, price: d.c.price + deltaPrice } } : {})
    }) } }))
  }

  function updateDrawingEdge(id, edge, point) {
    const snapped = { time: point.timestamp / 1000, price: point.price }
    updateView((v) => ({ history: { ...v.history, present: v.history.present.map((d) => {
      if (d.id !== id || d.type !== 'rectangle' || !d.b) return d
      const a = { ...d.a }, b = { ...d.b }
      if (edge === 'top') (a.price >= b.price ? a : b).price = snapped.price
      else if (edge === 'bottom') (a.price <= b.price ? a : b).price = snapped.price
      else if (edge === 'left') (a.time <= b.time ? a : b).time = snapped.time
      else if (edge === 'right') (a.time >= b.time ? a : b).time = snapped.time
      return { ...d, a, b }
    }) } }))
  }

  const headerPrice = replayMode === 'REPLAY' ? displayedBars.at(-1)?.close ?? null : price
  const selectedDrawing = view.selectedId ? view.history.present.find((drawing) => drawing.id === view.selectedId) : null
  const selectedDrawingEditorValue = selectedDrawing ? {
    ...selectedDrawing,
    type: selectedDrawing.type === 'position' ? `${selectedDrawing.direction}_position` : selectedDrawing.type === 'trend' ? 'trendline' : selectedDrawing.type,
    points: (selectedDrawing.type === 'position' ? [selectedDrawing.a, selectedDrawing.b, selectedDrawing.c] : [selectedDrawing.a, selectedDrawing.b].filter(Boolean)).map((point) => ({ timestamp: point.time * 1000, price: point.price }))
  } : null

  return <article className={`chart-card ${activePanel ? 'is-active' : ''}`} onPointerDownCapture={() => onActivate(panel.id)} onFocusCapture={() => onActivate(panel.id)}>
    <div className="chart-card-head">
      <select aria-label="Market" value={panel.symbol} onChange={(e)=>onChange({...panel,symbol:e.target.value})}>
        {!markets.some((market)=>market.symbol===panel.symbol)&&<option value={panel.symbol}>{panel.symbol} (not in active catalogue)</option>}
        {marketGroups.map(([group,items])=><optgroup key={group} label={`${group} (${items.length})`}>
          {items.map((market)=><option key={market.symbol} value={market.symbol}>{market.display_name} · {market.symbol}</option>)}
        </optgroup>)}
      </select>
      <span className={`mini-status ${status==='connected'?'ok':''}`} aria-label={`Connection ${status}`}>{status.toUpperCase()}</span>
      <span className="head-price" title={mode === 'REPLAY' ? 'Replay candle close' : 'Latest price'}>{headerPrice==null?'—':headerPrice.toLocaleString(undefined,{minimumFractionDigits:priceDecimals??0,maximumFractionDigits:priceDecimals??5})}</span>
      <button className="tiny-btn" onClick={()=>canvasRef.current?.goToLatest()} title="Go to latest candle">Latest</button>
      <button className="tiny-btn window-btn" onClick={()=>onMinimize(panel.id)} title="Minimize chart window" aria-label={`Minimize ${label} chart`}>—</button>
      {view.selectedId && (() => {
        const selected = view.history.present.find((drawing) => drawing.id === view.selectedId)
        return selected?.type === 'position' ? <button className={`tiny-btn ${selected.ratioLock ? 'selected' : ''}`} onClick={()=>togglePositionRatioLock(selected.id)} title="Lock or unlock the current risk/reward ratio">{selected.ratioLock ? 'R:R locked' : 'Lock R:R'}</button> : null
      })()}
    </div>
    <div className="chart-control-row">
      <div ref={timeframeStripRef} className="chart-timeframes" role="group" aria-label={`Timeframe for ${label}`}>
        {TIMEFRAMES.map(([name,seconds])=><button type="button" key={seconds} className={`timeframe-btn ${panel.tf===seconds?'selected':''}`} aria-pressed={panel.tf===seconds} onClick={()=>onChange({...panel,tf:seconds})}>{name}</button>)}
      </div>
      <div className="chart-actions">
        {replayMode==='LIVE'&&<button className="tiny-btn replay-launch" onClick={beginReplaySelection} disabled={!bars.length} title="Choose a historical replay start point">Replay</button>}
        <button className="tiny-btn" onClick={undoDrawing} title="Undo (Ctrl+Z)" aria-label="Undo drawing" disabled={!canUndo}>↶</button>
        <button className="tiny-btn" onClick={redoDrawing} title="Redo (Ctrl+Shift+Z)" aria-label="Redo drawing" disabled={!canRedo}>↷</button>
        <button className="tiny-btn danger" onClick={clearDrawings} title="Clear drawings" disabled={!hasDrawings}>Clear</button>
        <button className="tiny-btn danger" onClick={()=>onRemove(panel.id)} title="Remove chart" aria-label="Remove chart">×</button>
      </div>
    </div>
    {replayMode==='SELECT'&&activePanel&&<div className="replay-setup" aria-label="Replay start selection">
      <span className="replay-tag">SELECT START</span>
      <span className="replay-setup-hint">Click a candle or choose date/time</span>
      <input type="datetime-local" aria-label="Replay start date and time" value={workspaceReplay?.startInput ?? replayStartInput} onChange={(e)=>workspaceReplay ? onWorkspaceReplayStartDate?.(e.target.value, true) : setReplayStartInput(e.target.value)} />
      <button className="tiny-btn" onClick={startReplayFromDate} disabled={workspaceReplay ? !workspaceReplay.startInput : !replayStartInput}>Start from date</button>
      <button className="tiny-btn" onClick={startReplayFromRecent}>Start 100 bars back</button>
      <button className="tiny-btn" onClick={()=>workspaceReplay ? onWorkspaceReplayExit?.() : setMode('LIVE')} title="Cancel replay start selection">Cancel</button>
    </div>}
    {replayMode==='REPLAY'&&activePanel&&<div className="replay-bar" aria-label="Replay controls">
      <span className="replay-tag">REPLAY</span>
      <button className="tiny-btn" onClick={stepBack} disabled={replayCount<=1} title="Previous candle">−1</button>
      <button className="tiny-btn replay-play" onClick={()=>workspaceReplay ? onWorkspaceReplayTogglePlay?.() : setIsPlaying((playing)=>!playing)} disabled={replayCount>=bars.length} aria-label={replayPlaying?'Pause replay':'Play replay'}>{replayPlaying?'Pause':'Play'}</button>
      <button className="tiny-btn" onClick={step} disabled={replayCount>=bars.length} title="Next candle">+1</button>
      <input type="range" min="1" max={Math.max(1, workspaceReplay ? bars.length : bars.length)} value={Math.max(1,Math.min(replayCount,bars.length))} onChange={(e)=>workspaceReplay ? onWorkspaceReplayStartAt?.((bars[Math.max(0, Number(e.target.value)-1)]?.time ?? 0) + panel.tf) : (setIsPlaying(false),setReplayIndex(Number(e.target.value)))} aria-label="Replay candle position" />
      <span className="replay-count">{replayCount.toLocaleString()} / {bars.length.toLocaleString()}</span>
      <button className="tiny-btn" onClick={exit} title="Exit replay">Exit</button>
    </div>}
    <div className={`chart-wrap ${tool?'tool-active':''}`}>
      <ChartCanvas
        ref={canvasRef}
        candles={canvasCandles}
        theme={CANVAS_THEME}
        symbol={label}
        timeframeLabel={timeframe}
        decimals={priceDecimals}
        gridVisible={true}
        formingIndex={visibleFormingIndex}
        emptyMessage={!loaded ? 'Loading candles…' : status === 'syncing history' ? 'Loading candle history…' : status !== 'connected' ? 'No cached history. Check connection or import a CSV.' : 'Waiting for Deriv market data…'}
        activeTool={activeTool}
        replaySelecting={replayMode === 'SELECT'}
        onSelectReplayPoint={startReplayAtPoint}
        drawings={canvasDrawings}
        onAddDrawing={addCanvasDrawing}
        onRemoveLastDrawing={() => updateView((v) => ({ history: commit(v.history, v.history.present.slice(0,-1)), selectedId: null }))}
        onDeleteDrawing={deleteDrawing}
        onUndoDrawing={undoDrawing}
        onRedoDrawing={redoDrawing}
        onBeginDrawingEdit={beginDrawingEdit}
        onEndDrawingEdit={endDrawingEdit}
        onUpdateDrawing={updatePoint}
        onMoveDrawing={moveDrawing}
        onUpdateDrawingEdge={updateDrawingEdge}
        selectedId={view.selectedId}
        onSelectDrawing={(id) => updateView(() => ({ selectedId: id }))}
      />
    </div>
    {selectedDrawingEditorValue && <DrawingProperties drawing={selectedDrawingEditorValue} timeframeLabel={timeframe} onApply={applyDrawingProperties} onCancel={() => updateView(() => ({ selectedId: null }))} onDelete={() => deleteDrawing(selectedDrawing.id)} />}
    <div className="chart-card-foot"><span>{label} · {timeframe} · {replayMode}</span><span>{bars.length.toLocaleString()} bars</span></div>
  </article>
}

export default function App(){
  const [markets,setMarkets]=useState(MARKET_FALLBACKS)
  const [panels,setPanels]=useState(() => loadPanels(getBrowserStorage(), makePanel))
  const [workspaceHydrated,setWorkspaceHydrated]=useState(false)
  const [activePanelId,setActivePanelId]=useState(null)
  const [tool,setTool]=useState(null),[marketStatus,setMarketStatus]=useState('Loading markets…')
  const [csvMessage,setCsvMessage]=useState('')
  const [workspaceReplay,setWorkspaceReplay]=useState({ mode: 'LIVE', cursor: null, isPlaying: false, startInput: '' })
  const replayRangesRef=useRef(new Map())
  const [replayRangeVersion,setReplayRangeVersion]=useState(0)
  const fileRef=useRef(null)
  useEffect(()=>{
    let alive=true
    loadWorkspaceValue('panels').then((value)=>{
      const restored=parsePanels(value, makePanel)
      if (alive && restored) setPanels(restored)
      if (alive) setWorkspaceHydrated(true)
    }).catch(()=>{ if (alive) setWorkspaceHydrated(true) })
    return()=>{alive=false}
  },[])
  useEffect(()=>{
    if (!workspaceHydrated) return
    savePanels(getBrowserStorage(), panels)
    saveWorkspaceValue('panels', panels).catch((error)=>console.warn('Workspace save failed', error))
  },[panels,workspaceHydrated])
  const activePanel=panels.find((panel)=>panel.id===activePanelId)||panels[0]
  useEffect(()=>{
    if(activePanel&&!panels.some((panel)=>panel.id===activePanelId))setActivePanelId(activePanel.id)
  },[panels,activePanel,activePanelId])
  useEffect(()=>{
    let alive=true
    fetchActiveSymbols().then((list)=>{if(alive&&list.length){setMarkets(list);setMarketStatus(`${list.length} active symbols available`)}})
      .catch(()=>{if(alive)setMarketStatus('Using built-in market list')})
    return()=>{alive=false}
  },[])
  const driverSeconds = Math.min(...panels.map((panel) => panel.tf))
  const replayMaxTime = Math.max(...replayRangesRef.current.values(), 0)
  useEffect(() => {
    if (workspaceReplay.mode !== 'REPLAY' || !workspaceReplay.isPlaying) return
    const timer = window.setInterval(() => {
      setWorkspaceReplay((current) => {
        if (current.mode !== 'REPLAY' || !current.isPlaying) return current
        const next = (current.cursor ?? 0) + driverSeconds
        if (replayMaxTime && next >= replayMaxTime) return { ...current, cursor: replayMaxTime, isPlaying: false }
        return { ...current, cursor: next }
      })
    }, 500)
    return () => window.clearInterval(timer)
  }, [workspaceReplay.mode, workspaceReplay.isPlaying, driverSeconds, replayMaxTime])
  const updateReplayRange = useCallback((panelId, _min, max) => {
    if (Number.isFinite(max)) {
      const previous = replayRangesRef.current.get(panelId)
      replayRangesRef.current.set(panelId, max)
      if (previous !== max) setReplayRangeVersion((version) => version + 1)
    }
  }, [])
  const beginWorkspaceReplay = useCallback(() => {
    setWorkspaceReplay({ mode: 'SELECT', cursor: null, isPlaying: false, startInput: '' })
  }, [])
  const startWorkspaceReplayAt = useCallback((time) => {
    if (Number.isFinite(time)) setWorkspaceReplay((current) => ({ ...current, mode: 'REPLAY', cursor: time, isPlaying: false }))
  }, [])
  const startWorkspaceReplayDate = useCallback((value, editing = false) => {
    if (editing) setWorkspaceReplay((current) => ({ ...current, startInput: value }))
    else {
      const time = Date.parse(value)
      if (Number.isFinite(time)) startWorkspaceReplayAt(time / 1000)
    }
  }, [startWorkspaceReplayAt])
  const startWorkspaceReplayRecent = useCallback(() => {
    const max = Math.max(...replayRangesRef.current.values(), 0)
    if (max) startWorkspaceReplayAt(max - driverSeconds * 100)
  }, [driverSeconds, startWorkspaceReplayAt])
  const stepWorkspaceReplay = useCallback(() => {
    setWorkspaceReplay((current) => ({ ...current, cursor: Math.min((current.cursor ?? 0) + driverSeconds, replayMaxTime || Infinity), isPlaying: false }))
  }, [driverSeconds, replayMaxTime])
  const stepBackWorkspaceReplay = useCallback(() => {
    setWorkspaceReplay((current) => ({ ...current, cursor: Math.max(0, (current.cursor ?? 0) - driverSeconds), isPlaying: false }))
  }, [driverSeconds])
  const toggleWorkspaceReplay = useCallback(() => {
    setWorkspaceReplay((current) => ({ ...current, isPlaying: !current.isPlaying }))
  }, [])
  const exitWorkspaceReplay = useCallback(() => {
    setWorkspaceReplay({ mode: 'LIVE', cursor: null, isPlaying: false, startInput: '' })
  }, [])
  const addChart=()=>{const next=makePanel(activePanel?.symbol||'R_75');setPanels((p)=>[...p,next]);setActivePanelId(next.id)}
  const updatePanel=(next)=>setPanels((p)=>p.map((x)=>x.id===next.id?next:x))
  const minimizePanel=(id)=>setPanels((p)=>p.map((panel)=>panel.id===id?{...panel,minimized:true}:panel))
  const restorePanel=(id)=>{setPanels((p)=>p.map((panel)=>panel.id===id?{...panel,minimized:false}:panel));setActivePanelId(id)}
  const removePanel=(id)=>setPanels((p)=>p.length>1?p.filter((x)=>x.id!==id):p.map((x)=>x.id===id?{...x,minimized:false}:x))
  const importCSV=async (e)=>{
    const file=e.target.files?.[0];if(!file)return
    try{
      const buffer=await file.arrayBuffer(),bytes=new Uint8Array(buffer),utf16=bytes[0]===0xff&&bytes[1]===0xfe,text=new TextDecoder(utf16?'utf-16le':'utf-8').decode(buffer),rows=parseCandleCSV(text)
      if(!rows.length)throw new Error('No valid OHLC rows found. Expected time/date, open, high, low, close columns.')
      const target=panels[0]
      await saveCandles(target.symbol,target.tf,rows)
      setCsvMessage(`Imported ${rows.length.toLocaleString()} candles into ${target.symbol} · ${TIMEFRAMES.find((x)=>x[1]===target.tf)?.[0]}. The chart is refreshing.`)
      const panelId=target.id
      setPanels((p)=>p.map((x)=>x.id===panelId?{...x,refresh:Date.now()}:x))
    }catch(err){setCsvMessage(`CSV import failed: ${err.message}`)}
    e.target.value=''
  }
  return <main className="app">
    <header className="topbar">
      <div className="brand"><span className="brand-mark">◈</span><b>Pure</b><span>Chart</span><small className="labs">LABS</small></div>
      <div className="divider"/>
      <div className="workspace-title"><b>Market workspace</b><span>{marketStatus}</span></div>
      <div className="top-spacer"/>
      <button className="navbtn" onClick={addChart}>＋ Add chart</button>
      <button className="navbtn" onClick={()=>fileRef.current?.click()}>⇧ Import CSV</button>
      <input ref={fileRef} type="file" accept=".csv,text/csv" hidden onChange={importCSV}/>
      <button className="iconbtn" onClick={()=>setTool(null)} title="Cursor">⌖</button>
      <span className="status"><i className="online"/> LOCAL-FIRST</span>
    </header>
    <div className="toolstrip">
      <span className="toolstrip-label">DRAW</span>
      <span className="tool-target">TARGET <b>{activePanel?.symbol||'—'}</b> · {TIMEFRAMES.find((x)=>x[1]===activePanel?.tf)?.[0]||'—'}</span>
      {[['trend','／','Line'],['vertical','│','Vertical Line'],['horizontal','—','Horizontal Line'],['fibonacci','F','Fibonacci'],['rectangle','□','Box'],['long','↗','Long Position'],['short','↘','Short Position']].map(([id,glyph,title])=><button type="button" key={id} title={`${title} on ${activePanel?.symbol||'active chart'}`} aria-label={`${title} drawing tool`} aria-pressed={tool===id} className={tool===id?'selected':''} onClick={()=>{if(activePanel)setActivePanelId(activePanel.id);setTool(tool===id?null:id)}}>{glyph}</button>)}
      <span className="tool-hint">{tool==='long'||tool==='short'?'Click Entry, Stop, Target · Esc cancels · ⌖ returns to cursor':tool==='vertical'||tool==='horizontal'?'Click once to place · Esc cancels · ⌖ returns to cursor':tool?'Drag or click two points · Esc cancels · ⌖ returns to cursor':'Cursor: select/move drawings · Delete removes selected · Ctrl+Z undoes'}</span>
      {csvMessage&&<span className="csv-message">{csvMessage}</span>}
    </div>
    <section className={`workspace chart-grid count-${Math.min(Math.max(1,panels.filter((panel)=>!panel.minimized).length),4)}`}>
      {panels.filter((panel)=>!panel.minimized).map((panel)=><ChartPanel key={panel.id} panel={panel} markets={markets} onChange={updatePanel} onRemove={removePanel} onMinimize={minimizePanel} tool={panel.id===activePanel?.id?tool:null} activePanel={panel.id===activePanel?.id} onActivate={setActivePanelId} onDrawingCreated={()=>setTool(null)} workspaceReplay={workspaceReplay} onWorkspaceReplayBegin={beginWorkspaceReplay} onWorkspaceReplayStartAt={startWorkspaceReplayAt} onWorkspaceReplayStartDate={startWorkspaceReplayDate} onWorkspaceReplayRecent={startWorkspaceReplayRecent} onWorkspaceReplayStep={stepWorkspaceReplay} onWorkspaceReplayStepBack={stepBackWorkspaceReplay} onWorkspaceReplayTogglePlay={toggleWorkspaceReplay} onWorkspaceReplayExit={exitWorkspaceReplay} onReplayDataRange={updateReplayRange}/>) }
      {!panels.some((panel)=>!panel.minimized)&&<div className="workspace-empty">All chart windows are minimized. Restore one from the taskbar below.</div>}
    </section>
    <nav className="window-taskbar" aria-label="Chart windows">
      <span className="taskbar-label">WINDOWS</span>
      {panels.map((panel)=>{
        const market=markets.find((item)=>item.symbol===panel.symbol)
        const name=market?.display_name||panel.symbol
        return <button key={panel.id} className={`window-tab ${panel.id===activePanel?.id?'active':''} ${panel.minimized?'minimized':''}`} onClick={()=>restorePanel(panel.id)} title={panel.minimized?'Restore chart window':'Focus chart window'}>{panel.minimized?'□':'▣'} {name} · {TIMEFRAMES.find((x)=>x[1]===panel.tf)?.[0]||`${panel.tf}s`}</button>
      })}
    </nav>
    <footer className="bottom"><span>PURE CHART LABS · RESEARCH WORKSPACE</span><span>Public market data only · No trade execution · CSV and cached history stay in this browser</span></footer>
  </main>
}
