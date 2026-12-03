/**
 * The trace's report: GPU time per frame and each channel's share of it, split by pass, then per pass and per effect,
 * as bars on a scale that runs past the 16.67 ms of a 60 fps frame, marked │, and fits the longest, then its warnings
 * and notes, fitted to the terminal's width.
 *
 *   console.log(formatTrace(summary, { title, frame, fps, notes, warnings }))
 *
 * `frame`, format/image.js previewImage's lines of the page's screenshot, goes under the `title`. `fps` is the page's
 * frames a second without the recording, which costs CPU time; summary.fps, with it, shows too
 * where the two differ. `clockBound` marks it as held back by the GPU's clock. `limits`, trace.js traceCounters' Map,
 * adds what keeps each pass busiest, with the registers its shaders spill, and `threads`, registers.js's Map, the
 * compute passes whose kernels' registers hold a threadgroup to fewer threads. `shaders` and `heatmaps`, capture.js
 * profileFrame's, add the costliest shaders and where on screen the longest render pass spends its time, and
 * `memory`, memory.js's, the GPU memory the page's resources hold.
 */
import { BOUND, KINDS, boundOf, kindOf } from '../limiters.js'
import { COLUMNS, chalk, heading, item, widthOf } from './style.js'

const BUDGET_MS = 1000 / 60
const INDENT = '    '
export const HEATMAP_INSET = 2 // the columns the heatmaps' images and legends sit further in than their titles
const MAP_GAP = 3 // the blank lines between two heatmaps, more than the one between a heatmap's parts
const LIMIT_SHARE = 0.03 // the share of the frame a pass takes to get a line on what limits it
const OWN = "copies and Dawn's own passes"
const CHANNELS = ['Vertex', 'Fragment', 'Compute']
const OWN_FILLS = 6 // the largest passes, each in a fill of its own; the rest share one
// each fill draws `count` cells: with color a ▆ in it, which leaves a gap between rows, without it a pattern; its
// swatch marks it in a legend. The rest of the passes share a terracotta, a color used nowhere else
const COLORS = [chalk.cyan, chalk.magenta, chalk.yellow, chalk.blue, chalk.green, chalk.white, chalk.ansi256(173)]
const PATTERNS = ['█', '▓', '░', '▌', '▄', '▀', '∙']
const FILLS = COLORS.map((color, i) => {
  const [bar, swatch] = chalk.level === 0 ? [PATTERNS[i], PATTERNS[i].repeat(2)] : ['▆', '■']
  return Object.assign((count) => color(bar.repeat(count)), { swatch: color(swatch) })
})
const COST_FILL = (count) => chalk.magenta('▆'.repeat(count))
const BLANK = (count) => ' '.repeat(count)

// `cells`, a fill each, drawn a run of the same fill at a time
function draw(cells) {
  let out = ''
  for (let i = 0; i < cells.length;) {
    let j = i
    while (j < cells.length && cells[j] === cells[i]) j++
    out += cells[i](j - i)
    i = j
  }
  return out
}

/**
 * A scale of `width` columns for `values` in ms: past the budget by 30% in 20 columns or fewer up to 50% in 80 or more,
 * or the largest value's when longer. `cells(parts)` lays `parts`, `{ ms, fill }`, end to end; `track(cells)` draws
 * them with │ at the budget.
 */
function scale(values, width) {
  const headroom = 1.3 + 0.2 * Math.min(Math.max((width - 20) / 60, 0), 1)
  const ms = Math.max(BUDGET_MS * headroom, ...values.filter(Number.isFinite))
  const budget = Math.round((width * BUDGET_MS) / ms)
  const cells = (parts) => {
    const out = []
    let end = 0
    for (const part of parts) {
      const start = Math.round((width * end) / ms)
      end += Math.max(part.ms, 0)
      for (let cell = start; cell < Math.min(width, Math.round((width * end) / ms)); cell++) out.push(part.fill)
    }
    return out
  }
  const track = (filled) => {
    const padded = [...filled, ...Array(width - filled.length).fill(BLANK)]
    return `${draw(padded.slice(0, budget))}${chalk.dim('│')}${draw(padded.slice(budget))}`
  }
  return { cells, track }
}

/**
 * How much an effect changes the frame's time, either way: none when it's faster only by less than its interval, which
 * is noise. Without an interval, the change is taken as measured.
 */
export function changeOf(effect) {
  const { ms, interval } = effect
  if (ms >= 0) return ms
  if (!Number.isFinite(interval) || ms + interval < 0) return -ms
  return 0
}

// what holds work back, by boundOf's kinds: its word, the busiest unit's name for memory, and what that means and what
// to try
const VERDICTS = {
  ALU: ['math', `math units at ${BOUND}% of their peak or more: do less math`],
  'control flow': ['branching', `control flow at ${BOUND}% of its peak or more: branch less`],
  memory: [null, `that memory unit at ${BOUND}% of its peak or more: move less data`],
  waiting: ['waiting', `no unit at ${BOUND}% of its peak: its threads mostly waited, on memory or for work`],
}
// the units as the numbers name them, where the report's names are terse
const UNIT_NAMES = {
  F32: 'F32 math',
  F16: 'F16 math',
  'int & conditional': 'integer math',
  'int & complex': 'complex math',
  'control flow': 'branching',
}
// the units' columns, in order, and the group and head of those that share a group's name over them
const UNIT_ORDER = ['F32', 'F16', 'int & conditional', 'int & complex', 'neural accelerator', 'control flow',
  'texture reads', 'texture writes', 'texture cache', 'L1 cache', 'last level cache', 'device memory']
