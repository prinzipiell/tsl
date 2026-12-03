/**
 * 03 Effects: an oscilloscope of the recording switching each effect off and on at full speed, the frame's time
 * dropping by the effect's cost while it's off. A playhead sweeps it, and the current effect's cost rolls on an
 * odometer. Then each effect's cost and how it was given, beside the three ways to give effects.
 */
import { BUDGET_MS, effects, gpuTime, passes, run } from '../data.js'
import { esc, h, odometer, onReveal, reduced, scramble, sectionHead } from '../fx.js'

const ROWS = effects.rows
const ROUNDS = effects.rounds
const PER = ROUNDS * 2 // an effect's blocks: off, then on, each round
const FRAMES = 18 // frames drawn in a block
const BLOCK_MS = 640 // a block's time on screen
const HOLD_MS = 2600 // the finished recording's time on screen before it plays again
const BASE = gpuTime.frameMs

// the recording's blocks of frames: a first with every effect on, then each effect off and on in turn
const BLOCKS = [{ group: -1, off: false, round: 0 }]
for (const [group] of ROWS.entries()) {
  for (let round = 1; round <= ROUNDS; round++) BLOCKS.push({ group, off: true, round }, { group, off: false, round })
}
const groupStart = (group) => 1 + group * PER
const groupOf = (block) => Math.max(0, BLOCKS[Math.min(block, BLOCKS.length - 1)].group)

// the scope's ms range
const LOW = Math.floor(Math.min(BUDGET_MS, BASE - Math.max(...ROWS.map((row) => row.ms))) - 2)
const HIGH = Math.ceil(BASE + 5)

