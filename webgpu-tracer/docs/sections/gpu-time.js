/**
 * 01 GPU time: the frame's GPU time composed of small digits, the page's fps on an odometer and its share of the
 * 60 fps budget; then the frame split by pass and each GPU channel split the same way, on one scale marked at
 * 16.67 ms. Hovering, focusing or pressing a pass lights it in every bar.
 */
import { BUDGET_MS, gpuTime, legend, passes } from '../data.js'
import { composeDigits, countTo, esc, fmtPct, h, odometer, onReveal, reduced, sectionHead } from '../fx.js'

const CHANNELS = [
  ['vertex', 'Vertex'],
  ['fragment', 'Fragment'],
  ['compute', 'Compute'],
]

// the frame bar grows over GROW_MS, eased out: timeAt(p) is the share of that time it takes to reach p of its length
const GROW_MS = 1700
const timeAt = (p) => 1 - Math.pow(1 - Math.min(1, Math.max(0, p)), 1 / 1.6)

// the header's ink, which colors the composed digits column by column
const INK = ['#5eead4', '#67e8f9', '#a5b4fc', '#f0abfc']

function inkAt(share) {
  const x = Math.min(1, Math.max(0, share)) * (INK.length - 1)
  const i = Math.min(INK.length - 2, Math.floor(x))
  const [a, b] = [INK[i], INK[i + 1]].map((hex) => parseInt(hex.slice(1), 16))
  const channel = (shift) => Math.round(((a >> shift) & 255) * (i + 1 - x) + ((b >> shift) & 255) * (x - i))
  return `rgb(${channel(16)} ${channel(8)} ${channel(0)})`
}

const ms2 = (ms) => `${ms.toFixed(2)} ms`

// each pass's legend entry: the longest passes have their own, the rest share the last
const slotOf = (i) => Math.min(i, legend.length - 1)
const rest = passes.slice(legend.length - 1)
const partsOf = (channel) =>
  legend.map((_, slot) =>
    passes.reduce((sum, pass, i) => sum + (slotOf(i) === slot ? (pass.channels?.[channel] ?? 0) : 0), 0),
  )
const PARTS = Object.fromEntries(CHANNELS.map(([key]) => [key, partsOf(key)]))

// one scale for every bar: past the budget by half, or the longest bar
const TOP = Math.max(BUDGET_MS * 1.5, gpuTime.frameMs, ...Object.values(gpuTime.channels))
const pct = (ms) => `${((Math.max(0, ms) / TOP) * 100).toFixed(3)}%`

// a legend entry's time, channel by channel
const splitOf = (slot) =>
  CHANNELS.map(([key, name]) => ({ name: name.toLowerCase(), ms: PARTS[key][slot] })).filter((part) => part.ms >= 0.005)

/**
 * A bar of `parts`, ms by legend entry, scaled to add up to `total`. Its segments grow one after another, left to
 * right, from `delay` over `duration`.
 */
function track(parts, total, { delay, duration, label }) {
  const sum = parts.reduce((all, ms) => all + Math.max(ms, 0), 0)
  let end = 0
  const segments = parts.map((ms, slot) => {
    const width = sum > 0 ? (total * Math.max(ms, 0)) / sum : 0
    const start = end
    end += width
    if (width <= 0) return ''
    const from = delay + timeAt(start / total) * duration
    const to = delay + timeAt(end / total) * duration
    const style = [
      `left:${pct(start)}`,
      `width:${pct(width)}`,
      `--c:${legend[slot].color}`,
      `--d:${Math.round(from)}ms`,
      `--t:${Math.max(30, Math.round(to - from))}ms`,
    ].join(';')
    return `<span class="gt-seg" data-pass="${slot}" style="${style}"></span>`
  })
  return `
    <div class="gt-track" role="img" aria-label="${esc(label)}">
      <span class="gt-zone" style="left:${pct(BUDGET_MS)}"></span>
      ${segments.join('')}
      <span class="gt-mark" style="left:${pct(BUDGET_MS)}"></span>
    </div>`
}

function row({ name, ms, parts, delay, duration, frame = false }) {
  const split = parts
    .map((part, slot) => (part >= 0.005 ? `${legend[slot].name} ${ms2(part)}` : ''))
    .filter(Boolean)
    .join(', ')
  return `
    <div class="gt-row${frame ? ' gt-row-frame' : ''}">
      <span class="gt-label">${name}</span>
      <span class="gt-ms">${ms2(ms)}</span>
      <div class="gt-bar">
        ${frame ? `<span class="gt-fps" style="left:${pct(BUDGET_MS)}" aria-hidden="true">60 fps</span>` : ''}
        ${track(parts, ms, { delay, duration, label: `${name}, ${ms2(ms)}: ${split}` })}
      </div>
      <span class="gt-over">${ms > BUDGET_MS ? fmtPct(ms / BUDGET_MS) : ''}</span>
    </div>`
}