const UNIT_GROUPS = {
  F32: ['math', 'F32'],
  F16: ['math', 'F16'],
  'int & conditional': ['math', 'integer'],
  'int & complex': ['math', 'complex'],
  'texture reads': ['texture', 'reads'],
  'texture writes': ['texture', 'writes'],
  'texture cache': ['texture', 'cache'],
  'L1 cache': ['cache', 'L1'],
  'last level cache': ['cache', 'last level'],
}
// how a shader's time was taken, as capture.js anchorTimes says, marked before it: a pass's own time has no mark
const HOW_MARKS = {
  split: ['~', "its pass's time, split between the pass's shaders by their times in gpudebug's replay"],
  replay: ['*', "its time in gpudebug's replay, as its pass matches none of the Passes rows"],
}
const OCCUPANCY_TERM = ['occupancy', "the share of the GPU's thread slots its threads held (of the most it allowed, if shown)"]
const SPILL_TERM = ['▲ spills', 'registers each thread keeps in slower memory: keep fewer values alive']
const THREADS_TERM = [
  '▲ threads a group',
  "registers that let a threadgroup hold only this many of the GPU's 1024 threads: use fewer registers",
]
const OTHER_SHOWN = 10 // a unit gets a column where some row has it at this share of its peak, in %, or as its kind's busiest
const TARGET_SHOWN = 90 // an occupancy target below this, in %, shows, with what lowered it
const INFLUENCE_SHOWN = 10 // an influence on the occupancy target from this, in %, names what lowered it
const GAP = 2 // the spaces between a table's columns
const GROUP_GAP = 3 // and between its groups of columns, which sit GAP after the labels
const MIN_BAR = 8 // the fewest cells of a bar in a table
const FOOTNOTES = '¹²³⁴⁵⁶⁷⁸⁹'
// what the report's words and marks mean, for format/html.js
export const TERMS = {
  bound: BOUND,
  otherShown: OTHER_SHOWN,
  targetShown: TARGET_SHOWN,
  influenceShown: INFLUENCE_SHOWN,
  limitShare: LIMIT_SHARE,
  own: OWN,
  verdicts: VERDICTS,
  how: HOW_MARKS,
  occupancy: OCCUPANCY_TERM,
  spills: SPILL_TERM,
  threads: THREADS_TERM,
  units: {
    order: UNIT_ORDER,
    groups: UNIT_GROUPS,
    names: UNIT_NAMES,
    kinds: Object.fromEntries(UNIT_ORDER.map((unit) => [unit, kindOf(unit)])),
  },
}

// `count` in few digits, like 8.5 G or 451 M
function short(count) {
  const [size, unit] = [[1e9, 'G'], [1e6, 'M'], [1e3, 'k']].find(([size]) => count >= size) ?? [1, '']
  const value = count / size
  return `${unit ? value.toFixed(value >= 10 ? 0 : 1) : value.toFixed(0)}${unit ? ` ${unit}` : ''}`
}

// what holds back the work `limits` describe, `{ bound, verdict }`: boundOf's kind, and its word
export function verdictOf(limits) {
  const bound = limits?.limiters.length ? boundOf(limits.limiters) : null
  return { bound, verdict: bound ? (VERDICTS[bound][0] ?? limits.limiters[0].name) : '' }
}

// `text` in `width` columns, against its left side or, `right`, its right
const fit = (text, width, right = false) => {
  const pad = ' '.repeat(Math.max(0, width - widthOf(text)))
  return right ? pad + text : text + pad
}

// `columns` in runs: each group's together, the others each alone
function runsOf(columns) {
  const runs = []
  for (const column of columns) {
    const run = runs.at(-1)
    if (column.group && run?.[0].group === column.group) run.push(column)
    else runs.push([column])
  }
  return runs
}
// the width of a run of columns, the gaps between them in it
const spanOf = (run) => run.reduce((sum, column) => sum + column.width, GAP * (run.length - 1))
// a group's `name` centered in `width`, ruled on both sides
function groupRule(name, width) {
  const side = width - widthOf(name) - 2
  const left = Math.floor(side / 2)
  if (side < 2) return chalk.bold(fit(name, width))
  return `${'─'.repeat(left)} ${chalk.bold(name)} ${'─'.repeat(side - left)}`
}

/**
 * `rows` as a table from `indent`, fitted to `columns`: their `label`s under the head `label`, then `groups` of
 * columns, `{ columns, mark }`, side by side, and a group that doesn't fit beside them in a table of its own under them,
 * the labels again. A column is `{ head, group, text, right, bar }`: its head, and the name of its group, over it and
 * the group's other columns next to it, ruled across them; `text(row)`, the row's cell, styled, set against the
 * column's right side when `right`. A `bar`, `[least, most]`, is as wide as the room the others leave, within those,
 * and its cells `text(row, width)`. Columns without cells are left out. A group's `mark(row)` follows the row's label in
 * the table it's in.
 */