// a seeded generator, so every loop draws the same recording
function random(seed) {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// every frame's time: less the effect's cost while it's off, a spike as each switch rebuilds pipelines, and noise
const SAMPLES = (() => {
  const rand = random(20261126)
  const count = BLOCKS.length * FRAMES
  const values = new Float32Array(count + 1)
  for (let i = 0; i <= count; i++) {
    const block = BLOCKS[Math.min(BLOCKS.length - 1, Math.floor(i / FRAMES))]
    const frame = i % FRAMES
    let ms = block.off ? BASE - ROWS[block.group].ms : BASE
    if (frame === 0 && i > 0 && i < count) ms += 2.2 + rand() * 1.8
    else if (frame === 1 && i > 1) ms += rand() * 0.8
    ms += (rand() + rand() - 1) * 0.42 + Math.sin(i * 0.31) * 0.12
    values[i] = ms
  }
  return values
})()

const valueAt = (t) => {
  const x = Math.min(SAMPLES.length - 1, Math.max(0, t * FRAMES))
  const i = Math.floor(x)
  const next = SAMPLES[Math.min(SAMPLES.length - 1, i + 1)]
  return SAMPLES[i] + (next - SAMPLES[i]) * (x - i)
}

const RGB = {
  teal: '94, 234, 212',
  mint: '204, 251, 241',
  fuchsia: '240, 171, 252',
  red: '248, 113, 113',
  slate: '148, 163, 184',
}
const rgba = (rgb, alpha) => `rgba(${rgb}, ${alpha})`
const DIM = '#94a3b8'
const FAINT = '#5b6b7a'
const font = (weight, size) => `${weight} ${size}px 'JetBrains Mono', ui-monospace, Menlo, monospace`

/** The scope on `canvas`: `resize()` matches its pixels to its box, `draw(t)` draws the recording up to block `t`. */
function scope(canvas) {
  const ctx = canvas.getContext('2d')
  let width = 0
  let height = 0
  let dpr = 1

  function resize() {
    const rect = canvas.getBoundingClientRect()
    dpr = Math.min(window.devicePixelRatio || 1, 2.5)
    width = rect.width
    height = rect.height
    canvas.width = Math.max(1, Math.round(width * dpr))
    canvas.height = Math.max(1, Math.round(height * dpr))
  }

  // a label on a dark backing, so it reads over the trace
  function tag(text, x, y, color, align = 'left') {
    const textWidth = ctx.measureText(text).width
    const from = align === 'right' ? x - textWidth : x
    ctx.fillStyle = 'rgba(2, 4, 5, 0.78)'
    ctx.fillRect(from - 5, y - 9, textWidth + 10, 18)
    ctx.fillStyle = color
    ctx.textAlign = align
    ctx.fillText(text, x, y)
  }

  function draw(t) {
    if (!ctx || width < 2 || height < 2) return
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, width, height)
    const narrow = width < 560
    const left = narrow ? 30 : 42
    const right = narrow ? 8 : 14
    const top = 34
    const bottom = height - 26
    const plotW = width - left - right
    const unit = Math.max(36, Math.min(76, plotW / 12)) // a block's width
    const offset = Math.max(0, t * unit - plotW * (narrow ? 0.62 : 0.7))
    const xOf = (blocks) => left + blocks * unit - offset
    const yOf = (ms) => bottom - ((ms - LOW) / (HIGH - LOW)) * (bottom - top)
    const head = xOf(t)
    const now = Math.min(BLOCKS.length - 1, Math.floor(t))
    const current = groupOf(now)

    // the ms grid, labelled in the gutter
    ctx.font = font(400, 10.5)
    ctx.textBaseline = 'middle'
    ctx.textAlign = 'right'
    ctx.lineWidth = 1
    for (let ms = Math.ceil(LOW / 5) * 5; ms <= HIGH; ms += 5) {
      const y = Math.round(yOf(ms)) + 0.5
      ctx.strokeStyle = rgba(RGB.slate, 0.08)
      ctx.beginPath()
      ctx.moveTo(left, y)
      ctx.lineTo(width - right, y)
      ctx.stroke()
      ctx.fillStyle = DIM
      ctx.fillText(String(ms), left - 8, y)
    }
    ctx.fillText('ms', left - 8, top - 12)

    ctx.save()
    ctx.beginPath()
    ctx.rect(left, 0, plotW, height)
    ctx.clip()

    // the blocks: off ones tinted, each labelled under the plot
    const first = Math.max(0, Math.floor(offset / unit))
    const last = Math.min(BLOCKS.length - 1, Math.floor((offset + plotW) / unit))
    ctx.textAlign = 'center'
    ctx.textBaseline = 'alphabetic'
    for (let i = first; i <= last; i++) {
      const block = BLOCKS[i]
      const x0 = xOf(i)
      const started = i < t
      if (block.off) {
        ctx.fillStyle = rgba(RGB.fuchsia, started ? 0.075 : 0.03)
        ctx.fillRect(x0, top, unit, bottom - top)
      }
      const edge = i <= 1 || (i - 1) % PER === 0
      const x = Math.round(x0) + 0.5
      ctx.strokeStyle = edge ? rgba(RGB.teal, 0.22) : rgba(RGB.slate, 0.08)
      ctx.setLineDash(edge ? [] : [2, 3])
      ctx.beginPath()
      ctx.moveTo(x, top)
      ctx.lineTo(x, bottom + (edge ? 6 : 0))
      ctx.stroke()
      ctx.setLineDash([])
      ctx.font = font(block.off ? 700 : 400, 10.5)
      ctx.fillStyle = block.off ? rgba(RGB.fuchsia, started ? 0.95 : 0.35) : started ? DIM : FAINT
      ctx.fillText(i === 0 ? 'all on' : block.off ? 'off' : 'on', x0 + unit / 2, height - 9)
    }

    // each effect's name over its blocks, held in view while any of them is
    ctx.font = font(700, 11)
    ctx.textBaseline = 'middle'
    ctx.textAlign = 'center'
    for (const [group, row] of ROWS.entries()) {
      const x0 = xOf(groupStart(group)) + 4
      const x1 = xOf(groupStart(group) + PER) - 4
      if (x1 < left || x0 > width - right) continue
      const reached = t >= groupStart(group)
      const live = reached && group === current
      const y = 15.5
      const textWidth = ctx.measureText(row.name).width
      const from = Math.max(x0, left + 4)
      const to = Math.min(x1, width - right - 4)
      let gapFrom = (x0 + x1) / 2
      let gapTo = gapFrom
      if (to - from > textWidth + 16) {
        const center = Math.min(Math.max((x0 + x1) / 2, from + textWidth / 2 + 8), to - textWidth / 2 - 8)
        ctx.fillStyle = live ? `rgb(${RGB.mint})` : reached ? rgba(RGB.teal, 0.7) : rgba(RGB.slate, 0.4)
        ctx.fillText(row.name, center, y)
        gapFrom = center - textWidth / 2 - 7
        gapTo = center + textWidth / 2 + 7
      }
      ctx.strokeStyle = live ? rgba(RGB.teal, 0.8) : reached ? rgba(RGB.teal, 0.3) : rgba(RGB.slate, 0.18)
      ctx.beginPath()
      ctx.moveTo(x0, y + 6)
      ctx.lineTo(x0, y)
      ctx.lineTo(gapFrom, y)
      ctx.moveTo(gapTo, y)
      ctx.lineTo(x1, y)
      ctx.lineTo(x1, y + 6)
      ctx.stroke()
    }

    // the 60 fps line
    const budgetY = Math.round(yOf(BUDGET_MS)) + 0.5
    ctx.strokeStyle = rgba(RGB.red, 0.5)
    ctx.setLineDash([4, 4])
    ctx.beginPath()
    ctx.moveTo(left, budgetY)
    ctx.lineTo(width - right, budgetY)
    ctx.stroke()
    ctx.setLineDash([])
    ctx.font = font(500, 10.5)
    ctx.textAlign = 'right'
    ctx.textBaseline = 'bottom'
    ctx.fillStyle = rgba(RGB.red, 0.85)
    ctx.fillText('60 fps', width - right - 4, budgetY - 4)

    // the trace up to the playhead, older frames dimmer, like a phosphor fading
    const end = Math.min(SAMPLES.length - 1, Math.floor(t * FRAMES))
    const start = Math.max(0, first * FRAMES - 1)
    if (t > 0 && end >= start) {
      const line = new Path2D()
      line.moveTo(xOf(start / FRAMES), yOf(SAMPLES[start]))
      for (let i = start + 1; i <= end; i++) line.lineTo(xOf(i / FRAMES), yOf(SAMPLES[i]))
      line.lineTo(head, yOf(valueAt(t)))
      const area = new Path2D(line)
      area.lineTo(head, bottom)
      area.lineTo(xOf(start / FRAMES), bottom)
      area.closePath()
      const glow = ctx.createLinearGradient(0, top, 0, bottom)
      glow.addColorStop(0, rgba(RGB.teal, 0.14))
      glow.addColorStop(1, rgba(RGB.teal, 0))
      ctx.fillStyle = glow
      ctx.fill(area)
      const phosphor = ctx.createLinearGradient(head - plotW * 0.85, 0, head, 0)
      phosphor.addColorStop(0, rgba(RGB.teal, 0.22))
      phosphor.addColorStop(0.8, rgba(RGB.teal, 0.9))
      phosphor.addColorStop(1, `rgb(${RGB.mint})`)
      ctx.lineJoin = 'round'
      ctx.lineCap = 'round'
      ctx.strokeStyle = rgba(RGB.teal, 0.12)
      ctx.lineWidth = 6
      ctx.stroke(line)
      ctx.strokeStyle = phosphor
      ctx.lineWidth = 1.6
      ctx.stroke(line)
      ctx.lineWidth = 1
    }

    // the drop in the latest off block of the current effect: from the on level, by its cost
    const block = BLOCKS[now]
    const marked = block.off ? (t - now >= 0.35 ? now : now - 2) : now - 1
    if (block.group >= 0 && marked >= 1 && BLOCKS[marked].off && BLOCKS[marked].group === block.group) {
      const cost = ROWS[block.group].ms
      const x0 = xOf(marked)
      const yOn = yOf(BASE)
      const yOff = yOf(BASE - cost)
      ctx.strokeStyle = rgba(RGB.mint, 0.55)
      ctx.setLineDash([2, 3])
      ctx.beginPath()
      ctx.moveTo(x0 - unit * 0.4, yOn)
      ctx.lineTo(x0 + unit, yOn)
      ctx.stroke()
      ctx.setLineDash([])
      const x = Math.round(x0 + unit * 0.5) + 0.5
      ctx.font = font(700, 11)
      ctx.textBaseline = 'middle'
      const fuchsia = `rgb(${RGB.fuchsia})`
      if (yOff - yOn > 16) {
        ctx.strokeStyle = fuchsia
        ctx.beginPath()
        ctx.moveTo(x, yOn + 3)
        ctx.lineTo(x, yOff - 3)
        ctx.moveTo(x - 3.5, yOff - 8)
        ctx.lineTo(x, yOff - 3)
        ctx.lineTo(x + 3.5, yOff - 8)
        ctx.stroke()
        tag(`−${cost.toFixed(2)} ms`, x + 9, (yOn + yOff) / 2, fuchsia)
      } else {
        tag(cost > 0 ? `−${cost.toFixed(2)} ms` : 'no change', x + 9, yOn + 14, fuchsia)
      }
    }

    // the playhead, the frame under it and its time
    if (t > 0) {
      const value = valueAt(t)
      const y = yOf(value)
      const sweep = ctx.createLinearGradient(head - 48, 0, head, 0)
      sweep.addColorStop(0, rgba(RGB.teal, 0))
      sweep.addColorStop(1, rgba(RGB.teal, 0.1))
      ctx.fillStyle = sweep
      ctx.fillRect(head - 48, top, 48, bottom - top)
      const x = Math.round(head) + 0.5
      ctx.strokeStyle = rgba(RGB.mint, 0.75)
      ctx.beginPath()
      ctx.moveTo(x, top - 5)
      ctx.lineTo(x, bottom)
      ctx.stroke()
      ctx.fillStyle = `rgb(${RGB.mint})`
      ctx.beginPath()
      ctx.moveTo(x - 4, top - 9)
      ctx.lineTo(x + 4, top - 9)
      ctx.lineTo(x, top - 4)
      ctx.closePath()
      ctx.fill()
      ctx.fillStyle = rgba(RGB.teal, 0.25)
      ctx.beginPath()
      ctx.arc(head, y, 7, 0, Math.PI * 2)
      ctx.fill()
      ctx.fillStyle = `rgb(${RGB.mint})`
      ctx.beginPath()
      ctx.arc(head, y, 3, 0, Math.PI * 2)
      ctx.fill()
      ctx.font = font(700, 11)
      ctx.textBaseline = 'middle'
      tag(`${value.toFixed(1)} ms`, head - 13, Math.max(top + 9, y - 17), `rgb(${RGB.mint})`, 'right')
    }
    ctx.restore()

    // what scrolls out fades at the plot's left edge
    if (offset > 0) {
      ctx.save()
      ctx.globalCompositeOperation = 'destination-out'
      const fade = ctx.createLinearGradient(left, 0, left + 28, 0)
      fade.addColorStop(0, 'rgba(0, 0, 0, 1)')
      fade.addColorStop(1, 'rgba(0, 0, 0, 0)')
      ctx.fillStyle = fade
      ctx.fillRect(left, 0, 28, height)
      ctx.restore()
    }
  }

  return { resize, draw }
}

