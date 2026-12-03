/**
 * 04 Shaders: the costliest shaders in gpudebug's replay of one frame. A table of their time and what holds each back,
 * a profile card of the shader under the pointer, a table of each unit's load, then the glossary. The counters table,
 * the row linking and the glossary are shared with the Limits.
 */
import { sectionHead, headWithNeeds, onReveal, scramble, h, esc, bar, fmtBytes, fmtPct, reduced } from '../fx.js'
import { shaders, glossary } from '../data.js'

const DIGITS = '0123456789'
export const BOUND = 0.5 // a unit at this share of its peak holds its shader or pass back
const SHOWN = 0.1 // a unit gets a column from this share, or as a row's busiest of its kind
const STEP = 120 // ms between rows filling in
const MARKS = '¹²³⁴⁵⁶⁷⁸⁹'

// the counters' units in the report's order: `head` under its group's rule, `name` on its own
export const UNITS = [
  { key: 'f32', kind: 'math', group: 'math', head: 'F32', name: 'F32' },
  { key: 'f16', kind: 'math', group: 'math', head: 'F16', name: 'F16' },
  { key: 'integer', kind: 'math', group: 'math', head: 'integer', name: 'integer math' },
  { key: 'complex', kind: 'math', group: 'math', head: 'complex', name: 'complex math' },
  { key: 'branching', kind: 'branching', head: 'branching', name: 'branching' },
  { key: 'textureReads', kind: 'memory', group: 'texture', head: 'reads', name: 'texture reads' },
  { key: 'textureWrites', kind: 'memory', group: 'texture', head: 'writes', name: 'texture writes' },
  { key: 'textureCache', kind: 'memory', group: 'texture', head: 'cache', name: 'texture cache' },
  { key: 'l1', kind: 'memory', group: 'cache', head: 'L1', name: 'L1 cache' },
  { key: 'lastLevelCache', kind: 'memory', group: 'cache', head: 'last level', name: 'last level cache' },
  { key: 'deviceMemory', kind: 'memory', head: 'device memory', name: 'device memory' },
]

const GLOSS = new Map(glossary)
// the text every memory unit's verdict shares
const MEMORY_TEXT = glossary.find(([, text]) => text.startsWith('that memory unit'))?.[1]

const LEDE = `webgpu-trace captures one frame and replays it with macOS’s <code>gpudebug</code>, which names the shaders
  each pass runs.`

// what a verdict means, and what to do about it
function plainWords(heldBy) {
  if (heldBy === 'math') {
    return [
      'Its math units ran at half their peak or more: it computes more than it fetches.',
      'Do less math: simpler formulas, values worked out once instead of per pixel, F16 where precision allows.',
    ]
  }
  if (heldBy === 'branching') {
    return [
      'Its control flow ran at half its peak or more: ifs and loops that neighbouring threads take differently.',
      'Branch less, or make neighbours take the same path, as sorting alike work together does.',
    ]
  }
  if (heldBy === 'waiting') {
    return [
      'No unit reached half its peak: its threads mostly waited, on memory or for work.',
      'Find what it waits on: its occupancy tells how many threads it kept in flight to hide the wait.',
    ]
  }
  return [
    `Its ${heldBy} ran at half its peak or more: it moves more data than that unit keeps up with.`,
    'Move less data: smaller formats, fewer or nearer samples, lower resolution.',
  ]
}

/** A verdict's kind, which colors it: math, branching, waiting, else memory. */
export const verdictKind = (heldBy) => (['math', 'branching', 'waiting'].includes(heldBy) ? heldBy : 'memory')

/** A verdict as a colored tag. */
export const verdictTag = (heldBy) =>
  `<span class="cn-verdict" data-kind="${verdictKind(heldBy)}">${esc(heldBy)}</span>`

// a load's weight: bright from BOUND, dim under it, faint under SHOWN
const toneOf = (value) => (value >= BOUND ? 'hi' : value >= SHOWN ? 'mid' : 'lo')

/** The units that get a column: those some row has at SHOWN or more, or as its busiest of its kind. */
export function shownUnits(rows) {
  return UNITS.filter((unit) =>
    rows.some((row) => {
      const value = row.load[unit.key]
      if (value === undefined) return false
      if (value >= SHOWN) return true
      const rivals = UNITS.filter((other) => other.kind === unit.kind).map((other) => row.load[other.key] ?? 0)
      return value > 0 && value === Math.max(...rivals)
    }),
  )
}