function tableLines(rows, { label, groups, indent, columns }) {
  const marked = (row) => `${row.label}${groups.map((group) => group.mark?.(row) ?? '').join('')}`
  const labelWidth = Math.max(widthOf(label), ...rows.map((row) => widthOf(marked(row))))
  const parts = groups.flatMap((group) => {
    const laid = group.columns
      .map((column) => {
        if (column.bar) return { ...column, width: Math.max(widthOf(column.head), column.bar[0]) }
        const cells = rows.map((row) => column.text(row) ?? '')
        return { ...column, cells, width: Math.max(widthOf(column.head), ...cells.map(widthOf)) }
      })
      .filter((column) => column.bar || column.cells.some((cell) => cell !== ''))
    // a group as wide as its name and the rules beside it
    for (const run of runsOf(laid)) {
      const short = widthOf(run[0].group ?? '') + 6 - spanOf(run)
      if (run[0].group && short > 0) run.at(-1).width += short
    }
    return laid.length > 0 ? [{ columns: laid, mark: group.mark }] : []
  })
  const inner = (part) => part.columns.reduce((sum, column) => sum + column.width, GAP * (part.columns.length - 1))
  const widthOfBlock = (block) =>
    indent + labelWidth + GAP - GROUP_GAP + block.reduce((sum, part) => sum + GROUP_GAP + inner(part), 0)
  // the groups side by side while they fit, a group too wide for a table of its own split evenly between tables
  const blocks = []
  for (const part of parts) {
    const block = blocks.at(-1)
    if (block && widthOfBlock([...block, part]) <= columns) block.push(part)
    else if (widthOfBlock([part]) <= columns) blocks.push([part])
    else {
      const count = part.columns.length
      // a single column too wide still gets a table, overflowing
      for (let tables = Math.min(2, count); tables <= count; tables++) {
        const size = Math.ceil(count / tables)
        const chunks = Array.from({ length: Math.ceil(count / size) }, (_, i) => ({
          ...part,
          columns: part.columns.slice(i * size, (i + 1) * size),
        }))
        if (size > 1 && !chunks.every((chunk) => widthOfBlock([chunk]) <= columns)) continue
        blocks.push(...chunks.map((chunk) => [chunk]))
        break
      }
    }
  }
  return blocks.flatMap((block, b) => {
    // the bars take the room left, within their least and most
    const room = columns - widthOfBlock(block)
    const sized = block.map((part) => ({
      ...part,
      columns: part.columns.map((column) =>
        column.bar ? { ...column, width: Math.min(column.bar[1], column.bar[0] + Math.max(0, room)) } : column,
      ),
    }))
    const line = (first, cellOf) => {
      const cells = sized.map((part) => runsOf(part.columns).map(cellOf).join(' '.repeat(GAP)))
      return `${' '.repeat(indent)}${first}${' '.repeat(GAP)}${cells.join(' '.repeat(GROUP_GAP))}`.trimEnd()
    }
    const each = (cellOf) => (run) => run.map(cellOf).join(' '.repeat(GAP))
    // the groups' names over their columns, then the heads bold, underlined across their columns, or ruled under them
    // without color
    const head = []
    if (sized.some((part) => part.columns.some((column) => column.group))) {
      const rule = (run) => (run[0].group ? groupRule(run[0].group, spanOf(run)) : ' '.repeat(spanOf(run)))
      head.push(line(' '.repeat(labelWidth), rule))
    }
    const style = chalk.level > 0 ? chalk.bold.underline : chalk.bold
    head.push(line(style(fit(label, labelWidth)), each((column) => style(fit(column.head, column.width, column.right)))))
    if (chalk.level === 0) head.push(line('─'.repeat(labelWidth), each((column) => '─'.repeat(column.width))))
    const body = rows.map((row, i) => {
      const cells = sized.map((part) =>
        part.columns
          .map((column) => fit(column.bar ? column.text(row, column.width) : column.cells[i], column.width, column.right))
          .join(' '.repeat(GAP)),
      )
      const marks = [...new Set(sized.map((part) => part.mark?.(row) ?? ''))].join('')
      const label = fit(`${row.label}${marks}`, labelWidth)
      return `${' '.repeat(indent)}${label}${' '.repeat(GAP)}${cells.join(' '.repeat(GROUP_GAP))}`.trimEnd()
    })
    return [...(b > 0 ? [''] : []), ...head, ...body]
  })
}

/**
 * The columns of rows' `limits`, `{ limiters, occupancy, target?, influences? }`: a column per unit that some row has
 * as its kind's busiest or at OTHER_SHOWN of its peak or more, by kind, its load as a share of its peak, bright from
 * BOUND, dim below OTHER_SHOWN, then the occupancy, of the most the GPU allowed where that was lower, bright for work
 * that waits, and a mark for what lowered it, which `footnote(text)` gives.
 */