// the scale the report gives the Passes and Effects rows: past the budget by half, or the longest row
const SCALE = Math.max(BUDGET_MS * 1.5, ...passes.map((pass) => pass.ms), ...ROWS.map((row) => row.ms))
const pct = (ms) => `${((Math.max(0, ms) / SCALE) * 100).toFixed(3)}%`
const spreadOf = (row) => (row.spread > 0 ? `±${row.spread.toFixed(2)}` : '')

// how an effect was given: its tag's text and kind
const SOURCES = {
  export: ['exported', 'export'],
  '--toggle': ['--toggle', 'toggle'],
  '--hide': ['--hide', 'hide'],
}
const tagOf = (source) => {
  const [text, kind] = SOURCES[source] ?? [source, 'export']
  return `<span class="fx-tag fx-tag-${kind}">${esc(text)}</span>`
}

// JavaScript, its keywords, strings, comments and calls colored
const TOKENS = /(\/\/.*$)|('[^']*')|\b(export|const|let|true|false)\b|(=>)|\b([A-Za-z_$][\w$]*)(?=\()/gm
function highlight(code) {
  let out = ''
  let last = 0
  for (const match of code.matchAll(TOKENS)) {
    const kind = match[1] ? 'c' : match[2] ? 's' : match[3] || match[4] ? 'k' : 'f'
    out += `${esc(code.slice(last, match.index))}<span class="tok-${kind}">${esc(match[0])}</span>`
    last = match.index + match[0].length
  }
  return out + esc(code.slice(last))
}

