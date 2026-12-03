/**
 * The heatmaps capture.js saves, as the report previews them: the longest render pass's cost map, then the other maps,
 * one under another: the draw call that shaded each pixel, each named with its share of the cost, the overdraw, the
 * divergence and the instructions. They're drawn by terminal-image in half blocks, which any terminal with colors
 * shows. gpudebug samples the counters on only some GPU cores, and grays the tiles the others ran: the preview fills
 * those in from the maps that cover every tile, the draw that covered each pixel and its overdraw.
 *
 *   const preview = await previewHeatmap(heatmaps[0], { width: 116, height: 40 }) // `heatmaps[0].preview`
 *   preview.cost // the cost map's lines; preview.details, the other maps' lines under their titles
 */
import sharp from 'sharp'
import { cellsOf, linesOf, narrowed } from './image.js'
import { chalk, widthOf } from './style.js'

export const PREVIEWED = 'cost' // the map previewed at full size, by its file's name
// The maps under the cost map, by their files' names: their titles, what they show, and the ends of their legends'
// scales. Each runs to its highest 1%, where gpudebug's run to their highest value, so a few outliers don't wash out
// the rest. `sampled` maps gray the tiles gpudebug didn't sample, and `none` ones leave clear, and so dark, the pixels
// with none, and say so where that's all of them.
const DETAILS = [
  { file: 'draws', title: 'Draw calls', about: 'which one shaded each pixel', low: 'cheapest', high: 'costliest' },
  {
    file: 'overdraw',
    title: 'Overdraw',
    about: 'layers shaded per pixel',
    low: 'fewest layers',
    high: 'most',
    none: 'none, each pixel shaded once',
    dark: 'dark: shaded once',
  },
  {
    file: 'divergence',
    title: 'Divergence',
    about: 'lanes idled by branches',
    low: 'fewest idle lanes',
    high: 'most',
    sampled: true,
  },
  {
    file: 'instructions',
    title: 'Instructions',
    about: 'instructions run per pixel',
    low: 'fewest',
    high: 'most',
    sampled: true,
  },
]
const COST_SCALE = { low: 'cheapest', high: 'costliest' } // the ends of the cost map's legend
const BAR = 16 // the cells of a legend's color bar
const FLAT = 6 // the spread between a map's 1st and 99th percentile values, of RAMP, under which it's flat
const SOLE_DRAW = 0.99 // the share of the pixels one draw shades for the map to say it covers the pass
const LISTED_DRAW = 0.005 // the share of the cost a draw takes to get a swatch of its own
const MEASURED_DRAW = 0.01 // the share of the sampled pixels a draw takes for its cost per pixel to count
const COSTLIER = 1.2 // a draw's cost per pixel, against the pass's, for it to be listed as costlier
const MOST_COSTLIER = 3
const NAME_WIDTH = 24 // the columns a draw call's name takes at most in the legend
// gpudebug's colors: gray where a tile ran on a core it didn't sample, clear where a pixel cost nothing
const UNSAMPLED = [34, 34, 34]
const NOTHING = [17, 18, 20]
// its ramp, rgb(RAMP, RAMP - v, RAMP - v) for a value v from none, 0, to the map's most, RAMP
const RAMP = 204
const RIDGE = 2000 // the pixels' worth of evidence that pulls each draw's fit toward the whole pass's
const TILE = 32 // the side of the tiles gpudebug grays, in pixels
const WIDTH = 0.9 // the share of a wide terminal's width the maps take

/**
 * The maps of `heatmap`, one of capture.js profileFrame's, as terminal-image's lines, `{ cost, maps, flats }`: the
 * cost map as `{ image, legend }`, DETAILS' maps as `{ file, head, image, legend }`, their title and file, a line
 * each, above the image and its scale under it, and a line for each flat one. Each map is as large as fits in
 * `height` rows and `width` columns, WIDTH of them in a wide terminal. Unsampled tiles are filled in. Null for a pass
 * without a cost map.
 */
