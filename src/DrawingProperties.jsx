import React, { useEffect, useMemo, useState } from 'react'
import { calculatePositionStats } from './drawings.js'

const TYPE_LABELS = {
  trendline: 'Trend Line',
  vertical: 'Vertical Line',
  horizontal: 'Horizontal Line',
  fibonacci: 'Fibonacci Retracement',
  rectangle: 'Rectangle',
  long_position: 'Long Position',
  short_position: 'Short Position',
}

const pad = (value) => String(value).padStart(2, '0')
const toDateInput = (value) => {
  const seconds = Number(value) > 100000000000 ? Number(value) / 1000 : Number(value)
  if (!Number.isFinite(seconds)) return ''
  const date = new Date(seconds * 1000)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}
const fromDateInput = (value) => {
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed / 1000 : null
}
const pointLabel = (index, type) => type === 'long_position' || type === 'short_position'
  ? ['Entry', 'Stop loss', 'Take profit'][index] || `Point ${index + 1}`
  : index === 0 ? 'Point 1' : 'Point 2'

function draftFromDrawing(drawing) {
  return {
    ...drawing,
    name: drawing.name || TYPE_LABELS[drawing.type] || 'Drawing',
    color: drawing.color || '#4a9eff',
    lineWidth: Number.isFinite(drawing.lineWidth) ? drawing.lineWidth : 2,
    lineStyle: drawing.lineStyle || 'solid',
    opacity: Number.isFinite(drawing.opacity) ? drawing.opacity : 100,
    fill: drawing.fill !== false,
    fillOpacity: Number.isFinite(drawing.fillOpacity) ? drawing.fillOpacity : 15,
    hidden: drawing.hidden === true,
    locked: drawing.locked === true,
    allTimeframes: drawing.allTimeframes !== false,
    timeframes: Array.isArray(drawing.timeframes) ? drawing.timeframes : [],
    showPrice: drawing.showPrice !== false,
    showLabels: drawing.showLabels !== false,
  }
}