function limitColumns(rows, footnote) {
  const shown = new Set()
  for (const { limits } of rows) {
    for (const kind of KINDS) {
      const units = limits?.limiters.filter((unit) => kindOf(unit.name) === kind) ?? []
      units.forEach((unit, i) => (i === 0 || unit.value >= OTHER_SHOWN) && shown.add(unit.name))
    }
  }
  const rank = (name) => (UNIT_ORDER.includes(name) ? UNIT_ORDER.indexOf(name) : UNIT_ORDER.length)
  const names = [...shown].sort((a, b) => rank(a) - rank(b))
  const units = names.map((name) => {
    // under its group's name where another of the group shows, else by its whole name
    const [group, short] = UNIT_GROUPS[name] ?? []
    const grouped = group && names.some((other) => other !== name && UNIT_GROUPS[other]?.[0] === group)
    const head = grouped ? short : (UNIT_NAMES[name] ?? name)
    const text = (row) => {
      const unit = row.limits?.limiters.find((limiter) => limiter.name === name)
      if (!unit) return ''
      const load = `${unit.value.toFixed(0)}%`
      return unit.value >= BOUND ? chalk.bold(load) : unit.value < OTHER_SHOWN ? chalk.dim(load) : load
    }
    return { head, group: grouped ? group : '', text, right: true }
  })
  const occupancy = (row) => {
    const limits = row.limits
    if (!Number.isFinite(limits?.occupancy)) return ''
    // averaged over the same samples, the occupancy can read a hair over its target
    const target = Math.max(limits.target ?? Number.NaN, limits.occupancy)
    const low = target < TARGET_SHOWN
    const lowered = low ? limits.influences?.find((influence) => influence.value >= INFLUENCE_SHOWN) : null
    const text = `${limits.occupancy.toFixed(0)}%${low ? ` of ${target.toFixed(0)}%` : ''}`
    const mark = lowered ? footnote(`the most it allowed, lowered by ${lowered.name}`) : ''
    return `${row.bound === 'waiting' ? chalk.bold(text) : text}${mark}`
  }
  return [...units, { head: 'occupancy', text: occupancy }]
}

/**
 * The glossary of a table: `terms`, `[term, text]`, lined up after its `footnotes`, leaving out the terms in
 * `explained`, and adding its own to it.
 */
function glossaryLines(terms, { indent, explained, footnotes = [] }) {
  const fresh = terms.filter(([term, text]) => !explained.has(`${term}\0${text}`))
  for (const [term, text] of fresh) explained.add(`${term}\0${text}`)
  const all = [...footnotes, ...fresh]
  if (all.length === 0) return []
  const termWidth = Math.max(...all.map(([term]) => widthOf(term))) + 1
  return all.map(([term, text]) => {
    const padded = fit(term, termWidth)
    return item(term.startsWith('▲') ? chalk.yellow(padded) : padded, text, { indent, style: chalk.dim })
  })
}

// the glossary terms of `rows`: their verdicts, the `marks` they use, `percentages` and the occupancy where they have
// counters, their spills and the threads their registers allow
function termsOf(rows, { percentages, marks = [] }) {
  const terms = Object.entries(VERDICTS).flatMap(([bound, [term, text]]) => {
    const words = [...new Set(rows.filter((row) => row.bound === bound).map((row) => term ?? row.verdict))]
    return words.map((word) => [word, text])
  })
  terms.push(...marks)
  if (rows.some((row) => row.limits?.limiters.length > 0)) terms.push(['percentages', percentages])
  if (rows.some((row) => Number.isFinite(row.limits?.occupancy))) terms.push(OCCUPANCY_TERM)
  if (rows.some((row) => row.spilled > 0)) terms.push(SPILL_TERM)
  if (rows.some((row) => row.threads)) terms.push(THREADS_TERM)
  return terms
}

// a mark for each footnote's text, `¹` for the first, and their glossary entries
function footnoteMarks() {
  const texts = []
  const mark = (text) => {
    if (!texts.includes(text)) texts.push(text)
    return FOOTNOTES[texts.indexOf(text)] ?? '⁺'
  }
  return { mark, entries: () => texts.map((text, i) => [FOOTNOTES[i] ?? '⁺', text]) }
}

// the columns of rows' `time`, with a bar of their `ms` to the longest, which stay together, and their `verdict`
const costColumns = (rows) => {
  const most = Math.max(...rows.map((row) => row.ms))
  const lead = Math.max(...rows.map((row) => widthOf(row.time))) + GAP
  const text = (row, width) => {
    const cells = Math.max(1, Math.round(((width - lead) * row.ms) / most))
    return `${chalk.bold(fit(row.time, lead - GAP, true))}${' '.repeat(GAP)}${COST_FILL(cells)}`
  }
  return [
    { head: 'time', text, bar: [lead + MIN_BAR, lead + 30] },
    { head: 'held back by', text: (row) => row.verdict },
  ]
}
const spillColumn = { head: 'spills', text: (row) => (row.spilled > 0 ? chalk.yellow(`▲ ${bytesOf(row.spilled)}`) : '') }

/**
 * Tables of the passes that take LIMIT_SHARE of the frame and have `limits`, trace.js traceCounters', or `threads`,
 * registers.js's, or spill, from the longest: each one's time, what holds it back as the page ran, its spill and the
 * threads its registers allow a threadgroup, then its units' load and its occupancy (limitColumns). Then the glossary.
 */
