/**
 * Shaders: every shader of the frame in gpudebug's replay, a list to pick one from beside the picked one's
 * detail. The list gives each one's stage, time, share of the frame and what holds it back; / focuses its search, its
 * buttons filter it by stage and pass, it sorts by time, instructions, registers or spills, and ↑/↓ or j/k move the
 * pick. The detail gives the pick's time and how it was taken, the passes it ran in, its size, what holds it back, its
 * units' load and its occupancy, and where on screen its draws shaded in the heatmaps' passes, which a click opens.
 * The table view gives every shader's units as a heat grid, as the console's table.
 *
 * A shader's key, in #shader=<key> and select('shader', key), is its name, or `<name>/<stage>` where another of its
 * stages shares the name, like Grass/fragment: a bare name picks the costliest of that name.
 *
 * window.shaderUnits shares the units' columns, the heat grid, the occupancy and the glossary with the Limits.
 */
const T = DATA.terms
const UNITS = T.units
const MARKS = '¹²³⁴⁵⁶⁷⁸⁹'
const HEAT = 0.4 // a heat cell's share of its kind's color for each % of load, which keeps its digits legible
const pct = (value) => `${value.toFixed(0)}%`
const kindOf = (name) => UNITS.kinds[name] ?? 'memory'
const rank = (name) => (UNITS.order.includes(name) ? UNITS.order.indexOf(name) : UNITS.order.length)

// `names` in the console's order, each `{ name, group, head }`: under its group's name where another of the group is
// among them, else by its whole name
function headsOf(names) {
  const sorted = [...names].sort((a, b) => rank(a) - rank(b))
  return sorted.map((name) => {
    const [group, short] = UNITS.groups[name] ?? []
    const grouped = Boolean(group) && sorted.some((other) => other !== name && UNITS.groups[other]?.[0] === group)
    return { name, group: grouped ? group : '', head: grouped ? short : (UNITS.names[name] ?? name) }
  })
}

// the units of `rows`' limits that get a column, as report.js limitColumns: a row's busiest of its kind, or at
// otherShown or more
function shownUnits(rows) {
  const shown = new Set()
  for (const { limits } of rows) {
    const kinds = new Set()
    for (const unit of (limits?.limiters ?? []).toSorted((a, b) => b.value - a.value)) {
      if (!kinds.has(kindOf(unit.name)) || unit.value >= T.otherShown) shown.add(unit.name)
      kinds.add(kindOf(unit.name))
    }
  }
  return headsOf(shown)
}

// a load as the console prints it: bold from bound, faint under otherShown
const loadHtml = (value) =>
  value >= T.bound
    ? `<b>${pct(value)}</b>`
    : value < T.otherShown
      ? `<span class="faint">${pct(value)}</span>`
      : pct(value)

// what holds `row` back, in its kind's color
function verdictHtml(row) {
  const verdict = verdictOf(row)
  return verdict ? `<span style="color:${KIND_COLORS[row.bound] ?? 'var(--dim)'}">${esc(verdict.word)}</span>` : ''
}

/**
 * The occupancy of `limits`, as report.js limitColumns has it, `{ value, target, lowered, text }`: `target` the most
 * the GPU allowed, where under targetShown, and `lowered` the influences of influenceShown or more that lowered it.
 * Null without one.
 */
function occupancyOf(limits) {
  if (!Number.isFinite(limits?.occupancy)) return null
  // averaged over the same samples, the occupancy can read a hair over its target
  const most = Math.max(limits.target ?? Number.NaN, limits.occupancy)
  const target = most < T.targetShown ? most : null
  const lowered = target === null ? [] : (limits.influences ?? []).filter((one) => one.value >= T.influenceShown)
  const text = `${pct(limits.occupancy)}${target === null ? '' : ` of ${pct(target)}`}`
  return { value: limits.occupancy, target, lowered, text }
}

// a mark for each footnote's text, ¹ for the first, and their glossary entries
function footnotes() {
  const texts = []
  const mark = (text) => {
    if (!texts.includes(text)) texts.push(text)
    return MARKS[texts.indexOf(text)] ?? '⁺'
  }
  return { mark, entries: () => texts.map((text, i) => [MARKS[i] ?? '⁺', text]) }
}