export async function previewHeatmap({ files, draws = [] }, { width, height = Infinity }) {
  if (!files[PREVIEWED]) return null
  const map = await pixelsOf(files[PREVIEWED])
  // a map the same size as the cost map, or null
  const sized = async (name) => {
    const other = files[name] ? await pixelsOf(files[name]) : null
    return other?.info.width === map.info.width && other?.info.height === map.info.height ? other : null
  }
  const opened = {}
  for (const { file } of DETAILS) opened[file] = await sized(file)
  const sampled = { data: map.data, info: map.info }
  const guides = { draws: opened.draws?.data, overdraw: opened.overdraw?.data }
  map.data = fillUnsampled(map.data, guides, map.info)
  const extent = drawnExtent(map)
  const fit = narrowed({ width, height }, WIDTH)
  const cost = { image: await draw(map, extent, fit), legend: scale(rampShade, COST_SCALE, fit.width) }

  const maps = []
  const flats = []
  for (const detail of DETAILS) {
    if (!opened[detail.file]) continue
    const made =
      detail.file === 'draws'
        ? await drawsPreview(opened.draws, sampled, extent, fit, draws)
        : await rampPreview(opened[detail.file], detail, { extent, fit, guides })
    if (!made) continue
    const title = chalk.bold(detail.title)
    if (made.flat) {
      flats.push(`${title} ${chalk.dim(`${detail.about} — ${made.flat}`)}`)
      continue
    }
    const named = widthOf(`${title} ${detail.about}`) <= width ? `${title} ${chalk.dim(detail.about)}` : title
    const head = [named, chalk.cyan(files[detail.file])]
    maps.push({ file: detail.file, head, image: made.lines, legend: made.legend ?? [] })
  }
  return { cost, maps, flats }
}

const LEAST_MOST = { low: 'least', high: 'most' }
// The maps the HTML report shows at full size, by their files' names: the cost map, then those gpudebug saves beside
// DETAILS', each with its title, what it shows and the ends of its scale.
const FULL = [
  { file: 'cost', title: 'Cost', about: 'GPU time each pixel took', ...COST_SCALE },
  DETAILS[1],
  DETAILS[2],
  DETAILS[3],
  { file: 'alu', title: 'ALU', about: 'time each pixel spent on math', ...LEAST_MOST },
  { file: 'non-alu', title: 'Non-ALU', about: 'time each pixel spent on memory and textures', ...LEAST_MOST },
  { file: 'latency', title: 'Latency', about: 'time each pixel took start to end, waits included', ...LEAST_MOST },
]

/**
 * The maps of `heatmap`, one of capture.js profileFrame's, at full size for the HTML report, as `{ width, height, maps,
 * draws }`, each cut to the part fragments ran over. `maps` are FULL's, each `{ file, title, about, low, high, dark,
 * low1, high99, flat, webp }`: its values from 0 to 255, its unsampled tiles filled in, as a lossless WebP whose red
 * is the value, clear where nothing was shaded; the values at its lowest and highest 1%, and `flat`, what a flat one
 * says in place of its image. `draws` is the draws map as `{ webp, list }`, each pixel's draw as red plus 256 ×
 * green, 0 for none and i for list[i - 1], from the costliest: `{ name, share, pixels, perPixel, measured }` as
 * drawShares has them, named where capture.js's `draws` have its color. Null for a pass without a cost map.
 */