// each shown unit's head, and its group where another of the group shows
function headsOf(units) {
  return units.map((unit) => {
    const grouped = Boolean(unit.group) && units.some((other) => other !== unit && other.group === unit.group)
    return { unit, group: grouped ? unit.group : '', head: grouped ? unit.head : unit.name }
  })
}

// the ruled group names over related columns
function groupRow(heads) {
  let cells = '<td></td>'
  for (let i = 0; i < heads.length;) {
    const { group } = heads[i]
    let span = 1
    while (group && heads[i + span]?.group === group) span++
    cells += group
      ? `<th scope="colgroup" colspan="${span}" class="group"><span>${esc(group)}</span></th>`
      : '<td></td>'
    i += span
  }
  return `<tr class="cn-groups">${cells}<td></td></tr>`
}

// a row's occupancy: `x% of y%` where the GPU allowed less than all, with its footnote's mark
function occupancyCell(row) {
  if (!Number.isFinite(row.occupancy)) return '<td></td>'
  const max = row.occupancyMax
  const of = max ? `<span class="cn-of"> of ${fmtPct(max)}</span>` : ''
  const mark = row.footnote ? `<sup class="cn-mark">${MARKS[row.footnote - 1] ?? '⁺'}</sup>` : ''
  const bold = row.heldBy === 'waiting' ? ' cn-occ-bold' : ''
  const num = `<span class="cn-num" data-num>${fmtPct(row.occupancy)}</span>`
  return `<td class="cn-cell cn-occ${bold}" data-v="${row.occupancy}" style="--v:${row.occupancy};--max:${max ?? 1}">
    <span class="cn-meter" aria-hidden="true"></span>${num}${of}${mark}</td>`
}

/**
 * The counters table: a row per shader or pass, `nameOf` its name, a column per shown unit with its load as a share
 * of its peak over a tiny meter, under ruled group names, then its occupancy. Rows carry `data-i` for linkRows.
 */
export function countersTable(rows, { label, nameOf, caption }) {
  const heads = headsOf(shownUnits(rows))
  const body = rows.map((row, i) => {
    const cells = heads.map(({ unit }) => {
      const value = row.load[unit.key]
      if (value === undefined) return '<td></td>'
      return `<td class="cn-cell" data-tone="${toneOf(value)}" data-v="${value}" style="--v:${value}">
        <span class="cn-meter" aria-hidden="true"></span><span class="cn-num" data-num>${fmtPct(value)}</span></td>`
    })
    const name = `<th scope="row">${esc(nameOf(row))}</th>`
    return `<tr data-i="${i}" style="--i:${i}">${name}${cells.join('')}${occupancyCell(row)}</tr>`
  })
  const headCells = heads.map(({ head }) => `<th scope="col">${esc(head)}</th>`).join('')
  return h(`
    <table class="tt cn">
      <caption class="cn-sr">${esc(caption)}</caption>
      <thead>
        ${groupRow(heads)}
        <tr><th scope="col">${esc(label)}</th>${headCells}<th scope="col">occupancy</th></tr>
      </thead>
      <tbody>${body.join('')}</tbody>
    </table>`)
}

/**
 * Lights the rows of `tables` that share a `data-i` together: the one under the pointer or focus, else the picked one,
 * which a click or tap sets. `onChange(i)` hears the lit index; `aria-pressed` buttons in rows follow the pick.
 */
export function linkRows(tables, { picked = null, onChange = () => {} } = {}) {
  let hot = null
  let shown
  const paint = () => {
    const current = hot ?? picked
    for (const table of tables) {
      for (const tr of table.querySelectorAll('tbody tr[data-i]')) {
        const i = Number(tr.dataset.i)
        tr.classList.toggle('is-current', i === current)
        tr.classList.toggle('is-picked', i === picked)
        tr.querySelector('button[aria-pressed]')?.setAttribute('aria-pressed', String(i === picked))
      }
    }
    if (current !== shown && current !== null) onChange(current)
    shown = current
  }
  const indexOf = (target) => {
    const tr = target.closest?.('tbody tr[data-i]')
    return tr ? Number(tr.dataset.i) : null
  }
  for (const table of tables) {
    table.addEventListener('pointerover', (event) => {
      const i = indexOf(event.target)
      if (i !== null && i !== hot) ((hot = i), paint())
    })
    table.addEventListener('pointerleave', () => ((hot = null), paint()))
    table.addEventListener('focusin', (event) => {
      const i = indexOf(event.target)
      if (i !== null) ((hot = i), paint())
    })
    table.addEventListener('focusout', () => ((hot = null), paint()))
    table.addEventListener('click', (event) => {
      const i = indexOf(event.target)
      if (i !== null) ((picked = i), paint())
    })
  }
  paint()
}