// the glossary terms of `rows`, as report.js termsOf, each `[term, text, bound]`: their verdicts, the `marks` they
// use, the percentages and occupancy where they have counters, their spills and the threads their registers allow
function termsOf(rows, { percentages, marks = [] }) {
  const terms = Object.entries(T.verdicts).flatMap(([bound, [word, text]]) => {
    const words = new Set(rows.filter((row) => row.bound === bound).map((row) => word ?? row.verdict))
    return [...words].map((term) => [term, text, bound])
  })
  terms.push(...marks)
  if (rows.some((row) => row.limits?.limiters.length > 0)) terms.push(['percentages', percentages])
  if (rows.some((row) => Number.isFinite(row.limits?.occupancy))) terms.push(T.occupancy)
  if (rows.some((row) => row.spilled > 0)) terms.push(T.spills)
  if (rows.some((row) => row.threads)) terms.push(T.threads)
  return terms
}

// `terms` as the console's glossary: each term, a verdict in its kind's color and a warning in amber, then its meaning
function glossaryHtml(terms) {
  const lines = terms.map(([term, text, bound]) => {
    const style = term.startsWith('▲') ? 'class="warn"' : `style="color:${KIND_COLORS[bound] ?? 'var(--text)'}"`
    return `<p class="dim"><span ${style}>${esc(term)}</span> ${esc(text)}</p>`
  })
  return lines.length ? `<div style="display:grid;gap:2px;margin-top:14px">${lines.join('')}</div>` : ''
}

/**
 * `rows`, each `{ key, label, limits, bound, verdict }` with `label` in HTML, as the console's units table: the `lead`
 * columns, `{ head, cell(row), right, wide }`, those without cells left out, a column for each of shownUnits', its
 * cells shaded by their loads in their kind's color, under their groups' names, then the occupancy, its footnotes
 * marked through `notes` (footnotes()), as `mark(row)` marks the row's label.
 */
function heatTable(rows, { label, lead, notes, mark = () => '' }) {
  const marks = rows.map(mark)
  const columns = lead.filter((column) => rows.some((row) => column.cell(row)))
  const units = shownUnits(rows)
  const occupied = rows.some((row) => occupancyOf(row.limits))
  const runs = []
  for (const unit of units) {
    if (unit.group && runs.at(-1)?.group === unit.group) runs.at(-1).span++
    else runs.push({ group: unit.group, span: 1 })
  }
  const blank = (span) => `<td colspan="${span}" style="border:0"></td>`
  const group = (run) =>
    run.group ? `<th scope="colgroup" colspan="${run.span}" style="text-align:center">${esc(run.group)}</th>` : blank(1)
  const groups = units.some((unit) => unit.group)
    ? `<tr>${blank(1 + columns.length)}${runs.map(group).join('')}${occupied ? blank(1) : ''}</tr>`
    : ''
  const th = (head, right = false) => `<th scope="col"${right ? ' class="num"' : ''}>${esc(head)}</th>`
  const heads = [
    th(label),
    ...columns.map((column) => th(column.head, column.right)),
    ...units.map((u) => th(u.head, true)),
  ]
  if (occupied) heads.push(th('occupancy', true))
  const body = rows.map((row, i) => {
    const cells = columns.map((column) => {
      const attributes = `${column.right ? ' class="num"' : ''}${column.wide ? ' style="width:100%"' : ''}`
      return `<td${attributes}>${column.cell(row)}</td>`
    })
    for (const { name } of units) {
      const value = row.limits?.limiters.find((unit) => unit.name === name)?.value
      const shade = `color-mix(in srgb, ${KIND_COLORS[kindOf(name)]} ${(value * HEAT).toFixed(0)}%, transparent)`
      cells.push(
        Number.isFinite(value) ? `<td class="num" style="background:${shade}">${loadHtml(value)}</td>` : '<td></td>',
      )
    }
    if (occupied) {
      const occupancy = occupancyOf(row.limits)
      const [lowered] = occupancy?.lowered ?? []
      const note = lowered ? notes.mark(`the most it allowed, lowered by ${lowered.name}`) : ''
      const text = occupancy && row.bound === 'waiting' ? `<b>${occupancy.text}</b>` : (occupancy?.text ?? '')
      cells.push(`<td class="num">${text}${note}</td>`)
    }
    return `<tr data-key="${esc(row.key)}"><td>${row.label}${marks[i]}</td>${cells.join('')}</tr>`
  })
  return `<div class="scroll"><table><thead>${groups}<tr>${heads.join('')}</tr></thead>
    <tbody>${body.join('')}</tbody></table></div>`
}