export async function heatmapImages({ files, draws: named = [] }) {
  if (!files[PREVIEWED]) return null
  const cost = await pixelsOf(files[PREVIEWED])
  const { info } = cost
  const extent = drawnExtent(cost)
  const opened = {}
  for (const file of new Set([...FULL.map((map) => map.file), 'draws'])) {
    const other = files[file] ? await pixelsOf(files[file]) : null
    if (other?.info.width === info.width && other?.info.height === info.height) opened[file] = other
  }
  const guides = { draws: opened.draws?.data, overdraw: opened.overdraw?.data }
  const [width, height] = [Math.min(extent.width, info.width), Math.min(extent.height, info.height)]
  const webp = (pixels) => sharp(pixels, { raw: { width, height, channels: 4 } }).webp({ lossless: true }).toBuffer()

  const maps = []
  for (const detail of FULL) {
    if (!opened[detail.file]) continue
    const data = fillUnsampled(opened[detail.file].data, guides, info)
    const counts = histogram({ data, info }, extent, Boolean(detail.none))
    if (counts.every((count) => count === 0)) continue
    const [low, high] = [percentile(counts, 0.01), percentile(counts, 0.99)]
    const none = detail.none && percentile(counts, 0.5) === 0
    const flat = high - low < FLAT ? (none ? detail.none : 'even across the pass') : null
    const [low1, high99] = [low, high].map((value) => Math.round((value * 255) / RAMP))
    const pixels = Buffer.alloc(width * height * 4)
    for (let y = 0; y < height; y++) {
      for (let x = 0, p = y * info.width * 4, o = y * width * 4; x < width; x++, p += 4, o += 4) {
        if (!onRamp(data, p)) continue
        pixels[o] = Math.round(((RAMP - data[p + 1]) * 255) / RAMP)
        pixels[o + 3] = 255
      }
    }
    const { file, title, about, dark = null } = detail
    const scale = { low: detail.low, high: detail.high, dark }
    maps.push({ file, title, about, ...scale, low1, high99, flat, webp: await webp(pixels) })
  }

  let draws = null
  const rows = opened.draws ? drawShares(opened.draws, cost, extent) : []
  if (rows.length > 0) {
    const names = new Map(named.map(({ color: [r, g, b], name }) => [(r << 16) | (g << 8) | b, name]))
    const index = new Map(rows.map((row, i) => [row.key, i + 1]))
    const { data } = opened.draws
    const pixels = Buffer.alloc(width * height * 4)
    for (let y = 0; y < height; y++) {
      for (let x = 0, p = y * info.width * 4, o = y * width * 4; x < width; x++, p += 4, o += 4) {
        if (!data[p + 3]) continue
        const i = index.get((data[p] << 16) | (data[p + 1] << 8) | data[p + 2])
        pixels[o] = i & 255
        pixels[o + 1] = i >> 8
        pixels[o + 3] = 255
      }
    }
    const list = rows.map(({ key, share, pixels, perPixel, measured }) => ({
      name: names.get(key) ?? null,
      share,
      pixels,
      perPixel,
      measured,
    }))
    draws = { webp: await webp(pixels), list }
  }
  return { width, height, maps, draws }
}

/**
 * A map on gpudebug's ramp as `{ lines, legend }`, its image, filled in as DETAILS' `detail` says and stretched to its
 * highest 1%, and its scale, or as `{ flat }`, what a flat one says in place of its image. Null for a map with no
 * values.
 */
async function rampPreview(map, detail, { extent, fit, guides }) {
  const counts = histogram(map, extent, Boolean(detail.none))
  if (counts.every((count) => count === 0)) return null
  const [low, high] = [percentile(counts, 0.01), percentile(counts, 0.99)]
  if (high - low < FLAT) {
    return { flat: detail.none && percentile(counts, 0.5) === 0 ? detail.none : 'even across the pass' }
  }
  if (detail.sampled) map.data = fillUnsampled(map.data, guides, map.info)
  stretch(map.data, 0, high)
  return { lines: await draw(map, extent, fit), legend: scale(rampShade, detail, fit.width) }
}

/**
 * The draws map as `{ lines, legend }`: each draw in the color of its share of the pass's cost along `shadeOf`, from
 * purple, the cheapest, to yellow, the costliest, each cell the draw that shaded most of it. Its legend is the scale,
 * then the shares, from the costliest, as many as fit under the map, then the draws whose pixels cost COSTLIER than the
 * pass's or more, by how much, with their shares. Each is named where `named`, capture.js's `{ color, name }`, has its
 * color. `{ flat }` where one draw shades the whole pass, and null for a map without draws. `cost` is the cost map as
 * gpudebug saved it, its unsampled tiles gray.
 */