function limitLines(summary, limits, threads, { indent, columns, clip, explained }) {
  const large = (pass) =>
    pass.ms >= LIMIT_SHARE * summary.frameMs && (limits?.has(pass.label) || threads?.has(pass.label))
  const passes = summary.passes.filter((pass) => pass.label !== OWN && (pass.spill > 0 || large(pass)))
  if (passes.length === 0) return []
  const rows = passes.map((pass) => {
    const found = limits?.get(pass.label) ?? null
    const time = `${pass.ms.toFixed(2)} ms`
    return { label: clip(pass.label), time, ms: pass.ms, ...verdictOf(found), limits: found, spilled: pass.spill, threads: threads?.get(pass.label) }
  })
  const notes = footnoteMarks()
  const groups = [
    { columns: costColumns(rows) },
    { columns: [spillColumn, { head: 'threads a group', text: (row) => (row.threads ? chalk.yellow(`▲ ${row.threads}`) : '') }] },
    { columns: limitColumns(rows, notes.mark) },
  ]
  const table = tableLines(rows, { label: 'pass', groups, indent, columns })
  const percentages = "each unit's load, of its peak, over the frames recorded with the GPU's counters"
  const glossary = glossaryLines(termsOf(rows, { percentages }), { indent, explained, footnotes: notes.entries() })
  return glossary.length > 0 ? [...table, '', ...glossary] : table
}

/**
 * Tables of capture.js profileFrame's `shaders`, from the costliest: each one's stage, its time, marked by how it was
 * taken, what holds it back in gpudebug's replay, its draws or dispatches, the instructions they ran, its registers
 * and the bytes a thread spills, then its units' load and its occupancy (limitColumns), where shaders that share the
 * numbers of the render pass they ran in, as gpudebug measures its shaders together, carry a footnote naming it. Then
 * the glossary.
 */
function shaderLines(shaders, { indent, columns, clip, explained }) {
  if (!shaders?.length) return []
  const notes = footnoteMarks()
  // the shaders with the same numbers as others of their pass
  const keyOf = ({ limiters, occupancy, target, influences }) => JSON.stringify([limiters, occupancy, target, influences])
  const together = Map.groupBy(
    shaders.filter((shader) => shader.limits?.shared),
    (shader) => keyOf(shader.limits),
  )
  const passMark = (shader) => {
    const alike = shader.limits?.shared ? together.get(keyOf(shader.limits)) : []
    if (alike.length < 2) return ''
    const passes = [...new Set(alike.flatMap((other) => other.passes ?? []))]
    const pass = passes.length === 1 ? `the whole ${passes[0]} pass's` : "their whole pass's"
    return notes.mark(`${pass} loads and occupancy: gpudebug can't measure its shaders apart`)
  }
  const rows = shaders.map((shader) => ({
    ...shader,
    label: clip(shader.name),
    mark: passMark(shader),
    time: `${HOW_MARKS[shader.how]?.[0] ?? ''}${shader.ms.toFixed(2)} ms`,
    ...verdictOf(shader.limits),
  }))
  const groups = [
    { columns: [{ head: 'stage', text: (row) => chalk.dim(row.stage) }, ...costColumns(rows)] },
    {
      columns: [
        { head: 'calls', text: (row) => (row.calls > 0 ? String(row.calls) : ''), right: true },
        { head: 'instructions', text: (row) => (row.executed > 0 ? short(row.executed) : ''), right: true },
        { head: 'registers', text: (row) => (row.registers > 0 ? String(row.registers) : ''), right: true },
        spillColumn,
      ],
    },
    { columns: limitColumns(rows, notes.mark), mark: (row) => row.mark },
  ]
  const table = tableLines(rows, { label: 'shader', groups, indent, columns })
  const marks = Object.entries(HOW_MARKS).filter(([how]) => rows.some((row) => row.how === how)).map(([, mark]) => mark)
  const percentages = "each unit's load, of its peak, in gpudebug's replay"
  const terms = termsOf(rows, { percentages, marks })
  const glossary = glossaryLines(terms, { indent, explained, footnotes: notes.entries() })
  return glossary.length > 0 ? [...table, '', ...glossary] : table
}

/**
 * Lines for the longest render pass of capture.js profileFrame's `heatmaps`: its label and its time as `passes` have
 * it, its cost map's file, then its `preview`, format/heatmaps.js': the cost map, then the other maps under it. Each
 * map's title and file sit over its image, the image and its legend HEATMAP_INSET further in, a line apart, and the
 * maps MAP_GAP lines apart, so each part reads as its map's.
 */
function heatmapLines(heatmaps, passes, { indent, clip }) {
  const [longest] = heatmaps ?? []
  if (!longest) return []
  const pad = ' '.repeat(indent)
  const padded = (rows) => rows.map((line) => `${pad}${line}`)
  const inset = (rows) => rows.map((line) => `${pad}${' '.repeat(HEATMAP_INSET)}${line}`)
  const ms = passes.find((pass) => pass.label === longest.pass)?.ms
  const time = Number.isFinite(ms) ? `  ${chalk.bold(`${ms.toFixed(2)} ms`)}` : ''
  const lines = [`${pad}${clip(longest.pass)}${time}`, `${pad}${chalk.cyan(longest.files.cost ?? longest.folder)}`]
  if (!longest.preview) return lines
  const { cost, maps, flats } = longest.preview
  lines.push('', ...inset(cost.image), '', ...inset(cost.legend))
  const gap = Array(MAP_GAP).fill('')
  for (const map of maps) {
    lines.push(...gap, ...padded(map.head), '', ...inset(map.image))
    if (map.legend.length > 0) lines.push('', ...inset(map.legend))
  }
  if (flats.length > 0) lines.push(...gap, ...padded(flats))
  return lines
}