window.shaderUnits = { KIND_COLORS, headsOf, shownUnits, loadHtml, verdictHtml, occupancyOf, footnotes, termsOf }
Object.assign(window.shaderUnits, { glossaryHtml, heatTable })

const SHADERS = (DATA.shaders ?? []).toSorted((a, b) => b.ms - a.ms)
const VIEW = 'webgpu-trace-shaders-view' // the view picked, in storage
const SHOT = 360 // the most columns of a thumbnail's canvas
const DIMMED = 0.35 // the opacity of the other draws' pixels in a thumbnail
const PERCENTAGES = "each unit's load, of its peak, in gpudebug's replay"
const MIXED = "its loads and occupancy include those of the shaders that ran with it: gpudebug can't measure them apart"
const STEPS = { ArrowDown: 1, j: 1, ArrowUp: -1, k: -1, Home: -Infinity, End: Infinity }
// the list's orders, the costliest first: each one's value, and its column where it isn't time
const SORTS = {
  time: { value: (shader) => shader.ms },
  instructions: {
    value: (shader) => shader.executed ?? 0,
    cell: (shader) => (shader.executed > 0 ? fmt.count(shader.executed) : ''),
  },
  registers: {
    value: (shader) => shader.registers ?? 0,
    cell: (shader) => (shader.registers > 0 ? String(shader.registers) : ''),
  },
  spills: {
    value: (shader) => shader.spilled ?? 0,
    cell: (shader) => (shader.spilled > 0 ? `<span class="warn">▲ ${fmt.bytes(shader.spilled)}</span>` : ''),
  },
}

const keyOf = (shader) =>
  SHADERS.some((other) => other !== shader && other.name === shader.name)
    ? `${shader.name}/${shader.stage}`
    : shader.name
const shaderOf = (key) =>
  SHADERS.find((shader) => keyOf(shader) === key || `${shader.name}/${shader.stage}` === key) ??
  SHADERS.find((shader) => shader.name === key) ??
  null
const shareOf = (value) => (value >= 0.01 ? fmt.pct(value) : '<1%')

// report.js shaderLines' footnote, for a shader that has the same numbers as others of its pass
const numbersOf = ({ limiters, occupancy, target, influences }) =>
  JSON.stringify([limiters, occupancy, target, influences])
function sharedNote(shader) {
  if (!shader.limits?.shared) return ''
  const numbers = numbersOf(shader.limits)
  const alike = SHADERS.filter((other) => other.limits?.shared && numbersOf(other.limits) === numbers)
  if (alike.length < 2) return ''
  const passes = [...new Set(alike.flatMap((other) => other.passes ?? []))]
  const whose = passes.length === 1 ? `the whole ${passes[0]} pass's` : "their whole pass's"
  return `${whose} loads and occupancy: gpudebug can't measure its shaders apart`
}

// the heatmaps' passes with draws named after `shader`: those draws' indices in the draws map, their share of the
// pass's cost and of its pixels, and their cost per pixel against the pass's, where measured
function spotsOf(shader) {
  return (DATA.heatmaps ?? []).flatMap((map) => {
    const list = map.draws?.list ?? []
    const index = list.flatMap((draw, i) => (draw.name === shader.name ? [i + 1] : []))
    if (index.length === 0) return []
    const draws = index.map((i) => list[i - 1])
    const sum = (of) => draws.reduce((total, draw) => total + (of(draw) || 0), 0)
    const cost = sum((draw) => draw.share)
    // a draw's share of the pass's sampled pixels: its share of the cost over its cost per pixel
    const sampled = sum((draw) => (draw.perPixel > 0 ? draw.share / draw.perPixel : 0))
    const perPixel = draws.some((draw) => draw.measured) && sampled > 0 ? cost / sampled : null
    return [{ map, index, cost, pixels: sum((draw) => draw.pixels), perPixel }]
  })
}