// the headline: the frame's time, the page's fps and its share of the budget
function statsPanel() {
  const { fps, frameMs, budgetShare } = gpuTime
  const over = budgetShare > 1
  // the meter's full width is the frame, or the budget when the frame fits in it
  const budgetAt = over ? 100 / budgetShare : 100
  const filled = over ? budgetAt : budgetShare * 100
  const stats = h(`
    <div class="gt-stats">
      <div class="gt-stat gt-stat-frame panel corners" data-reveal>
        <div class="gt-stat-label">GPU time a frame</div>
        <div class="gt-stat-value">
          <span class="gt-matrix" role="img" aria-label="${ms2(frameMs)}"></span>
          <span class="gt-unit" aria-hidden="true">ms</span>
        </div>
        <div class="gt-stat-foot">timed by Instruments, frame by frame</div>
      </div>
      <div class="gt-stat panel" data-reveal style="--reveal-delay: 0.08s">
        <div class="gt-stat-label">frame rate</div>
        <div class="gt-stat-value">
          <span class="gt-big gt-fps-value" aria-hidden="true">${fps}</span>
          <span class="gt-unit" aria-hidden="true">fps</span>
          <span class="sr">${fps} fps</span>
        </div>
        <div class="gt-stat-foot">the page's own, without the recording</div>
      </div>
      <div class="gt-stat gt-stat-budget panel" data-reveal style="--reveal-delay: 0.16s">
        <div class="gt-stat-label">of the 60 fps budget</div>
        <div class="gt-stat-value">
          <span class="gt-big gt-pct${over ? ' over' : ''}" aria-hidden="true">${fmtPct(budgetShare)}</span>
          <span class="sr">${fmtPct(budgetShare)} of the 60 fps budget</span>
        </div>
        <div class="gt-meter" style="--in: ${filled.toFixed(2)}%; --budget: ${budgetAt.toFixed(2)}%" aria-hidden="true">
          <span class="gt-meter-in"></span>${over ? '<span class="gt-meter-over"></span>' : ''}
        </div>
        <div class="gt-stat-foot">${ms2(BUDGET_MS)} a frame keeps 60 fps</div>
      </div>
    </div>`)

  // the matrix keeps its composed size from the start: 5 cells a digit, 1 a point, 1 between characters
  const matrix = stats.querySelector('.gt-matrix')
  const text = frameMs.toFixed(2)
  const columns = [...text].reduce((sum, char) => sum + (char === '.' ? 1 : 5), text.length - 1)
  matrix.style.minWidth = `calc(var(--cell) * ${columns})`
  onReveal(stats, () => {
    const composed = composeDigits(matrix, text, { duration: 1500 })
    matrix.setAttribute('aria-label', ms2(frameMs))
    const drawn = Number(matrix.style.getPropertyValue('--cols')) || 1
    for (const [i, cell] of [...matrix.children].entries()) {
      cell.style.setProperty('--matrix-color', inkAt((i % drawn) / Math.max(1, drawn - 1)))
    }
    odometer(stats.querySelector('.gt-fps-value'), String(fps), { duration: 1500, delay: 200 })
    countTo(stats.querySelector('.gt-pct'), budgetShare * 100, {
      duration: 1500,
      delay: 350,
      format: (value) => `${Math.round(value)}%`,
    })
    return composed
  })
  return stats
}