async function drawsPreview(draws, cost, extent, fit, named) {
  const rows = drawShares(draws, cost, extent)
  if (rows.length === 0) return null
  const names = new Map(named.map(({ color: [r, g, b], name }) => [(r << 16) | (g << 8) | b, name]))
  const nameOf = ({ key }) => {
    const name = names.get(key)
    return name && name.length > NAME_WIDTH ? `${name.slice(0, NAME_WIDTH - 1)}…` : name
  }
  const sole = rows.find((row) => row.pixels >= SOLE_DRAW)
  if (sole) return { flat: `one draw call${nameOf(sole) ? `, ${nameOf(sole)},` : ''} covers the pass` }
  const most = rows[0].share
  const shades = new Map(rows.map((row) => [row.key, shadeOf(most > 0 ? row.share / most : 0)]))
  const shaded = Buffer.from(draws.data)
  for (let p = 0; p < shaded.length; p += 4) {
    const shade = shaded[p + 3] && shades.get((shaded[p] << 16) | (shaded[p + 1] << 8) | shaded[p + 2])
    if (shade) shaded.set(shade, p)
  }
  const lines = await draw({ data: shaded, info: draws.info }, extent, fit, { majority: true })
  const room = Math.max(...lines.map(widthOf))
  const swatch = (row) => `${chalk.rgb(...shades.get(row.key))('■')}${nameOf(row) ? ` ${nameOf(row)}` : ''}`
  const share = ({ share }) => (share >= 0.01 ? `${Math.round(share * 100)}%` : '<1%')
  const listed = rows.filter((row) => row.share >= LISTED_DRAW)
  const bar = scale(shadeOf, DETAILS[0], fit.width)
  if (listed.length === 0) return { lines, legend: bar }
  let shares = chalk.dim('cost')
  let shown = 0
  for (const row of listed) {
    const next = `${shares}  ${swatch(row)} ${share(row)}`
    const more = rows.length - shown - 1 > 0 ? ` +${rows.length - shown - 1} more`.length + 1 : 0
    if (widthOf(next) + more > room) break
    shares = next
    shown++
  }
  if (shown < rows.length) shares += chalk.dim(`  +${rows.length - shown} more`)
  const costlier = rows
    .filter((row) => row.measured && row.perPixel >= COSTLIER)
    .sort((a, b) => b.perPixel - a.perPixel)
    .slice(0, MOST_COSTLIER)
  if (costlier.length === 0) return { lines, legend: [...bar, shares] }
  const perPixel = costlier.map((row) => `${swatch(row)} ${row.perPixel.toFixed(1)}× ${chalk.dim(`(${share(row)})`)}`)
  return { lines, legend: [...bar, shares, `${chalk.dim('per pixel')}  ${perPixel.join('  ')}`] }
}

// d3-color's cubehelix basis
const [A, B, C, D, E] = [-0.14861, 1.78277, -0.29227, -0.90649, 1.97294]

// `rgb`, channels from 0 to 255, as d3-color's cubehelix `{ h, s, l }`
function cubehelixOf([r, g, b]) {
  ;[r, g, b] = [r / 255, g / 255, b / 255]
  const l = ((B * C - D * A) * b + E * D * r - E * B * g) / (B * C - D * A + E * D - E * B)
  const k = (E * (g - l) - C * (b - l)) / D
  const s = Math.sqrt(k * k + (b - l) ** 2) / (E * l * (1 - l))
  const h = s ? (Math.atan2(k, b - l) * 180) / Math.PI - 120 : Number.NaN
  return { h: h < 0 ? h + 360 : h, s, l }
}

// d3-color's cubehelix `{ h, s, l }` as rgb, channels from 0 to 255
function rgbOf({ h, s, l }) {
  const angle = ((Number.isNaN(h) ? 0 : h) + 120) * (Math.PI / 180)
  const a = (Number.isNaN(s) ? 0 : s) * l * (1 - l)
  const [cos, sin] = [Math.cos(angle), Math.sin(angle)]
  const rgb = [l + a * (A * cos + B * sin), l + a * (C * cos + D * sin), l + a * E * cos]
  return rgb.map((channel) => Math.max(0, Math.min(255, Math.round(channel * 255))))
}

// the ends of the draws' scale, CSS purple and yellow
const [CHEAPEST, COSTLIEST] = [cubehelixOf([128, 0, 128]), cubehelixOf([255, 255, 0])]

// The color at `t`, from 0 to 1, of d3.interpolateCubehelixLong('purple', 'yellow'): hue, saturation and lightness
// each straight from one end to the other, the hue the long way round, through blue and green, the lightness rising.
function shadeOf(t) {
  const along = (from, to) => from + (to - from) * Math.min(1, Math.max(0, t))
  return rgbOf({
    h: along(CHEAPEST.h, COSTLIEST.h),
    s: along(CHEAPEST.s, COSTLIEST.s),
    l: along(CHEAPEST.l, COSTLIEST.l),
  })
}