// the share of each cell of a `width` by `height` thumbnail that a spot's draws shaded, and that the others did
const covers = new Map()
function coverOf({ map, index }, width, height) {
  const key = `${map.pass}\0${index}\0${width}`
  if (!covers.has(key)) {
    const cover = mapPixels(map.draws.src, { index: true }).then(({ width: w, height: h, values }) => {
      if (!w || !h) return null
      const [lit, rest, count] = [0, 0, 0].map(() => new Float32Array(width * height))
      const wanted = new Uint8Array(65536)
      for (const i of index) wanted[i] = 1
      const columns = Uint32Array.from({ length: w }, (_, x) => Math.min(width - 1, Math.floor((x * width) / w)))
      for (let y = 0, p = 0; y < h; y++) {
        const row = Math.min(height - 1, Math.floor((y * height) / h)) * width
        for (let x = 0; x < w; x++, p++) {
          const cell = row + columns[x]
          count[cell]++
          if (wanted[values[p]]) lit[cell]++
          else if (values[p]) rest[cell]++
        }
      }
      for (let cell = 0; cell < count.length; cell++) {
        if (count[cell] === 0) continue
        lit[cell] = Math.sqrt(lit[cell] / count[cell]) // thin draws still show
        rest[cell] = (rest[cell] / count[cell]) * DIMMED
      }
      return { lit, rest }
    })
    covers.set(key, cover)
  }
  return covers.get(key)
}

// a thumbnail's cover, the spot's draws in magenta over the others, dimmed
const rgbOf = (color) => [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16) || 0)
function paint(canvas, { lit, rest }) {
  const context = canvas.getContext('2d')
  const image = context.createImageData(canvas.width, canvas.height)
  const [on, off] = [rgbOf(cssVar('--magenta')), rgbOf(cssVar('--faint'))]
  for (let cell = 0, p = 0; cell < lit.length; cell++, p += 4) {
    const alpha = lit[cell] + rest[cell]
    if (alpha <= 0) continue
    for (let c = 0; c < 3; c++) image.data[p + c] = (on[c] * lit[cell] + off[c] * rest[cell]) / alpha
    image.data[p + 3] = Math.min(1, alpha) * 255
  }
  context.putImageData(image, 0, 0)
}

// the units' loads, each a bar to its peak with bound marked, grouped and named as the console's columns
function unitsHtml(limits) {
  const values = new Map(limits.limiters.map((unit) => [unit.name, unit.value]))
  let last = ''
  const units = headsOf(values.keys()).map(({ name, group, head }) => {
    const value = values.get(name)
    const weight = (text) => (value >= T.bound ? `<b>${text}</b>` : text)
    const faint = value < T.otherShown ? ' faint' : ''
    const shown = weight(esc(head))
    const label = group
      ? `<span class="faint">${group === last ? '' : esc(group)}</span><span class="${faint}">${shown}</span>`
      : `<span class="span${faint}">${shown}</span>`
    last = group
    const load = bar(value / 100, KIND_COLORS[kindOf(name)], T.bound / 100)
    return `${label}${load}<span class="num${faint}">${weight(pct(value))}</span>`
  })
  return `<div class="units">${units.join('')}</div>`
}

// the picked shader's detail, under its title
function detailHtml(shader, spots) {
  const [mark = '', how = "its pass's own time"] = T.how[shader.how] ?? []
  const total = SHADERS.reduce((sum, other) => sum + other.ms, 0)
  const shares = [
    'a frame',
    DATA.frameMs > 0 ? `${fmt.pct(shader.ms / DATA.frameMs)} of the frame` : '',
    SHADERS.length > 1 ? `${fmt.pct(shader.ms / total)} of the shaders' time` : '',
  ]
  const time = `<div>
    <p><b>${esc(mark)}${fmt.ms(shader.ms)}</b> <span class="dim">${shares.filter(Boolean).join(' · ')}</span></p>
    <p class="faint">${esc(`${mark} ${how}`.trim())}</p>
  </div>`
  const chip = (pass) => `<a class="ref chip" href="${href('pass', pass)}" data-pass="${esc(pass)}">
    <span class="sw" style="--c:${passColor(pass)}"></span>${esc(pass)}</a>`
  const ran = shader.passes?.length
    ? `<div><p class="faint">ran in</p><p class="row">${shader.passes.map(chip).join('')}</p></div>`
    : ''
  const count = (value) => (value > 0 ? fmt.count(value) : '—')
  const stats = [
    ['calls', shader.calls > 0 ? shader.calls : '—'],
    ['instructions run', count(shader.executed)],
    ['run per call', shader.calls > 0 ? count(shader.executed / shader.calls) : '—'],
    ['instructions compiled', shader.instructions > 0 ? shader.instructions : '—'],
    ['registers', shader.registers > 0 ? shader.registers : '—'],
    ['spills', SORTS.spills.cell(shader) || 'none'],
  ].map(([term, value]) => `<div><dt class="faint">${term}</dt><dd><b>${value}</b></dd></div>`)
  const spills =
    shader.spilled > 0 ? `<p class="dim"><span class="warn">${esc(T.spills[0])}</span> ${esc(T.spills[1])}</p>` : ''
  const verdict = verdictOf(shader)
  const why = verdict ? ` <span class="dim">— ${esc(verdict.text)}</span>` : ''
  const held = `<div><p class="faint">held back by</p><p><b>${verdictHtml(shader) || '—'}</b>${why}</p></div>`
  // the console's footnote, or where its numbers are only partly its own
  const note = sharedNote(shader) || (shader.limits?.shared ? MIXED : '')
  const noted = note ? '¹' : ''
  const loads = shader.limits?.limiters.length
    ? `<div><p class="faint">${PERCENTAGES}${noted} · │ marks ${T.bound}%</p>${unitsHtml(shader.limits)}</div>`
    : `<p class="faint">no counters for it in gpudebug's replay</p>`
  return [time, ran, `<dl style="--min:140px">${stats.join('')}</dl>`, spills, held, loads]
    .concat(occupancyHtml(shader, noted), note ? `<p class="faint">¹ ${esc(note)}</p>` : '', spotsHtml(shader, spots))
    .join('')
}