const named = (source) => ROWS.filter((row) => row.source === source).map((row) => row.name)
const flagOf = (flag, name) => run.command.match(new RegExp(`${flag}=\\S+`))?.[0] ?? `${flag}=${name}`
const camel = (name) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+([a-z0-9])/g, (_, letter) => letter.toUpperCase())
    .replace(/[^a-zA-Z0-9]/g, '')

// the three ways to give effects, each with its code and flag
function waysHtml() {
  const toggled = named('--toggle')[0] ?? 'Bloom'
  const hidden = named('--hide')[0] ?? 'Trees'
  const ways = [
    {
      source: 'export',
      title: 'Export an effects object',
      code: 'export const effects = {\n  Bloom: (enabled) => {\n    params.bloom = enabled\n    buildPostProcessing()\n  },\n}',
      flag: '<span class="dim">no flag: it finds the export</span>',
      text: "From the page's module script, one switch per effect the demo starts with on. A Vite build drops the export, so use <code>--toggle</code> on a build.",
    },
    {
      source: '--toggle',
      title: 'Toggle a checkbox',
      code: `gui.add(params, '${toggled}')`,
      flag: `<span class="fx-flag-toggle">${esc(flagOf('--toggle', toggled))}</span>`,
      text: 'Clicks the checkbox with that label, from lil-gui or any HTML. <code>--toggle=Bloom/Enabled</code> picks the one labelled Enabled in the Bloom folder.',
    },
    {
      source: '--hide',
      title: 'Hide three.js objects',
      code: `${camel(hidden)}.name = '${hidden}'`,
      flag: `<span class="fx-flag-hide">${esc(flagOf('--hide', hidden))}</span>`,
      text: 'Costs the visibility of the three.js objects with those names, separated by commas.',
    },
  ]
  // as tabs, one card at a time, so the column stays as short as the costs beside it
  const tabs = ways
    .map(
      (way, i) => `<button type="button" role="tab" id="fx-tab-${i}" aria-controls="fx-way-${i}"
        aria-selected="${i === 0}" tabindex="${i === 0 ? 0 : -1}">${tagOf(way.source)}</button>`,
    )
    .join('')
  return `
    <h3 data-reveal><span class="faint" aria-hidden="true">//</span> three ways to give effects</h3>
    <div class="fx-ways" data-reveal>
    <div class="fx-tabs" role="tablist" aria-label="Ways to give effects">${tabs}</div>
    ${ways
      .map((way, i) => {
        const names = named(way.source)
        return `
      <article class="fx-way" id="fx-way-${i}" role="tabpanel" aria-labelledby="fx-tab-${i}"${i ? ' hidden' : ''}>
        <h4>${way.title}</h4>
        <pre class="fx-code"><code>${highlight(way.code)}</code></pre>
        <div class="fx-flagline"><span class="sign" aria-hidden="true">$</span> webgpu-trace page.html ${way.flag}</div>
        <p>${way.text}</p>
        ${names.length > 0 ? `<p class="fx-way-run"><span class="dim">this run ·</span> ${names.map(esc).join(', ')}</p>` : ''}
      </article>`
      })
      .join('')}
    </div>`
}