/**
 * Fills `table`'s rows in one by one, their digits decoding, once `container` scrolls into view; at once when the
 * reader prefers reduced motion.
 */
export function fillRows(container, table, { step = STEP } = {}) {
  table.classList.add('cn-fill')
  table.style.setProperty('--step', `${step}ms`)
  if (reduced) return table.classList.add('is-live')
  onReveal(
    container,
    () => {
      table.classList.add('is-live')
      table.querySelectorAll('tbody tr').forEach((tr, i) => {
        setTimeout(() => {
          for (const num of tr.querySelectorAll('[data-num]')) {
            scramble(num, num.textContent, { duration: 480, glyphs: DIGITS })
          }
        }, i * step)
      })
    },
    { threshold: 0.15 },
  )
}

/**
 * The glossary terms of `rows`: their footnotes, their verdicts, the time marks they use, the percentages (`where`
 * they were measured), the occupancy and spills. Each is `[term, text, kind]`, kind coloring the term.
 */
export function termsOf(rows, { where, footnotes = {} }) {
  const terms = []
  for (const [n, text] of Object.entries(footnotes)) {
    if (rows.some((row) => String(row.footnote) === n)) terms.push([MARKS[n - 1] ?? '⁺', text, 'note'])
  }
  const order = ['math', 'branching', 'memory', 'waiting']
  const verdicts = [...new Set(rows.map((row) => row.heldBy))]
  verdicts.sort((a, b) => order.indexOf(verdictKind(a)) - order.indexOf(verdictKind(b)))
  for (const word of verdicts) {
    const text = GLOSS.get(word) ?? (verdictKind(word) === 'memory' ? MEMORY_TEXT : null)
    if (text) terms.push([word, text, verdictKind(word)])
  }
  for (const mark of ['~', '*']) if (rows.some((row) => row.mark === mark)) terms.push([mark, GLOSS.get(mark), 'mark'])
  terms.push(['percentages', `${GLOSS.get('percentages')}, ${where}`, 'term'])
  if (rows.some((row) => Number.isFinite(row.occupancy))) terms.push(['occupancy', GLOSS.get('occupancy'), 'term'])
  if (rows.some((row) => row.spills > 0)) terms.push(['▲ spills', GLOSS.get('▲ spills'), 'warn'])
  return terms
}

/** `terms` as a definition list, each term in its kind's color. */
export const glossaryList = (terms) =>
  `<dl class="cn-gloss">${terms
    .map(([term, text, kind]) => `<dt data-kind="${kind}">${esc(term)}</dt><dd>${esc(text)}</dd>`)
    .join('')}</dl>`

// the first table: each shader's stage, time with its mark and a bar, verdict, calls, instructions, registers, spills
function costTable(rows) {
  const most = Math.max(...rows.map((row) => row.ms))
  const body = rows.map((row, i) => {
    const mark = row.mark ? `<span class="sh-mark">${esc(row.mark)}</span>` : ''
    const time = `<span class="sh-ms">${mark}<span data-num>${row.ms.toFixed(2)} ms</span></span>`
    return `
      <tr data-i="${i}" style="--i:${i};--bar-delay:${i * STEP + 160}ms">
        <th scope="row"><button type="button" class="sh-pick" aria-pressed="false">${esc(row.name)}</button></th>
        <td class="sh-stage">${esc(row.stage)}</td>
        <td class="sh-time">${time}${bar(row.ms / most, 'var(--fuchsia-deep)', 'sh-bar')}</td>
        <td class="sh-held">${verdictTag(row.heldBy)}</td>
        <td><span data-num>${row.calls}</span></td>
        <td><span data-num>${esc(row.instructions)}</span></td>
        <td><span data-num>${row.registers}</span></td>
        <td class="sh-spills">${row.spills > 0 ? `▲ <span data-num>${fmtBytes(row.spills)}</span>` : ''}</td>
      </tr>`
  })
  return h(`
    <table class="tt cn sh-costs">
      <caption class="cn-sr">The costliest shaders: their stage, GPU time a frame, what holds each back, calls,
        instructions, registers and spills. Pick one to see its profile.</caption>
      <thead>
        <tr>
          <th scope="col">shader</th><th scope="col">stage</th><th scope="col" class="sh-time-head">time</th>
          <th scope="col" class="sh-held">held back by</th><th scope="col">calls</th><th scope="col">instructions</th>
          <th scope="col">registers</th><th scope="col">spills</th>
        </tr>
      </thead>
      <tbody>${body.join('')}</tbody>
    </table>`)
}