// the occupancy of the shader's threads, a bar with the most the GPU allowed marked where that was lower
function occupancyHtml(shader, noted) {
  const occupancy = occupancyOf(shader.limits)
  if (!occupancy) return ''
  const { value, target, lowered, text } = occupancy
  const by = lowered.map((one) => `${esc(one.name)} (${pct(one.value)})`).join(', ')
  return `<div>
    <p><span class="faint">occupancy${noted}</span> ${shader.bound === 'waiting' ? `<b>${text}</b>` : text}</p>
    ${bar(value / 100, 'var(--slate)', target === null ? null : target / 100)}
    <p class="dim">${esc(T.occupancy[1])}</p>
    ${by ? `<p class="dim">${pct(target)}, the most it allowed, lowered by ${by}</p>` : ''}
  </div>`
}

// thumbnails of the heatmaps' passes the shader's draws ran in, each opening its heatmaps
function spotsHtml(shader, spots) {
  if (spots.length === 0) return ''
  const shots = spots.map(({ map, cost, pixels, perPixel }, i) => {
    const width = Math.min(SHOT, map.width || SHOT)
    const height = Math.max(1, Math.round(((map.height || width) * width) / (map.width || width)))
    const label = `where ${shader.name}'s draws shaded in ${map.pass}, lit over the others`
    const per = perPixel ? ` · ${perPixel.toFixed(1)}× its cost per pixel` : ''
    return `<button type="button" data-spot="${i}">
      <canvas width="${width}" height="${height}" role="img" aria-label="${esc(label)}"></canvas>
      <span><span class="sw" style="--c:${passColor(map.pass)}"></span> ${esc(map.pass)}</span>
      <span class="dim">${shareOf(cost)} of its cost, ${shareOf(pixels)} of its pixels${per}</span>
    </button>`
  })
  return `<div><p class="faint">where on screen: its draws, lit, in the heatmaps' passes</p>
    <div class="shots">${shots.join('')}</div></div>`
}