function costsPanel() {
  const quiet = ROWS.filter((row) => row.ms === 0).map((row) => row.name)
  const rows = ROWS.map(
    (row, i) => `
      <tr role="row" class="fx-row" style="--d:${i * 90}ms">
        <th role="rowheader" scope="row" class="fx-name">${esc(row.name)}</th>
        <td role="cell" class="fx-ms">${row.ms.toFixed(2)} ms</td>
        <td role="cell" class="fx-pm">${spreadOf(row)}</td>
        <td role="cell" class="fx-bar">
          <span class="fx-track" aria-hidden="true">
            <span class="fx-fill" style="width:${pct(row.ms)};--d:${i * 90 + 100}ms"></span>
            <span class="fx-mark" style="left:${pct(BUDGET_MS)}"></span>
          </span>
        </td>
        <td role="cell" class="fx-given">${tagOf(row.source)}</td>
      </tr>`,
  )
  return h(`
    <div class="fx-body">
      <div class="fx-costs panel corners" data-reveal>
        <div class="scroll-x">
          <table class="tt fx-table" role="table">
            <caption class="sr">Each effect's cost: how much the frame's time changes with it on against off</caption>
            <thead role="rowgroup">
              <tr role="row">
                <th role="columnheader" scope="col">effect</th>
                <th role="columnheader" scope="col" class="fx-ms">cost</th>
                <th role="columnheader" scope="col" class="fx-pm"><span aria-hidden="true">±</span><span class="sr">margin of error</span></th>
                <th role="columnheader" scope="col" class="fx-bar">
                  <span class="sr">bar</span>
                  <span class="fx-head-track" aria-hidden="true"><span class="fx-fps" style="left:${pct(BUDGET_MS)}">60 fps</span></span>
                </th>
                <th role="columnheader" scope="col" class="fx-given">given as</th>
              </tr>
            </thead>
            <tbody role="rowgroup">${rows.join('')}</tbody>
          </table>
        </div>
        ${
          quiet.length > 0
            ? `<p class="fx-caption">${esc(quiet.join(', '))} changes the frame by less than its noise, so it prints as 0.</p>`
            : ''
        }
      </div>
      <aside class="fx-side">${waysHtml()}</aside>
    </div>`)
}