export default function DrawingProperties({ drawing, timeframeLabel, onApply, onCancel, onDelete }) {
  const [tab, setTab] = useState('style')
  const [draft, setDraft] = useState(() => draftFromDrawing(drawing))
  const [dirty, setDirty] = useState(false)

  useEffect(() => {
    setDraft(draftFromDrawing(drawing))
    setDirty(false)
    setTab('style')
  }, [drawing?.id])

  const update = (patch) => {
    setDraft((current) => ({ ...current, ...patch }))
    setDirty(true)
  }
  const points = useMemo(() => draft.points || [], [draft.points])
  const stats = draft.type === 'long_position' || draft.type === 'short_position'
    ? calculatePositionStats(draft.type === 'long_position' ? 'long' : 'short', points[0]?.price, points[1]?.price, points[2]?.price)
    : null

  if (!drawing) return null
  return <section className="drawing-properties" aria-label="Drawing properties">
    <header className="drawing-properties__head">
      <div>
        <span className="drawing-properties__eyebrow">DRAWING PROPERTIES</span>
        <strong>{draft.name}</strong>
      </div>
      <button className="drawing-properties__close" onClick={onCancel} aria-label="Close drawing properties">×</button>
    </header>
    <div className="drawing-properties__name-row">
      <label>Name<input value={draft.name} onChange={(e) => update({ name: e.target.value })} placeholder={TYPE_LABELS[draft.type] || 'Drawing'} /></label>
    </div>
    <nav className="drawing-properties__tabs" role="tablist" aria-label="Drawing property sections">
      {['style', 'coordinates', 'visibility'].map((item) => <button key={item} role="tab" aria-selected={tab === item} className={tab === item ? 'active' : ''} onClick={() => setTab(item)}>{item[0].toUpperCase() + item.slice(1)}</button>)}
    </nav>
    <div className="drawing-properties__body">
      {tab === 'style' && <div className="drawing-properties__fields">
        <div className="property-grid">
          <label>Color<input type="color" value={draft.color} onChange={(e) => update({ color: e.target.value })} /></label>
          <label>Line width<select value={draft.lineWidth} onChange={(e) => update({ lineWidth: Number(e.target.value) })}><option value="1">1 px</option><option value="2">2 px</option><option value="3">3 px</option><option value="4">4 px</option></select></label>
          <label>Line style<select value={draft.lineStyle} onChange={(e) => update({ lineStyle: e.target.value })}><option value="solid">Solid</option><option value="dashed">Dashed</option><option value="dotted">Dotted</option></select></label>
          <label>Opacity<span className="range-value">{draft.opacity}%</span><input type="range" min="10" max="100" value={draft.opacity} onChange={(e) => update({ opacity: Number(e.target.value) })} /></label>
        </div>
        {draft.type === 'rectangle' && <div className="property-group"><h4>Fill</h4><label className="check-row"><input type="checkbox" checked={draft.fill} onChange={(e) => update({ fill: e.target.checked })} /> Show background fill</label><label>Fill opacity<span className="range-value">{draft.fillOpacity}%</span><input type="range" min="0" max="80" value={draft.fillOpacity} onChange={(e) => update({ fillOpacity: Number(e.target.value) })} /></label></div>}
        {(draft.type === 'fibonacci' || draft.type === 'long_position' || draft.type === 'short_position') && <div className="property-group"><h4>Labels</h4><label className="check-row"><input type="checkbox" checked={draft.showLabels} onChange={(e) => update({ showLabels: e.target.checked })} /> Show labels</label><label className="check-row"><input type="checkbox" checked={draft.showPrice} onChange={(e) => update({ showPrice: e.target.checked })} /> Show prices</label></div>}
        {stats && <div className="drawing-stats"><span>Risk <b>{stats.risk == null ? '—' : stats.risk.toFixed(5)}</b></span><span>Reward <b>{stats.reward == null ? '—' : stats.reward.toFixed(5)}</b></span><span>R:R <b>{stats.ratio == null ? '—' : `1:${stats.ratio.toFixed(2)}`}</b></span></div>}
      </div>}
      {tab === 'coordinates' && <div className="drawing-properties__fields">
        {points.map((point, index) => <fieldset className="coordinate-group" key={index}><legend>{pointLabel(index, draft.type)}</legend><label>Time<input type="datetime-local" value={toDateInput(point.time ?? point.timestamp)} onChange={(e) => { const time = fromDateInput(e.target.value); if (time == null) return; const next = points.map((p, i) => i === index ? { ...p, time, timestamp: undefined } : p); update({ points: next }) }} /></label><label>Price<input type="number" step="any" value={point.price ?? ''} onChange={(e) => { const price = Number(e.target.value); const next = points.map((p, i) => i === index ? { ...p, price } : p); update({ points: next }) }} /></label></fieldset>)}
        {!points.length && <p className="property-empty">This drawing has no editable points.</p>}
      </div>}
      {tab === 'visibility' && <div className="drawing-properties__fields">
        <div className="property-group"><h4>Display</h4><label className="check-row"><input type="checkbox" checked={!draft.hidden} onChange={(e) => update({ hidden: !e.target.checked })} /> Visible</label><label className="check-row"><input type="checkbox" checked={!draft.locked} onChange={(e) => update({ locked: !e.target.checked })} /> Editable</label></div>
        <div className="property-group"><h4>Timeframes</h4><label className="check-row"><input type="checkbox" checked={draft.allTimeframes} onChange={(e) => update({ allTimeframes: e.target.checked })} /> Show on all timeframes</label><p className="property-help">The drawing is currently on <b>{timeframeLabel}</b>. Timeframe-specific rules will be applied when this option is off.</p></div>
      </div>}
    </div>
    <footer className="drawing-properties__footer"><button className="danger-text" onClick={onDelete}>Delete</button><span className="footer-spacer" /><button className="secondary-action" onClick={onCancel}>Cancel</button><button className="primary-action" disabled={!dirty} onClick={() => onApply(draft)}>Apply</button></footer>
  </section>
}