// the frame and each channel, split by pass, with the legend between them
function graphPanel() {
  const { frameMs, channels } = gpuTime
  const cross = frameMs > BUDGET_MS ? timeAt(BUDGET_MS / frameMs) * GROW_MS : GROW_MS
  const frameParts = legend.map((entry) => entry.ms)
  const frameSum = frameParts.reduce((all, ms) => all + ms, 0)
  // when each legend entry's segment starts to grow in the frame bar
  let at = 0
  const starts = frameParts.map((ms) => {
    const start = timeAt(at / frameSum) * GROW_MS
    at += ms
    return start
  })

  const keys = legend.map((entry, slot) => {
    const split = splitOf(slot)
      .map((part) => `${part.name} ${ms2(part.ms)}`)
      .join(', ')
    return `
      <li style="--d:${Math.round(starts[slot])}ms">
        <button type="button" class="gt-key" data-pass="${slot}" aria-pressed="false" style="--c:${entry.color}"
          aria-label="${esc(`${entry.name}: ${ms2(entry.ms)} a frame, ${split}`)}">
          <span class="gt-sw"></span>
          <span class="gt-key-name">${esc(entry.name)}</span>
          <span class="gt-key-ms">${ms2(entry.ms)}</span>
        </button>
      </li>`
  })
  const channelRows = CHANNELS.map(([key, name], c) =>
    row({
      name,
      ms: channels[key],
      parts: PARTS[key],
      delay: GROW_MS * 0.55 + c * 140,
      duration: Math.max(380, GROW_MS * 0.8 * Math.sqrt(channels[key] / frameMs)),
    }),
  )
  const graph = h(`
    <div class="gt-graph panel corners" data-reveal style="--cross:${Math.round(cross)}ms">
      ${row({ name: 'Frame', ms: frameMs, parts: frameParts, delay: 0, duration: GROW_MS, frame: true })}
      <ul class="gt-legend" aria-label="The frame's passes">${keys.join('')}</ul>
      <div class="gt-channels">${channelRows.join('')}</div>
      <p class="gt-readout" aria-hidden="true"></p>
    </div>`)

  // the pass lit in every bar: the one under the pointer, else the focused key, else the pressed one
  const readout = graph.querySelector('.gt-readout')
  const lit = { hover: null, focus: null, pinned: null }
  let shown
  const describe = (slot) => {
    if (slot === null) return '<span class="dim">› hover, focus or tap a pass to trace it through every bar</span>'
    const entry = legend[slot]
    const split = splitOf(slot)
      .map((part) => `${part.name} <b>${part.ms.toFixed(2)}</b>`)
      .join(' · ')
    const members =
      slot === legend.length - 1 && rest.length > 0
        ? `<span class="faint"> · ${rest.map((pass) => esc(pass.name)).join(', ')}</span>`
        : ''
    const share = fmtPct(entry.ms / frameMs)
    return `<span class="gt-sw" style="--c:${entry.color}"></span><b>${esc(entry.name)}</b> <span class="dim">${ms2(entry.ms)}, ${share} of the frame ·</span> ${split}${members}`
  }
  const update = () => {
    const slot = lit.hover ?? lit.focus ?? lit.pinned
    if (slot === shown) return
    shown = slot
    graph.classList.toggle('has-lit', slot !== null)
    for (const item of graph.querySelectorAll('[data-pass]')) {
      item.classList.toggle('is-lit', Number(item.dataset.pass) === slot)
    }
    readout.innerHTML = describe(slot)
  }
  const pin = (slot) => {
    lit.pinned = lit.pinned === slot ? null : slot
    for (const key of graph.querySelectorAll('.gt-key')) {
      key.setAttribute('aria-pressed', String(Number(key.dataset.pass) === lit.pinned))
    }
    update()
  }
  const slotAt = (target) => {
    const item = target instanceof Element ? target.closest('[data-pass]') : null
    return item ? Number(item.dataset.pass) : null
  }
  graph.addEventListener('pointerover', (event) => {
    lit.hover = slotAt(event.target)
    update()
  })
  graph.addEventListener('pointerleave', () => {
    lit.hover = null
    update()
  })
  graph.addEventListener('focusin', (event) => {
    lit.focus = event.target.matches?.(':focus-visible') ? slotAt(event.target) : null
    update()
  })
  graph.addEventListener('focusout', () => {
    lit.focus = null
    update()
  })
  graph.addEventListener('click', (event) => {
    const slot = slotAt(event.target)
    if (slot !== null) pin(slot)
  })
  graph.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && lit.pinned !== null) pin(lit.pinned)
  })
  update()

  const grow = () => {
    graph.classList.add('is-grown')
    for (const key of graph.querySelectorAll('.gt-key')) {
      const slot = Number(key.dataset.pass)
      countTo(key.querySelector('.gt-key-ms'), legend[slot].ms, {
        decimals: 2,
        suffix: ' ms',
        delay: starts[slot],
        duration: 700,
      })
    }
    if (frameMs > BUDGET_MS) {
      countTo(graph.querySelector('.gt-row-frame .gt-over'), (frameMs / BUDGET_MS) * 100, {
        from: 100,
        delay: cross,
        duration: Math.max(200, GROW_MS - cross),
        format: (value) => `${Math.round(value)}%`,
      })
    }
  }
  if (reduced) grow()
  else onReveal(graph, grow)
  return graph
}

export function mount(el) {
  el.append(
    sectionHead({
      index: '01',
      name: 'GPU time',
      detail: `the page ran at ${gpuTime.fps} fps · │ marks ${ms2(BUDGET_MS)}, 60 fps`,
      lede: "How long the GPU takes to draw a frame, timed by Xcode's Instruments.",
    }),
    statsPanel(),
    graphPanel(),
  )
}