function scopePanel() {
  const first = ROWS[0]
  const summary = `The frame's time while the recording switches each effect off and on ${ROUNDS} times: ${ROWS.map(
    (row) => `${row.name} ${row.ms > 0 ? `drops it by ${row.ms.toFixed(2)} ms` : 'changes it by nothing measurable'}`,
  ).join(', ')}.`
  return h(`
    <div class="fx-scope panel corners" data-reveal>
      <div class="fx-top">
        <span class="fx-rec"><i aria-hidden="true"></i>REC</span>
        <span class="fx-top-title">frame time · each effect off and on ${ROUNDS}× · full speed</span>
        <button type="button" class="fx-play" aria-label="Pause the recording">
          <span class="fx-play-icon" aria-hidden="true">❚❚</span><span class="fx-play-text" aria-hidden="true">pause</span>
        </button>
      </div>
      <div class="fx-readout" aria-hidden="true">
        <div class="fx-now">
          <span class="fx-cap">switching</span>
          <div class="fx-now-line">
            <span class="fx-now-name">${esc(first.name)}</span>
            <span class="fx-state" data-state="on">all on</span>
            <span class="fx-round">before switching</span>
          </div>
        </div>
        <div class="fx-cost">
          <span class="fx-cap">its cost</span>
          <div class="fx-cost-line">
            <span class="fx-cost-value">${first.ms.toFixed(2)}</span>
            <span class="fx-cost-unit">ms</span>
            <span class="fx-spread">${spreadOf(first)}</span>
          </div>
        </div>
      </div>
      <div class="fx-screen"><canvas role="img" aria-label="${esc(summary)}"></canvas></div>
      <div class="fx-legend" aria-hidden="true">
        <span><i class="fx-key-off"></i>effect off</span>
        <span><i class="fx-key-on"></i>on</span>
        <span><i class="fx-key-trace"></i>frame time</span>
        <span><i class="fx-key-fps"></i>60 fps</span>
        <span><b class="fx-key-spike">⌃</b>each switch rebuilds pipelines</span>
      </div>
      <div class="fx-chips" role="group" aria-label="Show an effect's rounds">
        ${ROWS.map(
          (row, i) => `
          <button type="button" class="fx-chip" data-group="${i}"${i === 0 ? ' aria-current="true"' : ''}
            aria-label="${esc(`${row.name}, ${row.ms.toFixed(2)} ms`)}">
            <span class="fx-chip-name">${esc(row.name)}</span>
            <span class="fx-chip-ms">${row.ms.toFixed(2)}</span>
            <span class="fx-chip-bar" aria-hidden="true"></span>
          </button>`,
        ).join('')}
      </div>
    </div>`)
}