/**
 * Each draw call in the `draws` map, `key` its color there, from the costliest: the share of the drawn pixels it
 * shaded, its share of the cost of the pixels `cost` sampled, and its cost per sampled pixel against the pass's,
 * `measured` where it has MEASURED_DRAW of them.
 */
function drawShares(draws, cost, extent) {
  const byColor = new Map()
  let [drawn, sampled, total] = [0, 0, 0]
  for (let y = 0; y < Math.min(extent.height, draws.info.height); y++) {
    for (let x = 0, p = y * draws.info.width * 4; x < Math.min(extent.width, draws.info.width); x++, p += 4) {
      if (!draws.data[p + 3]) continue
      const key = (draws.data[p] << 16) | (draws.data[p + 1] << 8) | draws.data[p + 2]
      let row = byColor.get(key)
      if (!row) byColor.set(key, (row = { key, drawn: 0, sampled: 0, cost: 0 }))
      row.drawn++
      drawn++
      if (!onRamp(cost.data, p)) continue
      row.sampled++
      row.cost += RAMP - cost.data[p + 1]
      sampled++
      total += RAMP - cost.data[p + 1]
    }
  }
  return [...byColor.values()]
    .map((row) => ({
      key: row.key,
      pixels: row.drawn / drawn,
      share: total > 0 ? row.cost / total : 0,
      perPixel: total > 0 && row.sampled > 0 ? row.cost / row.sampled / (total / sampled) : 0,
      measured: row.sampled >= MEASURED_DRAW * sampled,
    }))
    .sort((a, b) => b.share - a.share || b.pixels - a.pixels)
}

// A legend's lines: `low`, a bar of BAR cells along `shade`, from 0 to 1, and `high`, after `dark` where it's given,
// on a line of its own where the two don't fit in `width` columns.
function scale(shade, { low, high, dark }, width) {
  const bar = Array.from({ length: BAR }, (_, i) => chalk.rgb(...shade(i / (BAR - 1)))('█')).join('')
  const line = `${chalk.dim(low)} ${bar} ${chalk.dim(high)}`
  if (!dark) return [line]
  const both = `${chalk.dim(dark)}   ${line}`
  return widthOf(both) <= width ? [both] : [chalk.dim(dark), line]
}

// the color at `t`, from 0 to 1, on gpudebug's ramp
const rampShade = (t) => [RAMP, Math.round(RAMP * (1 - t)), Math.round(RAMP * (1 - t))]

// the PNG `file`'s RGBA pixels, as sharp has them
const pixelsOf = (file) => sharp(file).ensureAlpha().raw().toBuffer({ resolveWithObject: true })

// whether the RGBA pixel at `p` of `data` is on gpudebug's ramp: neither clear nor gray
const onRamp = (data, p) => data[p + 3] > 0 && data[p] === RAMP && data[p + 1] === data[p + 2]

// how many of the pixels of `map`'s top left `extent` are on the ramp at each value, from 0 to RAMP, its clear ones
// counted as 0 where `clearIsNone`
function histogram({ data, info }, extent, clearIsNone) {
  const counts = new Float64Array(RAMP + 1)
  for (let y = 0; y < Math.min(extent.height, info.height); y++) {
    for (let x = 0, p = y * info.width * 4; x < Math.min(extent.width, info.width); x++, p += 4) {
      if (onRamp(data, p)) counts[RAMP - data[p + 1]]++
      else if (clearIsNone && data[p + 3] === 0) counts[0]++
    }
  }
  return counts
}

// the value at `share` of `counts`, a histogram's, from the lowest; 0 for an empty one
function percentile(counts, share) {
  const total = counts.reduce((sum, count) => sum + count, 0)
  let seen = 0
  for (let value = 0; value <= RAMP; value++) {
    seen += counts[value]
    if (seen > 0 && seen >= share * total) return value
  }
  return 0
}

// `data`'s ramp pixels rescaled in place, `low` to none and `high` to RAMP, those past it held there
function stretch(data, low, high) {
  if (high <= low) return
  for (let p = 0; p < data.length; p += 4) {
    if (!onRamp(data, p)) continue
    const value = Math.round((Math.max(0, RAMP - data[p + 1] - low) * RAMP) / (high - low))
    data[p + 1] = data[p + 2] = RAMP - Math.min(RAMP, value)
  }
}