const MOST_RESOURCES = 10 // the largest resources listed
const MEMORY_KINDS = [
  ['texture', 'Textures'],
  ['render target', 'Render targets'],
  ['buffer', 'Buffers'],
]

// `bytes` in few digits, like 12.4 MB
function bytesOf(bytes) {
  const [size, unit] = [[2 ** 30, 'GB'], [2 ** 20, 'MB'], [2 ** 10, 'KB']].find(([size]) => bytes >= size) ?? [1, 'B']
  const value = bytes / size
  return `${unit === 'B' ? value : value.toFixed(value >= 100 ? 0 : 1)} ${unit}`
}

// a texture format as WebGPU and Metal both name it, like rgba8unormsrgb: Apple GPUs store depth24plus as Depth32Float
const formatKey = (format) =>
  String(format ?? '')
    .toLowerCase()
    .replace(/[-_]/g, '')
    .replace(/^depth24plus/, 'depth32float')

/**
 * Each of the page's resources, memory.js's `memory`, and its own in Metal, capture.js's `metal`, as a Map: a texture
 * of the same width, height and format, a buffer of the same label, and either about as big, the closest of those
 * not taken by a larger one. Metal keeps no label for a texture the capture only has views of.
 */
export function matchMetal(memory, metal) {
  const free = [...(metal ?? [])]
  const matches = new Map()
  const close = (resource, other) => other.bytes >= 0.75 * resource.bytes && other.bytes <= 1.5 * resource.bytes + 256
  const alike = (resource, other) =>
    resource.kind === 'buffer'
      ? other.kind === 'buffer' && other.label === resource.label
      : other.kind !== 'buffer' &&
        other.width === resource.width &&
        other.height === resource.height &&
        formatKey(other.format) === formatKey(resource.format)
  for (const resource of [...memory].sort((a, b) => b.bytes - a.bytes)) {
    let best = -1
    free.forEach((other, i) => {
      if (!alike(resource, other) || !close(resource, other)) return
      if (best < 0 || Math.abs(other.bytes - resource.bytes) < Math.abs(free[best].bytes - resource.bytes)) best = i
    })
    if (best >= 0) matches.set(resource, free.splice(best, 1)[0])
  }
  return matches
}

/**
 * Lines for the page's live resources, memory.js's `memory`: each kind's bytes with a bar to the largest kind, and how
 * many there are, then the total and the largest resources, those of the same kind, label and shape as one. `metal`,
 * capture.js's resources, adds Metal's sizes beside them (matchMetal): each kind's, Metal's resources the page's match
 * of their kind and the others of the kind Metal's usage gives, and each of the largest whose resources all matched.
 */
function memoryLines(memory, metal, { indent, clip }) {
  if (!memory?.length) return []
  const pad = ' '.repeat(indent)
  const sumOf = (resources) => resources.reduce((sum, resource) => sum + resource.bytes, 0)
  const inMetal = (bytes) => (metal?.length ? chalk.dim(`${bytesOf(bytes).padStart(8)} in Metal`) : '')
  const matches = matchMetal(memory, metal)
  const kindInMetal = new Map([...matches].map(([resource, other]) => [other, resource.kind]))
  const kinds = MEMORY_KINDS.map(([kind, name]) => {
    const of = memory.filter((resource) => resource.kind === kind)
    const metalBytes = sumOf(metal?.filter((other) => (kindInMetal.get(other) ?? other.kind) === kind) ?? [])
    return { name, count: of.length, bytes: sumOf(of), metalBytes }
  }).filter((kind) => kind.count > 0 || kind.metalBytes > 0)
  const most = Math.max(...kinds.map((kind) => kind.bytes))
  const width = Math.max(...kinds.map((kind) => kind.name.length), 'Total'.length)
  const countWidth = Math.max(...kinds.map((kind) => String(kind.count).length))
  const lines = kinds.map(({ name, count, bytes, metalBytes }) => {
    const cells = most > 0 && bytes > 0 ? Math.max(1, Math.round((30 * bytes) / most)) : 0
    const amount = chalk.bold(bytesOf(bytes).padStart(8))
    const bar = `${COST_FILL(cells)}${' '.repeat(30 - cells)}`
    const counted = chalk.dim(String(count).padEnd(countWidth))
    return `${pad}${name.padEnd(width)}  ${amount}  ${bar}  ${counted}  ${inMetal(metalBytes)}`.trimEnd()
  })
  const total = `${pad}${'Total'.padEnd(width)}  ${chalk.bold(bytesOf(sumOf(memory)).padStart(8))}`
  lines.push(`${total}${' '.repeat(36 + countWidth)}${inMetal(sumOf(metal ?? []))}`.trimEnd())
  // the largest, alike ones as one
  const alike = new Map()
  for (const resource of memory) {
    const key = `${resource.kind}\0${resource.label}\0${resource.shape}`
    const group = alike.get(key) ?? { ...resource, bytes: 0, members: [] }
    group.bytes += resource.bytes
    group.members.push(resource)
    alike.set(key, group)
  }
  const metalOf = ({ members }) =>
    members.every((resource) => matches.has(resource))
      ? inMetal(sumOf(members.map((resource) => matches.get(resource))))
      : ''
  const largest = [...alike.values()].sort((a, b) => b.bytes - a.bytes).slice(0, MOST_RESOURCES)
  const names = largest.map((resource) => clip(resource.label || `unnamed ${resource.kind}`))
  const nameWidth = Math.max(...names.map(widthOf))
  const metals = largest.map(metalOf)
  const shapes = largest.map(
    ({ shape, kind, members }) => `${shape || kind}${members.length > 1 ? ` ×${members.length}` : ''}`,
  )
  const shapeWidth = Math.max(...shapes.map((shape) => shape.length))
  lines.push(
    '',
    ...largest.map((resource, i) => {
      const name = `${names[i]}${' '.repeat(nameWidth - widthOf(names[i]))}`
      const amount = chalk.bold(bytesOf(resource.bytes).padStart(8))
      const shape = chalk.dim(metals[i] ? shapes[i].padEnd(shapeWidth) : shapes[i])
      return `${pad}${name}  ${amount}  ${shape}  ${metals[i]}`.trimEnd()
    }),
  )
  return lines
}

