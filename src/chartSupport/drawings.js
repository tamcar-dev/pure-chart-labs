export const DRAW_TOOLS = [
  { id: 'cursor', label: 'Cursor', icon: 'MousePointer2', points: 0 },
  { id: 'trendline', label: 'Trend Line', icon: 'PenLine', points: 2 },
  { id: 'vertical', label: 'Vertical Line', icon: 'BetweenVerticalStart', points: 1 },
  { id: 'horizontal', label: 'Horizontal Line', icon: 'Minus', points: 1 },
  { id: 'fibonacci', label: 'Fibonacci Retracement', icon: 'Rows3', points: 2 },
  { id: 'rectangle', label: 'Rectangle', icon: 'Square', points: 2 },
  { id: 'long_position', label: 'Long Position', icon: 'TrendingUp', points: 3 },
  { id: 'short_position', label: 'Short Position', icon: 'TrendingDown', points: 3 },
]

export const FIB_LEVELS = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1, 1.618]
export const DEFAULT_DRAW_COLOR = '#4a9eff'

export function createDrawing(type, points, color = DEFAULT_DRAW_COLOR) {
  return {
    id: `d_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    type,
    points,
    color,
    hidden: false,
    lineWidth: 2,
    lineStyle: 'solid',
    opacity: 100,
    fill: true,
    fillOpacity: 15,
    locked: false,
    allTimeframes: true,
    timeframes: [],
    showPrice: true,
    showLabels: true,
  }
}