/**
 * A map's RGBA pixels, `map`, with its gray ones filled in: each from a line fitted to the values of the sampled
 * pixels of its draw, in `draws`, against their overdraw, in `overdraw`, plus how far the nearest sampled tile of that
 * draw sits from that line, carried across the draw's own pixels. Without the guides, the nearest sampled tile's
 * offset from the pass's mean. Clear pixels stay clear, and so do gray ones no draw covered.
 */
function fillUnsampled(map, { draws = null, overdraw = null }, { width, height }) {
  const count = width * height
  const value = new Float32Array(count)
  const known = new Uint8Array(count)
  // each pixel's draw, by an index from 0, or -1 where none covered it
  const drawOf = new Int32Array(count).fill(-1)
  // the overdraw, on its log ramp from 0 to 1
  const layers = new Float32Array(count)
  const ids = new Map()
  let sampled = 0
  for (let i = 0, p = 0; i < count; i++, p += 4) {
    const gray = map[p] === UNSAMPLED[0] && map[p + 1] === UNSAMPLED[1] && map[p + 2] === UNSAMPLED[2]
    known[i] = map[p + 3] > 0 && !gray ? 1 : 0
    sampled += known[i]
    value[i] = RAMP - map[p + 1]
    if (draws?.[p + 3]) {
      const key = (draws[p] << 16) | (draws[p + 1] << 8) | draws[p + 2]
      if (!ids.has(key)) ids.set(key, ids.size)
      drawOf[i] = ids.get(key)
    }
    if (overdraw?.[p + 3]) layers[i] = (RAMP - overdraw[p + 1]) / RAMP
  }
  if (sampled === 0 || sampled === count) return map

  // value ≈ a + b·layers by least squares, over the whole pass, then per draw pulled toward that by RIDGE
  const slots = ids.size + 1 // slot 0 for the pixels no draw covered
  const sums = new Float64Array(slots * 5) // n, Σlayers, Σlayers², Σvalue, Σlayers·value
  for (let i = 0; i < count; i++) {
    if (!known[i]) continue
    const o = (drawOf[i] + 1) * 5
    sums[o] += 1
    sums[o + 1] += layers[i]
    sums[o + 2] += layers[i] * layers[i]
    sums[o + 3] += value[i]
    sums[o + 4] += layers[i] * value[i]
  }
  const solve = (n, x, xx, y, xy) => {
    const det = n * xx - x * x
    return Math.abs(det) < 1e-9 ? [n ? y / n : 0, 0] : [(xx * y - x * xy) / det, (n * xy - x * y) / det]
  }
  const total = [0, 0, 0, 0, 0]
  for (let o = 0; o < sums.length; o++) total[o % 5] += sums[o]
  const [a0, b0] = solve(...total)
  const lines = new Float64Array(slots * 2)
  for (let slot = 0, o = 0; slot < slots; slot++, o += 5) {
    const [a, b] = solve(sums[o] + RIDGE, sums[o + 1], sums[o + 2] + RIDGE, sums[o + 3] + RIDGE * a0, sums[o + 4] + RIDGE * b0)
    lines[slot * 2] = a
    lines[slot * 2 + 1] = b
  }
  const fitted = (i) => lines[(drawOf[i] + 1) * 2] + lines[(drawOf[i] + 1) * 2 + 1] * layers[i]

  // each sampled pixel's offset from its line, as the mean of its tile's pixels of the same draw
  const offset = new Float32Array(count)
  const columns = Math.ceil(width / TILE)
  const groupOf = (i) => (Math.floor(i / width / TILE) * columns + Math.floor((i % width) / TILE)) * slots + drawOf[i] + 1
  const groups = new Map()
  for (let i = 0; i < count; i++) {
    if (!known[i]) continue
    const group = groups.get(groupOf(i)) ?? { sum: 0, n: 0 }
    group.sum += value[i] - fitted(i)
    group.n++
    groups.set(groupOf(i), group)
  }
  for (let i = 0; i < count; i++) {
    if (!known[i]) continue
    const { sum, n } = groups.get(groupOf(i))
    offset[i] = sum / n
  }
  // carried from all the sampled pixels at once, breadth first, a step at a time onto pixels of the same draw
  const reached = Uint8Array.from(known)
  const queue = new Int32Array(count)
  let [head, tail] = [0, 0]
  for (let i = 0; i < count; i++) if (known[i]) queue[tail++] = i
  while (head < tail) {
    const i = queue[head++]
    const x = i % width
    for (const j of [x > 0 ? i - 1 : -1, x < width - 1 ? i + 1 : -1, i - width, i + width]) {
      if (j < 0 || j >= count || reached[j] || drawOf[j] !== drawOf[i]) continue
      reached[j] = 1
      offset[j] = offset[i]
      queue[tail++] = j
    }
  }

  const filled = Buffer.from(map)
  for (let i = 0, p = 0; i < count; i++, p += 4) {
    if (known[i] || !map[p + 3]) continue
    if (draws && drawOf[i] < 0) {
      filled.fill(0, p, p + 4)
      continue
    }
    const v = Math.round(Math.max(0, Math.min(RAMP, fitted(i) + offset[i])))
    filled[p] = RAMP
    filled[p + 1] = filled[p + 2] = RAMP - v
    filled[p + 3] = 255
  }
  return filled
}