export function formatTrace(
  summary,
  {
    title = '',
    frame = null,
    fps = Number.NaN,
    clockBound = false,
    limits = null,
    threads = null,
    shaders = null,
    heatmaps = null,
    memory = null,
    resources = null,
    notes = [],
    warnings = [],
  } = {},
) {
  const ms = (value) => `${value.toFixed(2).padStart(6)} ms`
  const maxLabel = Math.max(16, Math.min(48, COLUMNS - 56))
  const clip = (label) => (label.length > maxLabel ? `${label.slice(0, maxLabel - 1)}…` : label)

  // the passes' fills, by size: the largest each its own, the rest one between them
  const passes = summary.passes.map((pass, i) => ({ ...pass, fill: FILLS[Math.min(i, OWN_FILLS)] }))
  const own = passes.length > OWN_FILLS + 1 ? OWN_FILLS : passes.length
  const rest = passes.slice(own)
  const split = (msOf) => {
    const parts = passes.slice(0, own).map((pass) => ({ ms: msOf(pass), fill: pass.fill }))
    if (rest.length > 0) parts.push({ ms: rest.reduce((sum, pass) => sum + msOf(pass), 0), fill: FILLS[OWN_FILLS] })
    return parts
  }
  const graphs = [
    { label: 'Frame', ms: summary.frameMs, parts: split((pass) => pass.ms) },
    ...Object.keys(summary.channels ?? {}).map((channel) => ({
      label: channel,
      ms: summary.channels[channel],
      parts: split((pass) => pass.channels?.[channel] ?? 0),
    })),
  ]
  // each graph's label and time, then its bar: on the same line when the terminal is wide enough
  const graphLabel = (label, value) => `${INDENT}${label.padEnd(8)}  ${chalk.bold(ms(value))}`
  const graphLead = widthOf(graphLabel('', 0)) + 2
  const sideBySide = COLUMNS - graphLead >= 48
  const graphStart = sideBySide ? graphLead : INDENT.length
  const underBar = graphStart + 1
  // a graph past the budget ends with its share of it in red, which the bars leave room for
  const over = (value) => (value > BUDGET_MS ? `${((value / BUDGET_MS) * 100).toFixed(0)}%` : '')
  const overWidth = Math.max(0, ...graphs.map((graph) => over(graph.ms)).filter(Boolean).map((text) => text.length + 2))
  const graphWidth = Math.max(10, Math.min(80, COLUMNS - graphStart - 3 - overWidth))
  const graphScale = scale(graphs.map((graph) => graph.ms), graphWidth)
  const graph = ({ label, ms: value, parts }) => {
    // parts scaled to add up to the graph's time
    const sum = parts.reduce((all, part) => all + Math.max(part.ms, 0), 0)
    const scaled =
      sum > 0 ? parts.map((part) => ({ ...part, ms: (value * part.ms) / sum })) : [{ ms: value, fill: FILLS[0] }]
    const track = `${chalk.dim('▕')}${graphScale.track(graphScale.cells(scaled))}`.trimEnd()
    const bar = over(value) ? `${track}  ${chalk.red(over(value))}` : track
    return sideBySide ? [`${graphLabel(label, value)}  ${bar}`] : [graphLabel(label, value), INDENT + bar]
  }

  // each part of the frame and its time, down then across in as few rows as fit from `start`, each column lined up
  const restMs = rest.reduce((sum, pass) => sum + pass.ms, 0)
  const legend = [
    ...passes.slice(0, own).map((pass) => ({ fill: pass.fill, label: clip(pass.label), ms: pass.ms })),
    ...(rest.length > 0 ? [{ fill: FILLS[OWN_FILLS], label: `${rest.length} more passes`, ms: restMs }] : []),
  ]
  const cell = (entry, column) => {
    const width = Math.max(...column.map((other) => other.label.length))
    return `${entry.fill.swatch} ${entry.label.padEnd(width)}  ${chalk.bold(ms(entry.ms))}`
  }
  const legendAt = (start) => {
    for (let rows = 1; ; rows++) {
      const columns = []
      for (let i = 0; i < legend.length; i += rows) columns.push(legend.slice(i, i + rows))
      const width = columns.reduce((sum, column) => sum + widthOf(cell(column[0], column)) + 4, -4)
      if (start + width < COLUMNS || columns.length <= 1) {
        return Array.from({ length: rows }, (_, row) =>
          columns
            .filter((column) => row < column.length)
            .map((column) => cell(column[row], column))
            .join('    '),
        ).map((line) => ' '.repeat(start) + line)
      }
    }
  }
  // under the bar, or from the labels when that takes two rows fewer
  const under = legend.length > 0 ? legendAt(underBar) : []
  const wide = legend.length > 0 ? legendAt(INDENT.length) : []
  const legendLines = wide.length <= under.length - 2 ? wide : under

  const passRows = passes.map((pass) => ({ label: clip(pass.label), ms: pass.ms, fill: pass.fill, spread: '' }))
  const effects = summary.effects
    .filter((effect) => Number.isFinite(effect.ms))
    .map((effect) => {
      const spread = !Number.isFinite(effect.interval)
        ? '±?'
        : effect.interval > summary.tolerance
          ? `±${effect.interval.toFixed(2)}`
          : ''
      return { label: clip(effect.name), ms: changeOf(effect), fill: COST_FILL, spread }
    })

  // label, ms and its interval, then the bar: on the same line when it fits
  const rows = [...passRows, ...effects]
  const width = Math.max(0, ...rows.map((row) => widthOf(row.label)))
  const spreadWidth = Math.max(0, ...rows.map((row) => row.spread.length))
  const lead = INDENT.length + width + 11 + (spreadWidth > 0 ? spreadWidth + 1 : 0) + 2
  const inline = COLUMNS - lead - 1 >= 10
  const barWidth = Math.max(10, Math.min(50, COLUMNS - (inline ? lead : INDENT.length) - 1))
  const rowScale = scale(rows.map((row) => row.ms), barWidth)
  const row = ({ label, ms: value, fill, spread }) => {
    const number = chalk.bold(ms(value))
    const interval = spreadWidth > 0 ? ` ${chalk.dim(spread.padStart(spreadWidth))}` : ''
    const numbers = `${INDENT}${label}${' '.repeat(width - widthOf(label))}  ${number}${interval}`
    const bar = rowScale.track(rowScale.cells([{ ms: value, fill }]))
    return (inline ? `${numbers}  ${bar}` : `${numbers}\n${INDENT}${bar}`).trimEnd()
  }

  // the page's frames a second, and while it recorded where that differs
  const shown = Number.isFinite(fps) ? fps : summary.fps
  const recording =
    Number.isFinite(fps) && Math.abs(summary.fps - fps) > 0.1 * fps ? `, ${summary.fps.toFixed(0)} while recording` : ''
  const held = clockBound ? chalk.yellow(', the GPU below its top clock') : ''
  const ran = Number.isFinite(shown)
    ? `${chalk.dim('the page ran at')} ${chalk.bold(`${shown.toFixed(0)} fps`)}${chalk.dim(recording)}${held} ${chalk.dim('·')} `
    : ''

  const out = []
  if (title) out.push('', title)
  if (frame) out.push(...(title ? [''] : []), ...frame.map((line) => `${INDENT}${line}`))
  out.push(
    '',
    item(`${chalk.bold('GPU time')} ${chalk.dim('—')}`, `${ran}${chalk.dim('│ marks 16.67 ms, 60 fps')}`),
    ...graph(graphs[0]),
    ...(legendLines.length > 0 ? ['', ...legendLines] : []),
    '',
    ...graphs.slice(1).flatMap(graph),
  )
  if (passRows.length > 0) out.push('', chalk.bold('  Passes'), ...passRows.map(row))
  if (effects.length > 0) {
    const detail = "how much each changes the frame's time, on against off · ± its margin of error, 95% sure"
    out.push('', heading('Effects', detail), ...effects.map(row))
  }
  // the glossary entries already given, which a later section's glossary leaves out
  const explained = new Set()
  const shaderRows = shaderLines(shaders, { indent: INDENT.length, columns: COLUMNS, clip, explained })
  if (shaderRows.length > 0) {
    const detail = "the costliest, their GPU time a frame, and what holds each back in gpudebug's replay"
    out.push('', heading('Shaders', detail), ...shaderRows)
  }
  const limitRows = limitLines(summary, limits, threads, { indent: INDENT.length, columns: COLUMNS, clip, explained })
  if (limitRows.length > 0) {
    const detail = limits
      ? "what holds each pass back, from the GPU's counters as the page ran"
      : 'the registers its shaders spill to memory, or that hold a threadgroup to fewer threads'
    out.push('', heading('Limits', detail), ...limitRows)
  }
  const memoryRows = memoryLines(memory, resources, { indent: INDENT.length, clip })
  if (memoryRows.length > 0) out.push('', chalk.bold('  GPU memory'), ...memoryRows)
  const heatmapRows = heatmapLines(heatmaps, summary.passes, { indent: INDENT.length, clip })
  if (heatmapRows.length > 0) {
    const detail = "where on screen the longest render pass's fragment shaders spent their time, in gpudebug's replay"
    out.push('', heading('Heatmaps', detail), ...heatmapRows)
  }
  if (warnings.length > 0) {
    out.push(
      '',
      chalk.bold.yellow('  Warnings'),
      ...warnings.map((text) => item(chalk.yellow('▲'), text, { indent: 4 })),
    )
  }
  if (notes.length > 0) {
    out.push('', chalk.bold('  Notes'), ...notes.map((text) => item(chalk.dim('•'), text, { indent: 4 })))
  }
  return out.join('\n')
}