export function mount(el) {
  el.append(
    sectionHead({
      index: '03',
      name: 'Effects',
      detail: effects.detail,
      lede: "What each effect costs: webgpu-trace switches it off and on while it records, and measures how much the frame's GPU time changes.",
    }),
  )
  const panel = scopePanel()
  const body = costsPanel()
  el.append(panel, body)

  // the ways' tabs: a click picks one, ← and → move between them
  const tabs = [...body.querySelectorAll('[role="tab"]')]
  const pick = (tab) => {
    for (const other of tabs) {
      const on = other === tab
      other.setAttribute('aria-selected', String(on))
      other.tabIndex = on ? 0 : -1
      body.querySelector(`#${other.getAttribute('aria-controls')}`).hidden = !on
    }
  }
  for (const [i, tab] of tabs.entries()) {
    tab.addEventListener('click', () => pick(tab))
    tab.addEventListener('keydown', (event) => {
      const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key]
      if (!step) return
      const next = tabs[(i + step + tabs.length) % tabs.length]
      pick(next)
      next.focus()
    })
  }

  // the cost table's bars grow as it comes into view
  const table = body.querySelector('.fx-table')
  const tableRows = [...table.querySelectorAll('.fx-row')]
  if (reduced) table.classList.add('is-on')
  else onReveal(body.querySelector('.fx-costs'), () => table.classList.add('is-on'))

  const screen = panel.querySelector('.fx-screen')
  const view = scope(screen.querySelector('canvas'))
  const nameEl = panel.querySelector('.fx-now-name')
  const stateEl = panel.querySelector('.fx-state')
  const roundEl = panel.querySelector('.fx-round')
  const costEl = panel.querySelector('.fx-cost-value')
  const spreadEl = panel.querySelector('.fx-spread')
  const chips = [...panel.querySelectorAll('.fx-chip')]
  const playButton = panel.querySelector('.fx-play')

  // `t` is the playhead's place in blocks; reduced motion starts paused, on the first effect's rounds
  let t = reduced ? groupStart(1) - 1e-6 : 0
  let playing = !reduced
  let visible = false
  let revealed = false
  let frame = 0
  let last = 0
  let holdUntil = 0
  let shownGroup = 0
  let shownState = ''

  // the readout, chips and table follow the playhead
  function show() {
    const block = Math.min(BLOCKS.length - 1, Math.floor(t))
    const group = groupOf(block)
    const finished = t >= BLOCKS.length
    if (group !== shownGroup) {
      shownGroup = group
      const row = ROWS[group]
      scramble(nameEl, row.name, { duration: 420 })
      odometer(costEl, row.ms.toFixed(2), { duration: 900, stagger: 70 })
      spreadEl.textContent = spreadOf(row)
      for (const [i, chip] of chips.entries()) {
        if (i === group) chip.setAttribute('aria-current', 'true')
        else chip.removeAttribute('aria-current')
      }
      for (const [i, tr] of tableRows.entries()) tr.classList.toggle('is-now', i === group)
    }
    const state = `${block}:${finished}`
    if (state !== shownState) {
      shownState = state
      const { off, round } = BLOCKS[block]
      stateEl.dataset.state = finished ? 'done' : off ? 'off' : 'on'
      stateEl.textContent = finished ? 'done' : block === 0 ? 'all on' : off ? 'off' : 'on'
      roundEl.textContent = finished
        ? `${ROWS.length} effects, ${ROUNDS} rounds each`
        : block === 0
          ? 'before switching'
          : `round ${round} of ${ROUNDS}`
    }
    for (const [i, chip] of chips.entries()) {
      chip.style.setProperty('--p', Math.min(1, Math.max(0, (t - groupStart(i)) / PER)).toFixed(3))
    }
    view.draw(t)
  }

  function loop(now) {
    frame = 0
    const dt = Math.min(64, now - last)
    last = now
    if (t < BLOCKS.length) t = Math.min(BLOCKS.length, t + dt / BLOCK_MS)
    else if (!holdUntil) holdUntil = now + HOLD_MS
    else if (now >= holdUntil) {
      holdUntil = 0
      t = 0
    }
    show()
    if (playing && visible) frame = requestAnimationFrame(loop)
  }
  const start = () => {
    if (frame || !playing || !visible || !revealed) return
    last = performance.now()
    frame = requestAnimationFrame(loop)
  }
  const stop = () => {
    cancelAnimationFrame(frame)
    frame = 0
  }

  const label = () => {
    panel.classList.toggle('is-paused', !playing)
    playButton.setAttribute('aria-label', playing ? 'Pause the recording' : 'Play the recording')
    playButton.querySelector('.fx-play-icon').textContent = playing ? '❚❚' : '▶\uFE0E'
    playButton.querySelector('.fx-play-text').textContent = playing ? 'pause' : 'play'
  }
  playButton.addEventListener('click', () => {
    playing = !playing
    revealed = true
    holdUntil = 0
    if (playing && t >= BLOCKS.length) t = 0
    label()
    if (playing) start()
    else stop()
  })
  // a chip plays its effect from its first round, or shows all its rounds while paused
  for (const [group, chip] of chips.entries()) {
    chip.addEventListener('click', () => {
      holdUntil = 0
      t = playing ? groupStart(group) : groupStart(group + 1) - 1e-6
      show()
    })
  }

  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting
    if (visible) start()
    else stop()
  }).observe(screen)
  new ResizeObserver(() => {
    view.resize()
    view.draw(t)
  }).observe(screen)
  document.fonts?.ready.then(() => view.draw(t))

  label()
  if (reduced) {
    shownGroup = -1
    show()
  }
  onReveal(panel, () => {
    revealed = true
    if (!reduced) {
      // the readout decodes in as the scope comes into view
      shownGroup = -1
      shownState = ''
      show()
    }
    start()
  })
}