// The size of the part of `map` that fragments ran over: gpudebug pads a pass's maps to whole tiles, and leaves the
// padding clear.
function drawnExtent({ data, info }) {
  let [width, height] = [0, 0]
  for (let y = 0; y < info.height; y++) {
    for (let x = 0; x < info.width; x++) {
      if (data[(y * info.width + x) * 4 + 3] === 0) continue
      width = Math.max(width, x + 1)
      height = y + 1
    }
  }
  return width > 0 ? { width, height } : { width: info.width, height: info.height }
}

/**
 * `map`, its top left `extent`, as large as fits in `fit`'s columns and rows, as terminal-image's lines: a pixel a
 * column and two a row, each the mean of the pixels it covers, or with `majority` the color most of them have,
 * leaving out any still gray, and gray only where it covers nothing else.
 */
function draw({ data, info }, extent, fit, { majority = false } = {}) {
  const [width, height] = [Math.min(extent.width, info.width), Math.min(extent.height, info.height)]
  const { columns, rows } = cellsOf(width, height, fit)
  const [outWidth, outHeight] = [columns, rows * 2]
  const sums = new Float64Array(outWidth * outHeight * 4)
  const counts = [] // with `majority`, each cell's colors and how many pixels have each
  for (let y = 0; y < height; y++) {
    const row = Math.min(outHeight - 1, Math.floor((y * outHeight) / height)) * outWidth
    for (let x = 0; x < width; x++) {
      const i = (y * info.width + x) * 4
      const [r, g, b, a] = [data[i], data[i + 1], data[i + 2], data[i + 3]]
      if (a > 0 && r === UNSAMPLED[0] && g === UNSAMPLED[1] && b === UNSAMPLED[2]) continue
      const color = a > 0 ? [r, g, b] : NOTHING
      const o = (row + Math.min(outWidth - 1, Math.floor((x * outWidth) / width))) * 4
      if (majority) {
        const key = (color[0] << 16) | (color[1] << 8) | color[2]
        const votes = (counts[o / 4] ??= new Map())
        votes.set(key, (votes.get(key) ?? 0) + 1)
        continue
      }
      sums[o] += color[0]
      sums[o + 1] += color[1]
      sums[o + 2] += color[2]
      sums[o + 3]++
    }
  }
  const pixels = Buffer.alloc(outWidth * outHeight * 3)
  for (let p = 0; p < outWidth * outHeight; p++) {
    if (majority) {
      const [key] = [...(counts[p] ?? [])].reduce((most, entry) => (entry[1] > most[1] ? entry : most), [-1, 0])
      const color = key < 0 ? UNSAMPLED : [key >> 16, (key >> 8) & 255, key & 255]
      pixels.set(color, p * 3)
      continue
    }
    const n = sums[p * 4 + 3]
    for (let c = 0; c < 3; c++) pixels[p * 3 + c] = n > 0 ? Math.round(sums[p * 4 + c] / n) : UNSAMPLED[c]
  }
  return linesOf(pixels, columns, rows)
}