// the profile card: who the shader is, what holds it back in plain words, and its units' loads against the 50% line
function profileCard() {
  const chart = UNITS.map((unit, i) => {
    const previous = UNITS[i - 1]
    const gap = previous && (previous.group ?? previous.key) !== (unit.group ?? unit.key) ? ' data-gap' : ''
    return `<span class="sh-unit"${gap}>${esc(unit.name)}</span>
      <span class="sh-track" data-kind="${unit.kind}"${gap}><span class="sh-fill" data-key="${unit.key}"></span></span>
      <span class="sh-val"${gap} data-key="${unit.key}"></span>`
  }).join('')
  const el = h(`
    <aside class="sh-card panel corners" data-reveal aria-label="Shader profile">
      <div class="sh-card-info">
        <p class="sh-kicker"><span class="sh-led" aria-hidden="true"></span>profile</p>
        <h3 class="sh-name"></h3>
        <p class="sh-meta"></p>
        <p class="sh-held-label">held back by</p>
        <p class="sh-held-word"></p>
        <p class="sh-why"></p>
        <p class="sh-todo"></p>
        <p class="sh-spill" hidden></p>
      </div>
      <div class="sh-card-chart">
        <p class="sh-chart-title">
          <span>each unit’s load, of its peak</span>
          <span class="sh-chart-key"><i></i>holds it back from 50%</span>
        </p>
        <div class="sh-chart" role="img">
          ${chart}
          <span class="sh-line" aria-hidden="true"><span>50%</span></span>
        </div>
        <div class="sh-occ">
          <p class="sh-occ-text"><span class="sh-occ-label">occupancy</span> <span class="sh-occ-value"></span></p>
          <span class="sh-gauge" aria-hidden="true">
            <span class="sh-gauge-max"></span><span class="sh-gauge-fill"></span>
          </span>
          <p class="sh-occ-note"></p>
        </div>
      </div>
      <p class="cn-sr" aria-live="polite"></p>
    </aside>`)
  const $ = (selector) => el.querySelector(selector)
  const fills = new Map([...el.querySelectorAll('.sh-fill')].map((fill) => [fill.dataset.key, fill]))
  const values = new Map([...el.querySelectorAll('.sh-val')].map((value) => [value.dataset.key, value]))

  const show = (row) => {
    const name = $('.sh-name')
    name.textContent = row.name
    name.classList.remove('is-flash')
    void name.offsetWidth
    name.classList.add('is-flash')
    const calls = `${row.calls} ${row.calls === 1 ? 'call' : 'calls'}`
    $('.sh-meta').innerHTML = `<span class="sh-chip">${esc(row.stage)}</span>
      <span class="sh-meta-time">${esc(row.mark ?? '')}${row.ms.toFixed(2)} ms</span>
      <span class="sh-meta-rest">${calls} · ${esc(row.instructions)} instructions · ${row.registers} registers</span>`
    $('.sh-held-word').innerHTML = verdictTag(row.heldBy)
    const [why, todo] = plainWords(row.heldBy)
    $('.sh-why').textContent = why
    $('.sh-todo').innerHTML = `<span class="sh-arrow" aria-hidden="true">→</span> ${esc(todo)}`
    const spill = $('.sh-spill')
    spill.hidden = !(row.spills > 0)
    if (row.spills > 0) {
      spill.innerHTML = `<b>▲ spills ${fmtBytes(row.spills)}</b> a thread: ${esc(GLOSS.get('▲ spills'))}`
    }

    for (const unit of UNITS) {
      const value = row.load[unit.key] ?? 0
      fills.get(unit.key).style.setProperty('--v', value)
      fills.get(unit.key).classList.toggle('is-over', value >= BOUND)
      values.get(unit.key).textContent = fmtPct(value)
      values.get(unit.key).dataset.tone = toneOf(value)
    }
    const loads = UNITS.map((unit) => `${unit.name} ${fmtPct(row.load[unit.key] ?? 0)}`).join(', ')
    $('.sh-chart').setAttribute('aria-label', `${row.name}, ${row.stage}, each unit's load of its peak: ${loads}`)

    const max = row.occupancyMax
    $('.sh-occ-value').innerHTML = `<b>${fmtPct(row.occupancy)}</b>${max ? ` of ${fmtPct(max)}` : ''}${
      row.footnote ? `<sup>${MARKS[row.footnote - 1]}</sup>` : ''
    }`
    $('.sh-gauge').style.cssText = `--v:${row.occupancy};--max:${max ?? 1}`
    const note = row.footnote
      ? `${MARKS[row.footnote - 1]} ${shaders.footnotes[row.footnote]}`
      : max
        ? `${fmtPct(max)}: the most the GPU allowed it`
        : ''
    $('.sh-occ-note').textContent = note
    $('.cn-sr').textContent = `${row.name}, ${row.stage}: held back by ${row.heldBy}.`
  }
  return { el, show }
}