section(
  {
    id: 'shaders',
    title: 'Shaders',
    detail: "every shader the frame ran, its GPU time a frame, and what holds it back in gpudebug's replay",
  },
  (el) => {
    if (SHADERS.length === 0) return false
    const stages = [...new Set(SHADERS.map((shader) => shader.stage))]
    const passes = [...new Set(SHADERS.flatMap((shader) => shader.passes ?? []))]
    passes.sort((a, b) => (passIndex(a) + 1 || Infinity) - (passIndex(b) + 1 || Infinity))
    const view = storage.get(VIEW) === 'table' ? 'table' : 'detail'
    const state = { key: keyOf(SHADERS[0]), query: '', stage: '', pass: '', sort: 'time', view }
    const covered = new WeakMap()
    let [lit, spots, revealed, ours, hovered] = [new Set(), [], false, false, null]

    const many = SHADERS.length > 1
    const toggle = (name, value, text) =>
      `<button type="button" data-${name}="${esc(value)}" aria-pressed="false">${esc(text)}</button>`
    const group = (label, buttons, style = '') =>
      `<span class="row" role="group" aria-label="${label}" style="${style}">${buttons.join('')}</span>`
    const menu = (label, options, style = '') =>
      `<select aria-label="${label}" style="${style}">${options
        .map(([value, text]) => `<option value="${esc(value)}">${esc(text)}</option>`)
        .join('')}</select>`
    const parts = [
      many && '<input type="search" placeholder="search  /" aria-label="Search the shaders" autocomplete="off">',
      stages.length > 1 &&
        group(
          'Stage',
          ['', ...stages].map((stage) => toggle('stage', stage, stage || 'every stage')),
        ),
      passes.length > 1 && menu('Pass', [['', 'every pass'], ...passes.map((pass) => [pass, pass])], 'max-width:100%'),
      many &&
        menu(
          'Sort by',
          Object.keys(SORTS).map((sort) => [sort, `by ${sort}`]),
        ),
      many && '<span class="faint">↑↓ or j k to move</span>',
      group('View', [toggle('view', 'detail', 'detail'), toggle('view', 'table', 'table')], 'margin-left:auto'),
    ]
    const tools = h(`<div class="row tools" style="margin-bottom:12px">${parts.filter(Boolean).join('')}</div>`)
    const explorer = h(`<div class="ex" style="--min:420px">
      <div class="card list" data-reveal><div class="scroll"><table><thead></thead><tbody></tbody></table></div></div>
      <div class="card detail" data-reveal><h3 aria-live="polite"></h3></div>
    </div>`)
    const table = h('<div class="card heat" data-reveal hidden></div>')
    el.append(tools, explorer, table)
    const [list, detail] = [$('.list', explorer), $('.detail', explorer)]
    const search = $('input', tools)

    // a shader's rows in the list and the table, and the one in view
    const rowsOf = (key) => $$('tr[data-key]', el).filter((tr) => tr.dataset.key === key)
    const rowOf = (key) => rowsOf(key).find((tr) => (state.view === 'table' ? table : list).contains(tr))
    const choose = (key) => {
      ours = true
      select('shader', key)
      ours = false
    }

    function visible() {
      const query = state.query.trim().toLowerCase()
      const matches = (shader) =>
        [shader.name, shader.stage, ...(shader.passes ?? [])].some((text) => text.toLowerCase().includes(query))
      const { value } = SORTS[state.sort]
      return SHADERS.filter(
        (shader) =>
          (!state.stage || shader.stage === state.stage) &&
          (!state.pass || shader.passes?.includes(state.pass)) &&
          (!query || matches(shader)),
      ).toSorted((a, b) => value(b) - value(a) || b.ms - a.ms)
    }

    // the pick, lit and focusable, and the rows another section lights
    function mark() {
      for (const tr of $$('tr[data-key]', el)) {
        const picked = tr.dataset.key === state.key
        tr.classList.toggle('on', picked || lit.has(tr.dataset.key))
        const button = $('button', tr)
        if (!button) continue
        button.setAttribute('aria-pressed', String(picked))
        button.tabIndex = picked ? 0 : -1
      }
    }

    function renderList() {
      const shown = visible()
      const { cell } = SORTS[state.sort]
      $('thead', list).innerHTML = `<tr><th scope="col">shader</th><th scope="col">stage</th>
        <th scope="col" class="num">time</th><th scope="col"><span class="faint">of the frame</span></th>
        <th scope="col">held back by</th>${cell ? `<th scope="col" class="num">${state.sort}</th>` : ''}</tr>`
      const frame = DATA.frameMs
      $('tbody', list).innerHTML = shown.length
        ? shown
            .map((shader) => {
              const [mark = ''] = T.how[shader.how] ?? []
              return `<tr data-key="${esc(keyOf(shader))}">
                <td><button type="button" aria-pressed="false" tabindex="-1">${esc(shader.name)}</button></td>
                <td class="dim">${esc(shader.stage)}</td>
                <td class="num"><b>${esc(mark)}${fmt.ms(shader.ms)}</b></td>
                <td style="width:100%">${bar(shader.ms / frame)}</td>
                <td>${verdictHtml(shader)}</td>${cell ? `<td class="num">${cell(shader)}</td>` : ''}
              </tr>`
            })
            .join('')
        : '<tr><td colspan="6" class="faint">no shader matches</td></tr>'
      for (const tr of $$('tbody tr[data-key]', list)) {
        const shader = shaderOf(tr.dataset.key)
        const [mark, how] = T.how[shader.how] ?? []
        if (mark) tip(tr.children[2], `<b>${esc(mark)}</b> ${esc(how)}`)
        if (frame > 0) tip(tr.children[3], `${fmt.pct(shader.ms / frame)} of the frame's GPU time`)
        const verdict = verdictOf(shader)
        if (verdict) tip(tr.children[4], esc(verdict.text))
      }
      if (state.view === 'table') renderTable()
      mark()
    }

    function renderTable() {
      const shown = visible()
      if (shown.length === 0) {
        table.innerHTML = '<p class="faint">no shader matches</p>'
        return
      }
      const notes = footnotes()
      const rows = shown.map((shader) => ({
        ...shader,
        key: keyOf(shader),
        label: `<button type="button" aria-pressed="false" tabindex="-1">${esc(shader.name)}</button>`,
      }))
      const right = true
      const lead = [
        { head: 'stage', cell: (row) => `<span class="dim">${esc(row.stage)}</span>` },
        { head: 'time', cell: (row) => `<b>${esc(T.how[row.how]?.[0] ?? '')}${fmt.ms(row.ms)}</b>`, right },
        { head: 'held back by', cell: verdictHtml },
        { head: 'calls', cell: (row) => (row.calls > 0 ? String(row.calls) : ''), right },
        { head: 'instructions', cell: SORTS.instructions.cell, right },
        { head: 'registers', cell: SORTS.registers.cell, right },
        { head: 'spills', cell: SORTS.spills.cell },
      ]
      const heat = heatTable(rows, {
        label: 'shader',
        lead,
        notes,
        mark: (row) => (sharedNote(row) ? notes.mark(sharedNote(row)) : ''),
      })
      const marks = Object.entries(T.how).flatMap(([how, term]) => (rows.some((row) => row.how === how) ? [term] : []))
      table.innerHTML = heat + glossaryHtml([...notes.entries(), ...termsOf(rows, { percentages: PERCENTAGES, marks })])
      mark()
    }

    function drawShots() {
      $$('canvas', detail).forEach((canvas, i) => {
        coverOf(spots[i], canvas.width, canvas.height)
          .then((cover) => {
            if (!cover || !canvas.isConnected) return
            covered.set(canvas, cover)
            paint(canvas, cover)
          })
          .catch(() => {})
      })
    }

    function renderDetail(shader) {
      spots = spotsOf(shader)
      const title = $('h3', detail)
      while (title.nextSibling) title.nextSibling.remove()
      title.innerHTML = `${esc(shader.name)} <span class="dim">${esc(shader.stage)}</span>`
      title.after(h(detailHtml(shader, spots)))
      for (const chip of $$('a[data-pass]', detail)) {
        chip.addEventListener('pointerenter', () => emit('hover', { kind: 'pass', key: chip.dataset.pass }))
        chip.addEventListener('pointerleave', () => emit('hover', { kind: 'pass', key: null }))
      }
      for (const button of $$('button[data-spot]', detail)) {
        tip(button, `its heatmaps, ${esc(shader.name)}'s draws lit`)
        button.addEventListener('click', () => {
          select('heatmap', spots[button.dataset.spot].map.pass, { scroll: true })
          emit('hover', { kind: 'shader', key: shader.name })
        })
      }
      if (revealed) drawShots()
    }

    // the tools as `state` has them
    function sync() {
      if (search) search.value = state.query
      for (const button of $$('[data-stage]', tools))
        button.setAttribute('aria-pressed', String(button.dataset.stage === state.stage))
      for (const button of $$('[data-view]', tools))
        button.setAttribute('aria-pressed', String(button.dataset.view === state.view))
      const pass = $('select[aria-label="Pass"]', tools)
      if (pass) pass.value = state.pass
    }

    function pick(key) {
      const shader = shaderOf(key)
      state.key = keyOf(shader)
      if (!visible().includes(shader)) {
        // picked by a link while the filters hide it
        Object.assign(state, { query: '', stage: '', pass: '' })
        sync()
        renderList()
      }
      mark()
      renderDetail(shader)
    }

    function setView(view) {
      state.view = view
      storage.set(VIEW, view)
      explorer.style.display = view === 'table' ? 'none' : ''
      table.hidden = view !== 'table'
      if (view === 'table') renderTable()
      sync()
      mark()
    }

    // a filter changed: the list again, and its first shader picked where it hides the pick
    function filter() {
      renderList()
      const shown = visible()
      if (shown.length > 0 && !shown.some((shader) => keyOf(shader) === state.key)) choose(keyOf(shown[0]))
    }

    search?.addEventListener('input', () => {
      state.query = search.value
      filter()
    })
    tools.addEventListener('click', (event) => {
      const button = event.target.closest('button')
      if (button?.dataset.stage !== undefined) {
        state.stage = button.dataset.stage
        sync()
        filter()
      } else if (button?.dataset.view) setView(button.dataset.view)
    })
    tools.addEventListener('change', (event) => {
      if (event.target.getAttribute('aria-label') === 'Pass') {
        state.pass = event.target.value
        filter()
      } else if (event.target.getAttribute('aria-label') === 'Sort by') {
        state.sort = event.target.value
        renderList()
      }
    })
    list.addEventListener('click', (event) => {
      const tr = event.target.closest('tbody tr[data-key]')
      if (tr) choose(tr.dataset.key)
    })
    table.addEventListener('click', (event) => {
      const tr = event.target.closest('tbody tr[data-key]')
      if (!tr) return
      setView('detail')
      choose(tr.dataset.key)
      rowOf(state.key)?.querySelector('button')?.focus()
    })
    for (const rows of [list, table]) {
      const hover = (key) => key !== hovered && emit('hover', { kind: 'shader', key: (hovered = key) })
      rows.addEventListener('pointerover', (event) => {
        const tr = event.target.closest('tbody tr[data-key]')
        hover(tr ? shaderOf(tr.dataset.key).name : null)
      })
      rows.addEventListener('pointerleave', () => hover(null))
    }

    // the search: Enter goes to the pick, Escape empties it
    search?.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') rowOf(state.key)?.querySelector('button')?.focus()
      if (event.key !== 'Escape' || !search.value) return
      event.preventDefault()
      state.query = search.value = ''
      filter()
    })
    // ↑/↓ and j/k move the pick from the list, the table or the tools, ↑/↓ from the search too
    el.addEventListener('keydown', (event) => {
      const step = STEPS[event.key]
      const typing = event.target === search
      const among = typing ? event.key.startsWith('Arrow') : event.target.closest('.list, .heat, .tools')
      if (!step || !among || event.target.matches('select') || event.metaKey || event.ctrlKey || event.altKey) return
      event.preventDefault()
      const shown = visible()
      const i = shown.findIndex((shader) => keyOf(shader) === state.key)
      const next = shown[Math.max(0, Math.min(shown.length - 1, i + step))]
      if (!next || keyOf(next) === state.key) return
      choose(keyOf(next))
      if (!typing && !event.target.closest('.tools')) rowOf(state.key)?.querySelector('button')?.focus()
    })
    // / focuses the search, from anywhere but a field
    document.addEventListener('keydown', (event) => {
      if (!search || event.key !== '/' || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey)
        return
      if (event.target.closest?.('input, textarea, select, [contenteditable]')) return
      event.preventDefault()
      search.focus()
      search.select()
    })

    on('select', ({ kind, key }) => {
      if (kind !== 'shader' || !shaderOf(key)) return
      if (!ours && state.view === 'table') setView('detail')
      pick(key)
      rowOf(state.key)?.scrollIntoView?.({ block: 'nearest' })
    })
    // a shader, or a pass's shaders, under the pointer elsewhere
    on('hover', ({ kind, key }) => {
      if (kind !== 'shader' && kind !== 'pass') return
      const matches = (shader) =>
        kind === 'pass' ? shader.passes?.includes(key) : shader.name === key || keyOf(shader) === key
      lit = new Set(key == null ? [] : SHADERS.filter(matches).map(keyOf))
      mark()
    })
    on('theme', () => {
      for (const canvas of $$('canvas', detail)) if (covered.has(canvas)) paint(canvas, covered.get(canvas))
    })
    onReveal(detail, () => {
      revealed = true
      drawShots()
    })

    renderList()
    pick(state.key)
    setView(state.view)
  },
)