export function mount(el) {
  const rows = shaders.rows
  el.append(headWithNeeds(sectionHead({ index: '04', name: 'Shaders', detail: shaders.detail, lede: LEDE })))

  const costs = costTable(rows)
  const board = h(`
    <div class="term sh-board" data-reveal>
      <div class="term-bar"><span>gpudebug</span><span class="sh-bar-note">replay of one captured frame</span></div>
      <div class="sh-board-body">
        <div class="scroll-x"></div>
        <p class="sh-hint"><span aria-hidden="true">↳</span> point at a shader, or pick one, to see its profile</p>
      </div>
    </div>`)
  board.querySelector('.scroll-x').append(costs)

  const card = profileCard()

  const counters = countersTable(rows, {
    label: 'shader',
    nameOf: (row) => row.name,
    caption: "Each shader's load on each GPU unit, as a share of its peak, and its occupancy",
  })
  const countersBoard = h(`
    <div class="term sh-board" data-reveal>
      <div class="term-bar"><span>counters</span><span class="sh-bar-note">each unit’s load, of its peak</span></div>
      <div class="sh-board-body"><div class="scroll-x"></div></div>
    </div>`)
  countersBoard.querySelector('.scroll-x').append(counters)

  const terms = termsOf(rows, { where: "in gpudebug's replay", footnotes: shaders.footnotes })
  const notes = h(`
    <div class="sh-gloss panel" data-reveal>
      <p class="sh-label">glossary</p>
      ${glossaryList(terms)}
    </div>`)

  el.append(board, card.el, countersBoard, notes)

  // the card as tall as its tallest profile, measured on a hidden copy at its width, so pointing at another shader
  // moves nothing under it
  const ghost = profileCard()
  ghost.el.removeAttribute('data-reveal')
  ghost.el.setAttribute('aria-hidden', 'true')
  ghost.el.classList.add('sh-ghost')
  el.append(ghost.el)
  let measured = 0
  const fit = () => {
    const width = card.el.offsetWidth
    if (!width || width === measured) return
    measured = width
    ghost.el.style.width = `${width}px`
    let tallest = 0
    for (const row of rows) {
      ghost.show(row)
      tallest = Math.max(tallest, ghost.el.offsetHeight)
    }
    card.el.style.minHeight = `${tallest}px`
  }
  fit()
  addEventListener('resize', fit)
  // again once the web font is in, which sets the lines' widths
  document.fonts?.ready.then(() => {
    measured = 0
    fit()
  })

  linkRows([costs, counters], { picked: 0, onChange: (i) => card.show(rows[i]) })
  fillRows(board, costs)
  fillRows(countersBoard, counters, { step: 90 })
}
