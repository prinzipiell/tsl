/**
 * 05 Heatmaps. A meadow frame made here at low resolution (sky, a great hill, a tall tree and dense grass), mapped the
 * way gpudebug maps the longest render pass: each pixel's cost, the draw call that shaded it, its overdraw, divergence
 * and instructions. Each map draws on a canvas as chunky terminal pixels, two to a character cell. On first reveal the
 * map resolves from ASCII noise through digits into pixels; the tabs wipe from one map to the next under a scanline.
 */
import * as fx from '../fx.js'
import { heatmaps, run } from '../data.js'

export const W = 192 // the frame's pixels across
export const H = 108 // and down
const BLOCK_W = 3 // the pixels a glyph covers across while a map resolves
const BLOCK_H = 6 // and down
const TILE = 6 // the side of the tiles gpudebug samples or grays, in pixels
const SAMPLED_SHARE = 0.26 // the share of the tiles it samples
const UNSAMPLED = [34, 34, 34] // gpudebug's gray, where a tile ran on a core it didn't sample
const RAMP = 204 // gpudebug's ramp, rgb(RAMP, RAMP - v, RAMP - v) for a value v from 0 to RAMP
const CLEAR = -1 // a map's value where nothing was shaded, which leaves it dark
const GRAY = -2 // and on a tile gpudebug didn't sample
const SAMPLED_MAPS = new Set(['cost', 'divergence', 'instructions']) // the maps gpudebug grays tiles in
const SCALE_CELLS = 16 // the cells of a legend's color bar
const DIGITS_FOR = 0.18 // the share of the resolve a block shows its digit for, before its pixels
const DIR = '/tmp/' // where --out saves by default
const FONT = "'JetBrains Mono', ui-monospace, Menlo, monospace"

// the scene's draw calls, named as the data names their shares
export const DRAWS = ['Sky', 'Terrain', 'Grass', 'Leaves', 'Bark']
const [SKY, TERRAIN, GRASS, LEAVES, BARK] = [0, 1, 2, 3, 4]

// what each map shows, and what to do about it
const TIPS = {
  cost: 'Deeper red is costlier: here, where grass blades stack up the hill and under the canopy.',
  draws: (top) =>
    `${top.name} takes ${shareText(top.share)} of the pass's cost: start there. Hover or tap a draw call below to find its pixels.`,
  overdraw:
    'Every layer past the first is shading thrown away. A depth prepass, sorting front to back or fewer transparent layers saves it.',
  divergence:
    'An if, a loop or a discard that splits neighbouring pixels leaves lanes of a SIMD group idle: here, the alpha-tested edges of leaves and grass blades.',
  instructions:
    'Where the shader runs more code than elsewhere: a simpler shader or a cheaper level of detail there saves it. High cost with few instructions points at costly ones, like texture reads.',
}

const clamp = (value, low = 0, high = 1) => Math.min(high, Math.max(low, value))
const mix = (a, b, t) => a.map((value, i) => value + (b[i] - value) * t)
const css = ([r, g, b]) => `rgb(${r}, ${g}, ${b})`
const pick = (chars) => chars[Math.floor(Math.random() * chars.length)]
const shareText = (share) => (share >= 0.01 ? `${Math.round(share * 100)}%` : '<1%')

// d3-color's cubehelix basis
const [A, B, C, D, E] = [-0.14861, 1.78277, -0.29227, -0.90649, 1.97294]

// `rgb`, channels from 0 to 255, as d3-color's cubehelix `{ h, s, l }`
function cubehelixOf([r, g, b]) {
  const [red, green, blue] = [r / 255, g / 255, b / 255]
  const l = ((B * C - D * A) * blue + E * D * red - E * B * green) / (B * C - D * A + E * D - E * B)
  const k = (E * (green - l) - C * (blue - l)) / D
  const s = Math.sqrt(k * k + (blue - l) ** 2) / (E * l * (1 - l))
  const h = s ? (Math.atan2(k, blue - l) * 180) / Math.PI - 120 : Number.NaN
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

/**
 * The color at `t`, from 0 to 1, of d3.interpolateCubehelixLong('purple', 'yellow'): hue, saturation and lightness
 * each straight from one end to the other, the hue the long way round, through blue and green.
 */
export function shadeOf(t) {
  const along = (from, to) => from + (to - from) * clamp(t)
  return rgbOf({
    h: along(CHEAPEST.h, COSTLIEST.h),
    s: along(CHEAPEST.s, COSTLIEST.s),
    l: along(CHEAPEST.l, COSTLIEST.l),
  })
}

/** The color at `t`, from 0 to 1, on gpudebug's ramp: light gray for none, deeper red for more. */
export const rampShade = (t) => [RAMP, Math.round(RAMP * (1 - t)), Math.round(RAMP * (1 - t))]

// each draw call's place on the draws' scale: its share of the pass's cost against the costliest's
const SHARES = new Map(heatmaps.draws.map((row) => [row.name, row.share]))
const MOST_SHARE = Math.max(0, ...heatmaps.draws.map((row) => row.share))
const DRAW_T = DRAWS.map((name) => (MOST_SHARE > 0 ? (SHARES.get(name) ?? 0) / MOST_SHARE : 0))
const DRAW_COLORS = DRAW_T.map(shadeOf)

/** A draw call's color on the draws map, by its share of the pass's cost. */
const drawColor = (share) => shadeOf(MOST_SHARE > 0 ? share / MOST_SHARE : 0)

// A pseudo-random number from 0 to 1 for integer coordinates and a seed.
function hash(x, y, seed) {
  let h = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263) ^ Math.imul(seed | 0, 1442695041)
  h = Math.imul(h ^ (h >>> 13), 1274126177)
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296
}

const smooth = (t) => t * t * (3 - 2 * t)

// value noise, smooth between integer coordinates
function noise(x, y, seed) {
  const [xi, yi] = [Math.floor(x), Math.floor(y)]
  const [u, v] = [smooth(x - xi), smooth(y - yi)]
  const a = hash(xi, yi, seed)
  const b = hash(xi + 1, yi, seed)
  const c = hash(xi, yi + 1, seed)
  const d = hash(xi + 1, yi + 1, seed)
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v
}

// noise summed over octaves, from 0 to 1
function fbm(x, y, seed, octaves = 3) {
  let [sum, amplitude, total] = [0, 0.5, 0]
  for (let octave = 0; octave < octaves; octave++) {
    sum += amplitude * noise(x, y, seed + octave * 101)
    total += amplitude
    x = x * 2.03 + 17.1
    y = y * 2.03 + 9.7
    amplitude *= 0.5
  }
  return sum / total
}

// The tree: a trunk from its base up to where the canopy hides it, branches as segments [x0, y0, x1, y1, half width],
// and a canopy of overlapping ellipses [x, y, rx, ry].
const TREE_X = W * 0.665
const TREE_BASE = H * 0.745
const TREE_TOP = H * 0.3
const BRANCHES = [
  [TREE_X + 0.5, H * 0.48, TREE_X - 22, H * 0.25, 1.5],
  [TREE_X + 1, H * 0.43, TREE_X + 21, H * 0.22, 1.4],
  [TREE_X - 0.5, H * 0.32, TREE_X + 3, H * 0.08, 1.3],
  [TREE_X - 12, H * 0.33, TREE_X - 30, H * 0.31, 0.9],
]
const LOBES = [
  [TREE_X, 20, 27, 15],
  [TREE_X - 25, 27, 17, 11],
  [TREE_X + 25, 25, 18, 11],
  [TREE_X - 12, 10, 17, 10],
  [TREE_X + 13, 9, 17, 10],
  [TREE_X + 1, 2, 15, 8],
  [TREE_X - 37, 34, 10, 6.5],
  [TREE_X + 38, 33, 10, 6.5],
]

// the hill's silhouette: the row the sky ends at, in column x
function horizonAt(x) {
  const u = (x + 0.5) / W
  return H * (0.3 - 0.19 * Math.exp(-(((u - 0.3) / 0.26) ** 2))) + 3 * (fbm(u * 7, 0.5, 3) - 0.5)
}

function segmentDistance(px, py, [x0, y0, x1, y1]) {
  const [dx, dy] = [x1 - x0, y1 - y0]
  const t = clamp(((px - x0) * dx + (py - y0) * dy) / (dx * dx + dy * dy))
  return Math.hypot(px - x0 - dx * t, py - y0 - dy * t)
}

function barkAt(px, py) {
  if (py >= TREE_TOP && py <= TREE_BASE + 0.5) {
    const t = (TREE_BASE - py) / (TREE_BASE - TREE_TOP)
    const center = TREE_X + 2.4 * Math.sin(t * 2.8) - 1.2
    const half = 3.4 - 1.6 * t + Math.max(0, 0.14 - t) * 20
    if (Math.abs(px - center) < half) return true
  }
  return BRANCHES.some((branch) => segmentDistance(px, py, branch) < branch[4])
}

// how far inside the canopy a point is: above 0 inside, its edge ragged
function canopyAt(px, py) {
  let field = -1
  for (const [x, y, rx, ry] of LOBES) field = Math.max(field, 1 - ((px - x) / rx) ** 2 - ((py - y) / ry) ** 2)
  return field + 0.45 * (fbm(px / 5, py / 4, 31) - 0.5)
}

/**
 * The frame, a value per pixel: the draw call that shaded it, the layers shaded on it, its cost (the draws' shares
 * of it matching the data's), the share of its SIMD lanes idled by branches, the instructions run, its color as the
 * page drew it, and whether gpudebug sampled its tile. `*Top` are the values the maps' scales run up to.
 */
function buildScene() {
  const count = W * H
  const scene = {
    draw: new Uint8Array(count),
    layers: new Uint8Array(count),
    cost: new Float32Array(count),
    divergence: new Float32Array(count),
    instructions: new Float32Array(count),
    shot: new Uint8ClampedArray(count * 3),
    sampled: new Uint8Array(count),
  }
  const canopy = new Uint8Array(count)
  const grassLayers = new Uint8Array(count)
  const leafLayers = new Uint8Array(count)
  const tips = new Float32Array(count)
  const horizon = Float32Array.from({ length: W }, (_, x) => horizonAt(x))
  // where the grass starts below the horizon, as a share of the ground's depth, and how far its blades reach above
  const grassStart = Float32Array.from({ length: W }, (_, x) => 0.15 + 0.14 * fbm(x / 16, 3.3, 7, 2))
  const blades = Float32Array.from({ length: W }, (_, x) => 2.6 * hash(x, 7, 5) ** 0.6)

  for (let y = 0, i = 0; y < H; y++) {
    for (let x = 0; x < W; x++, i++) {
      const [px, py] = [x + 0.5, y + 0.5]
      const ground = py >= horizon[x]
      const depth = ground ? clamp((py - horizon[x]) / (H - horizon[x])) : 0
      const top = horizon[x] + grassStart[x] * (H - horizon[x]) - blades[x]
      let grass = ground && py >= top
      // a path winding up the hill, and soil between the near blades
      if (grass && depth > 0.12) {
        const path = W * (0.4 + 0.09 * Math.sin(depth * 4.2 + 0.6) + 0.05 * depth)
        if (Math.abs(px - path) < 0.8 + 11 * depth * depth - 1.6 * hash(x, y, 9)) grass = false
      }
      if (grass && depth > 0.55 && fbm(px / 1.6, py / 7, 13, 2) < 0.28 + 0.2 * (depth - 0.55)) grass = false
      const field = canopyAt(px, py)
      const inside = clamp(field / 0.35)
      const leaf = field > 0 && fbm(px / 2.3, py / 2.3, 41) > 0.62 - 0.42 * inside
      const bark = barkAt(px, py)

      let draw = ground ? TERRAIN : SKY
      if (leaf) draw = LEAVES
      else if (bark && !(grass && py > TREE_BASE - 2.5)) draw = BARK
      else if (grass) draw = GRASS

      // grass behind the trunk fails the depth test; leaves shade across the canopy, holes and all
      if (grass && draw !== BARK) {
        const density = (1 - depth) ** 0.7 * (0.55 + 0.9 * fbm(px / 11, py / 5, 21))
        grassLayers[i] = Math.max(1, Math.min(1 + Math.round(5 * density), 1 + Math.floor(py - top)))
      }
      if (field > 0) leafLayers[i] = 1 + Math.round(4.2 * inside * (0.4 + fbm(px / 6, py / 6, 51, 2)))
      canopy[i] = field > 0 ? 1 : 0
      tips[i] = grass ? py - top : 0
      scene.draw[i] = draw
      scene.layers[i] = 1 + grassLayers[i] + leafLayers[i]
      scene.sampled[i] = hash(Math.floor(x / TILE), Math.floor(y / TILE), 77) < SAMPLED_SHARE ? 1 : 0
    }
  }

  const sums = new Float64Array(DRAWS.length)
  for (let y = 0, i = 0; y < H; y++) {
    for (let x = 0; x < W; x++, i++) {
      const [px, py] = [x + 0.5, y + 0.5]
      const draw = scene.draw[i]
      const ground = py >= horizon[x]
      const depth = ground ? clamp((py - horizon[x]) / (H - horizon[x])) : 0
      // the share of the neighbours another draw call shaded: an alpha-tested edge
      let [differ, around] = [0, 0]
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const [nx, ny] = [x + dx, y + dy]
          if ((!dx && !dy) || nx < 0 || ny < 0 || nx >= W || ny >= H) continue
          around++
          if (scene.draw[ny * W + nx] !== draw) differ++
        }
      }
      const edge = differ / around
      const grain = fbm(px / 3, py / 3, 81, 2)
      const detail = fbm(px / 9, py / 5, 61, 2)
      let divergence = 0.05 + 0.2 * edge
      if (draw === SKY) divergence = 0.01 + 0.03 * grain
      else if (draw === TERRAIN) divergence = 0.05 + 0.14 * fbm(px / 7, py / 4, 71, 2) + 0.3 * edge
      else if (draw === GRASS) divergence = 0.08 + 0.55 * edge + 0.025 * grassLayers[i] * grain
      else if (draw === LEAVES) divergence = 0.22 + 0.5 * edge + 0.25 * grain
      // the canopy's holes, where every leaf fragment was discarded
      if (canopy[i] && draw !== LEAVES) divergence = Math.max(divergence, 0.42 + 0.3 * grain)
      scene.divergence[i] = clamp(divergence)

      const base = draw === BARK ? 0.9 + 0.3 * detail : ground ? 0.45 + 0.3 * detail : 0.12 + 0.05 * (py / horizon[x])
      scene.cost[i] = base + (grassLayers[i] * 0.34 + leafLayers[i] * 0.42) * (1 + 0.9 * divergence)
      scene.instructions[i] =
        (draw === BARK ? 172 : ground ? 236 + 70 * detail : 38) + grassLayers[i] * 92 + leafLayers[i] * 118
      sums[draw] += scene.cost[i]

      // the frame as the page drew it
      const shade = fbm(px / 2, py / 2, 97, 2)
      const haze = [176, 198, 212]
      let rgb
      if (draw === SKY) rgb = mix([88, 142, 210], [194, 214, 230], clamp(py / horizon[x]) ** 1.4)
      else if (draw === TERRAIN) {
        rgb = mix([96, 126, 70], [138, 112, 80], detail).map((channel) => channel * (0.8 + 0.35 * shade))
        rgb = mix(rgb, haze, 0.6 * (1 - depth) ** 4)
      } else if (draw === GRASS) {
        rgb = mix([44, 100, 34], [126, 176, 62], clamp(0.9 * shade + 0.25 * (1 - grassLayers[i] / 6)))
        if (tips[i] < 1.5) rgb = mix(rgb, [176, 200, 96], 0.45)
        rgb = mix(rgb, haze, 0.5 * (1 - depth) ** 5)
      } else if (draw === LEAVES) {
        rgb = mix([26, 62, 32], [96, 146, 60], clamp(0.8 * shade + 0.35 * (1 - py / 44)))
      } else rgb = mix([62, 44, 32], [118, 88, 62], shade)
      scene.shot.set(rgb, i * 3)
    }
  }

  // each draw call's cost pulled halfway, in ratio and within bounds, toward its share of the pass's in the data,
  // keeping the map's contrast
  const total = sums.reduce((sum, value) => sum + value, 0)
  const factors = DRAWS.map((name, draw) => {
    const share = SHARES.get(name) ?? 0
    return share > 0 && sums[draw] > 0 ? clamp(Math.sqrt((share * total) / sums[draw]), 0.6, 1.6) : 1
  })
  for (let i = 0; i < count; i++) scene.cost[i] *= factors[scene.draw[i]]

  const topOf = (values, share) => {
    const sorted = Float32Array.from(values).sort()
    return sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))] || 1
  }
  scene.costTop = topOf(scene.cost, 0.995)
  scene.divergenceTop = topOf(scene.divergence, 0.99)
  scene.instructionsTop = topOf(scene.instructions, 0.99)
  scene.layersTop = Math.max(2, topOf(scene.layers, 0.99))
  return scene
}

let built = null
const sceneOf = () => (built ??= buildScene())

// a map's value at pixel `i`, from 0 to 1 along its scale, or CLEAR or GRAY
function valueAt(scene, key, i, raw) {
  if (raw && SAMPLED_MAPS.has(key) && !scene.sampled[i]) return GRAY
  if (key === 'cost') return clamp(scene.cost[i] / scene.costTop)
  if (key === 'overdraw') return scene.layers[i] <= 1 ? CLEAR : clamp((scene.layers[i] - 1) / (scene.layersTop - 1))
  if (key === 'divergence') return clamp(scene.divergence[i] / scene.divergenceTop)
  if (key === 'instructions') return clamp(scene.instructions[i] / scene.instructionsTop)
  if (key === 'draws') return DRAW_T[scene.draw[i]]
  return 0
}

// a value as its map colors it, rgba
function colorOf(key, value) {
  if (value === CLEAR) return [0, 0, 0, 0]
  if (value === GRAY) return [...UNSAMPLED, 255]
  return [...(key === 'draws' ? shadeOf(value) : rampShade(value)), 255]
}

// the color of the pixels from (x0, y0) to (x1, y1), exclusive: the draw call most of them show on the draws map,
// their mean elsewhere, and clear or gray where most of them are
function boxColor(scene, key, [x0, x1], [y0, y1], raw) {
  const count = (x1 - x0) * (y1 - y0)
  if (key === 'draws') {
    const votes = new Uint16Array(DRAWS.length)
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) votes[scene.draw[y * W + x]]++
    return [...DRAW_COLORS[votes.indexOf(Math.max(...votes))], 255]
  }
  if (key === 'screenshot') {
    const rgb = [0, 0, 0]
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) for (let c = 0; c < 3; c++) rgb[c] += scene.shot[(y * W + x) * 3 + c]
    }
    return [...rgb.map((channel) => channel / count), 255]
  }
  let [sum, shaded, clear, gray] = [0, 0, 0, 0]
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const value = valueAt(scene, key, y * W + x, raw)
      if (value === CLEAR) clear++
      else if (value === GRAY) gray++
      else ((sum += value), shaded++)
    }
  }
  if (clear * 2 > count) return colorOf(key, CLEAR)
  if (gray * 2 > count || !shaded) return colorOf(key, GRAY)
  return colorOf(key, sum / shaded)
}

// the source pixels output pixel `t` of `n` covers, of `size`
const spanOf = (t, n, size) => {
  const start = Math.floor((t * size) / n)
  return [start, Math.max(start + 1, Math.floor(((t + 1) * size) / n))]
}

/**
 * The map `key` (cost, draws, overdraw, divergence, instructions, or screenshot, the frame as the page drew it) as
 * RGBA pixels, `width` by `height`. `raw` keeps gpudebug's gray tiles; `focus`, a draw call's index, dims the others.
 */
function mapImage(key, width = W, height = H, { raw = false, focus = -1 } = {}) {
  const scene = sceneOf()
  const out = new Uint8ClampedArray(width * height * 4)
  const full = width === W && height === H
  for (let ty = 0, o = 0; ty < height; ty++) {
    for (let tx = 0; tx < width; tx++, o += 4) {
      const i = ty * W + tx
      let rgba
      if (!full) rgba = boxColor(scene, key, spanOf(tx, width, W), spanOf(ty, height, H), raw)
      else if (key === 'screenshot') rgba = [...scene.shot.subarray(i * 3, i * 3 + 3), 255]
      else if (key === 'draws') rgba = [...DRAW_COLORS[scene.draw[i]], 255]
      else rgba = colorOf(key, valueAt(scene, key, i, raw))
      if (full && focus >= 0 && scene.draw[i] !== focus) rgba = [rgba[0] * 0.2, rgba[1] * 0.2, rgba[2] * 0.2, rgba[3]]
      out.set(rgba, o)
    }
  }
  return out
}

/** A legend's color bar: the rgb of each of its SCALE_CELLS cells, from one end of a map's scale to the other. */
function scaleCells(key) {
  const shade = key === 'draws' ? shadeOf : rampShade
  return Array.from({ length: SCALE_CELLS }, (_, i) => shade(i / (SCALE_CELLS - 1)))
}

export function mount(el) {
  const maps = heatmaps.maps
  const draws = [...heatmaps.draws].sort((a, b) => b.share - a.share)
  const [top] = draws
  const [screenW, screenH] = run.size.split('×').map(Number)
  const pathOf = (key) => `${DIR}${heatmaps.folder}/${key}.png`
  const esc = fx.esc

  el.append(
    fx.headWithNeeds(
      fx.sectionHead({
        index: '05',
        name: 'Heatmaps',
        detail: "where on screen the longest render pass's fragment shaders spent their time, in gpudebug's replay",
        lede: "A picture of where the time went. gpudebug replays one captured frame and maps, pixel by pixel, what the longest render pass's shaders cost; the report previews each map right in your terminal.",
      }),
    ),
  )

  const chip = (row, text) => {
    const index = DRAWS.indexOf(row.name)
    return `<button type="button" class="hm-chip" data-draw="${index}" aria-pressed="false" style="--swatch:${css(drawColor(row.share))}"><span class="hm-sw" aria-hidden="true">■</span>${esc(row.name)} ${text}</button>`
  }
  const tabs = maps
    .map(
      (map, i) =>
        `<button type="button" class="hm-tab" role="tab" id="hm-tab-${esc(map.key)}" data-key="${esc(map.key)}"
          aria-controls="hm-panel" aria-selected="${i === 0}" tabindex="${i === 0 ? 0 : -1}">
          <canvas class="hm-thumb" width="${W}" height="${H}" aria-hidden="true"></canvas>
          <b>${esc(map.title)}</b><span class="hm-tab-about">${esc(map.detail)}</span></button>`,
    )
    .join('')

  const term = fx.h(`
    <div class="term hm-term" data-reveal>
      <div class="term-bar">
        <span class="hm-bar-title">${esc(heatmaps.folder)}</span>
        <span class="hm-bar-meta">${heatmaps.images} images · ${heatmaps.passesSaved} render passes</span>
      </div>
      <div class="hm-body">
        <div class="hm-pass">
          <span class="bold">${esc(heatmaps.pass)}</span>
          <span class="bold">${fx.fmtMs(heatmaps.ms)}</span>
          <span class="dim">the longest render pass</span>
        </div>
        <p class="hm-tabs-label" id="hm-tabs-label">${maps.length} heatmaps of the longest render pass, each a different
          measure of the same pixels: pick one to show it</p>
        <div class="hm-tabs" role="tablist" aria-labelledby="hm-tabs-label">${tabs}</div>
        <div class="hm-panel" id="hm-panel" role="tabpanel" aria-labelledby="hm-tab-${esc(maps[0].key)}">
          <div class="hm-head"><span class="bold hm-title"></span> <span class="dim hm-about"></span></div>
          <div class="hm-path"></div>
          <div class="hm-frame" tabindex="0" role="group" aria-label="Heatmap: hover a pixel, or press the arrow keys, to read it out">
            <canvas class="hm-canvas" role="img"></canvas>
            <div class="hm-probe" hidden></div>
            <div class="hm-readout" hidden></div>
          </div>
          <div class="hm-legend">
            <div class="hm-scale"></div>
            <div class="hm-line"><span class="dim hm-key">cost</span>${draws.map((row) => chip(row, shareText(row.share))).join('')}</div>
            <div class="hm-line"><span class="dim hm-key">per pixel</span>${heatmaps.perPixel
              .map((row) => chip(row, `${row.times.toFixed(1)}× <span class="dim">(${shareText(row.share)})</span>`))
              .join('')}</div>
          </div>
          <div class="hm-tools">
            <label class="hm-switch">
              <input type="checkbox" class="hm-raw" />
              <span class="hm-box" aria-hidden="true"></span>
              <span class="hm-switch-text"></span>
            </label>
            <span class="dim hm-hint">hover or tap a pixel · arrow keys on the focused map</span>
          </div>
          <p class="hm-tip"></p>
          <div class="hm-sr" aria-live="polite"></div>
        </div>
      </div>
    </div>`)

  el.append(term)

  const $ = (selector) => term.querySelector(selector)
  const tabButtons = [...term.querySelectorAll('.hm-tab')]
  // each tab's preview of its map
  for (const tab of tabButtons) {
    const thumb = tab.querySelector('.hm-thumb')
    thumb.getContext('2d').putImageData(new ImageData(mapImage(tab.dataset.key), W, H), 0, 0)
  }
  const panel = $('.hm-panel')
  const frame = $('.hm-frame')
  const canvas = $('.hm-canvas')
  const probe = $('.hm-probe')
  const readout = $('.hm-readout')
  const raw = $('.hm-raw')
  const live = $('.hm-sr')
  const chips = [...term.querySelectorAll('.hm-chip')]
  const ctx = canvas.getContext('2d')

  const state = { key: maps[0].key, raw: false, focus: -1, pinned: -1, probe: null }
  // the map shown, and the one it replaces while a wipe runs, at one canvas pixel a map pixel
  const [front, back] = [document.createElement('canvas'), document.createElement('canvas')]
  for (const layer of [front, back]) Object.assign(layer, { width: W, height: H })
  const frontCtx = front.getContext('2d')
  const backCtx = back.getContext('2d')

  let scale = 1
  let revealed = fx.reduced
  let visible = false
  let anim = null
  let raf = 0

  // the glyph blocks a map resolves through, the ones nearer the middle first
  const columns = W / BLOCK_W
  const rows = H / BLOCK_H
  const blocks = Array.from({ length: columns * rows }, (_, b) => {
    const [bx, by] = [b % columns, Math.floor(b / columns)]
    const r = clamp(Math.hypot((bx / columns - 0.5) * 1.4, by / rows - 0.55) / 0.95)
    return {
      bx,
      by,
      at: 0.32 + 0.48 * r + 0.18 * Math.random(),
      glyph: pick(fx.GLYPHS),
      alpha: 0.15 + 0.45 * Math.random(),
    }
  })

  function compose() {
    if (!frontCtx) return
    const pixels = mapImage(state.key, W, H, { raw: state.raw, focus: state.focus })
    frontCtx.putImageData(new ImageData(pixels, W, H), 0, 0)
  }

  // each block's mean value on the map, as a digit, and its mean color
  function blockDigits() {
    if (!frontCtx) return
    const scene = sceneOf()
    const pixels = frontCtx.getImageData(0, 0, W, H).data
    for (const block of blocks) {
      let [sum, shaded, r, g, b] = [0, 0, 0, 0, 0]
      for (let y = block.by * BLOCK_H; y < (block.by + 1) * BLOCK_H; y++) {
        for (let x = block.bx * BLOCK_W; x < (block.bx + 1) * BLOCK_W; x++) {
          const i = y * W + x
          const value = valueAt(scene, state.key, i, false)
          if (value < 0) continue
          sum += value
          shaded++
          r += pixels[i * 4]
          g += pixels[i * 4 + 1]
          b += pixels[i * 4 + 2]
        }
      }
      block.digit = shaded ? String(Math.min(9, Math.floor((sum / shaded) * 10))) : ''
      block.color = shaded ? css([r / shaded, g / shaded, b / shaded].map(Math.round)) : ''
    }
  }

  // the seams between character rows, two map pixels each
  function seams() {
    if (scale < 4) return
    const thickness = Math.max(1, Math.round(scale / 8))
    ctx.fillStyle = 'rgba(2, 4, 5, 0.42)'
    for (let row = 2; row < H; row += 2) ctx.fillRect(0, row * scale - thickness, W * scale, thickness)
  }

  function paintMap() {
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    ctx.imageSmoothingEnabled = false
    ctx.drawImage(front, 0, 0, W * scale, H * scale)
    seams()
  }

  // the map at `t` of its resolve: blocks still to come show noise, then their digit
  function paintResolve(t) {
    if (t > 0) paintMap()
    else ctx.clearRect(0, 0, canvas.width, canvas.height)
    const [bw, bh] = [BLOCK_W * scale, BLOCK_H * scale]
    ctx.font = `700 ${Math.round(bh * 0.6)}px ${FONT}`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    for (const block of blocks) {
      if (t >= block.at) continue
      const [x, y] = [block.bx * bw, block.by * bh]
      ctx.clearRect(x, y, bw, bh)
      if (block.digit && t >= block.at - DIGITS_FOR) {
        ctx.fillStyle = block.color
        ctx.fillText(block.digit, x + bw / 2, y + bh / 2)
        continue
      }
      if (t > 0 && Math.random() < 0.3) block.glyph = pick(fx.GLYPHS)
      ctx.fillStyle = `rgba(94, 234, 212, ${Math.min(1, block.alpha * (0.6 + 0.9 * t))})`
      ctx.fillText(block.glyph, x + bw / 2, y + bh / 2)
    }
  }

  // the new map above a scanline sweeping down, the old one below, a row of digits trailing the line
  function paintWipe(t) {
    const eased = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2
    const line = eased * (H + 3)
    const cut = clamp(Math.floor(line), 0, H)
    const [width, height] = [canvas.width, canvas.height]
    ctx.clearRect(0, 0, width, height)
    ctx.imageSmoothingEnabled = false
    if (cut < H) ctx.drawImage(back, 0, cut, W, H - cut, 0, cut * scale, width, (H - cut) * scale)
    if (cut > 0) ctx.drawImage(front, 0, 0, W, cut, 0, 0, width, cut * scale)
    seams()
    const trail = Math.max(0, cut - 2)
    if (cut > trail) {
      ctx.clearRect(0, trail * scale, width, (cut - trail) * scale)
      ctx.font = `700 ${Math.max(6, Math.round(2 * scale * 0.85))}px ${FONT}`
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      for (let x = 0; x < W; x += 2) {
        ctx.fillStyle = `rgba(94, 234, 212, ${0.35 + 0.6 * Math.random()})`
        ctx.fillText(String(Math.floor(Math.random() * 10)), (x + 1) * scale, (trail + (cut - trail) / 2) * scale)
      }
    }
    ctx.save()
    ctx.shadowColor = 'rgba(94, 234, 212, 0.9)'
    ctx.shadowBlur = 4 * scale
    ctx.fillStyle = 'rgba(204, 251, 241, 0.95)'
    const thickness = Math.max(2, scale * 0.5)
    ctx.fillRect(0, Math.min(line, H) * scale - thickness / 2, width, thickness)
    ctx.restore()
  }

  function paint() {
    if (!ctx) return
    if (!revealed) return paintResolve(0)
    if (!anim) return paintMap()
    const t = (performance.now() - anim.start) / anim.duration
    if (anim.kind === 'resolve') paintResolve(t)
    else paintWipe(t)
  }

  // runs while an animation does and the map is on screen
  function loop() {
    raf = 0
    if (!anim || !visible) return
    if (performance.now() - anim.start >= anim.duration) anim = null
    paint()
    if (anim) raf = requestAnimationFrame(loop)
  }
  const animate = (kind, duration) => {
    anim = fx.reduced ? null : { kind, duration, start: performance.now() }
    paint()
    if (anim && visible && !raf) raf = requestAnimationFrame(loop)
  }

  function reveal() {
    if (revealed) return
    revealed = true
    compose()
    blockDigits()
    animate('resolve', 2200)
  }

  function resize() {
    const ratio = window.devicePixelRatio || 1
    const next = Math.max(1, Math.ceil((frame.clientWidth * ratio) / W))
    if (next === scale && canvas.width === W * next) return
    scale = next
    canvas.width = W * scale
    canvas.height = H * scale
    paint()
  }

  function describe(map) {
    $('.hm-title').textContent = map.title
    $('.hm-about').textContent = map.detail
    $('.hm-path').textContent = pathOf(map.key)
    const [low, high] = map.scale
    const cells = scaleCells(map.key)
      .map((rgb) => `<span style="color:${css(rgb)}">█</span>`)
      .join('')
    $('.hm-scale').innerHTML =
      `${map.dark ? `<span class="dim hm-dark">${esc(map.dark)}</span>` : ''}<span class="dim">${esc(low)}</span><span class="hm-cells" role="img" aria-label="${esc(`a scale from ${low} to ${high}`)}">${cells}</span><span class="dim">${esc(high)}</span>`
    const tip = TIPS[map.key]
    $('.hm-tip').textContent = typeof tip === 'function' ? tip(top) : (tip ?? map.detail)
    const sampled = SAMPLED_MAPS.has(map.key)
    raw.disabled = !sampled
    $('.hm-switch-text').textContent = sampled
      ? "show the tiles gpudebug didn't sample, gray as it saved them"
      : 'no gray tiles: gpudebug maps this one in full'
    canvas.setAttribute('aria-label', `${map.title} map of ${heatmaps.pass}: ${map.detail}, from ${low} to ${high}.`)
  }

  function select(key) {
    if (key === state.key) return
    const map = maps.find((entry) => entry.key === key)
    if (!map) return
    for (const tab of tabButtons) {
      const on = tab.dataset.key === key
      tab.setAttribute('aria-selected', String(on))
      tab.tabIndex = on ? 0 : -1
    }
    panel.setAttribute('aria-labelledby', `hm-tab-${key}`)
    describe(map)
    if (!revealed) {
      state.key = key
      revealed = true
      compose()
      paint()
      return
    }
    backCtx?.clearRect(0, 0, W, H)
    backCtx?.drawImage(front, 0, 0)
    state.key = key
    compose()
    animate('wipe', 620)
    if (state.probe) probeAt(...state.probe)
  }

  function refresh() {
    if (!revealed) return
    compose()
    if (!anim) paint()
  }

  function setFocus(draw) {
    if (draw === state.focus) return
    state.focus = draw
    refresh()
  }

  function probeAt(x, y, spoken = false) {
    if (!revealed) reveal()
    const scene = sceneOf()
    state.probe = [x, y]
    const i = y * W + x
    const draw = scene.draw[i]
    const values = {
      cost: `${Math.min(100, Math.round((scene.cost[i] / scene.costTop) * 100))}%`,
      overdraw: String(scene.layers[i]),
      divergence: `${Math.round(scene.divergence[i] * 100)}%`,
      instructions: String(Math.round(scene.instructions[i])),
    }
    const names = { cost: 'cost', overdraw: 'layers', divergence: 'idle lanes', instructions: 'instructions' }
    const gray = state.raw && !scene.sampled[i]
    const at = [Math.round(((x + 0.5) / W) * screenW), Math.round(((y + 0.5) / H) * screenH)]
    readout.innerHTML = `
      <div class="hm-ro-head${state.key === 'draws' ? ' on' : ''}"><span class="hm-sw" style="--swatch:${css(DRAW_COLORS[draw])}" aria-hidden="true">■</span><b>${DRAWS[draw]}</b><span class="dim">${at[0]}, ${at[1]}</span></div>
      <dl>${Object.entries(names)
        .map(
          ([key, name]) =>
            `<div class="${key === state.key ? 'on' : ''}"><dt>${name}</dt><dd>${gray && SAMPLED_MAPS.has(key) ? '<span class="dim">gray tile</span>' : values[key]}</dd></div>`,
        )
        .join('')}</dl>`
    probe.hidden = false
    readout.hidden = false
    Object.assign(probe.style, {
      left: `${(x / W) * 100}%`,
      top: `${(y / H) * 100}%`,
      width: `${100 / W}%`,
      height: `${100 / H}%`,
    })
    // beside the probe, on the side with room
    const [fw, fh] = [frame.clientWidth, frame.clientHeight]
    const [px, py] = [((x + 0.5) / W) * fw, ((y + 0.5) / H) * fh]
    const [rw, rh] = [readout.offsetWidth, readout.offsetHeight]
    let left = px + 16
    if (left + rw > fw - 6) left = px - 16 - rw
    let topAt = py + 16
    if (topAt + rh > fh - 6) topAt = py - 16 - rh
    readout.style.left = `${clamp(left, 6, Math.max(6, fw - rw - 6))}px`
    readout.style.top = `${clamp(topAt, 6, Math.max(6, fh - rh - 6))}px`
    if (spoken) {
      live.textContent = `${DRAWS[draw]} at ${at[0]}, ${at[1]}: cost ${values.cost}, ${values.overdraw} layers, ${values.divergence} idle lanes, ${values.instructions} instructions`
    }
  }

  function hideProbe() {
    state.probe = null
    probe.hidden = true
    readout.hidden = true
  }

  const pixelOf = (event) => {
    const rect = canvas.getBoundingClientRect()
    return [
      clamp(Math.floor(((event.clientX - rect.left) / rect.width) * W), 0, W - 1),
      clamp(Math.floor(((event.clientY - rect.top) / rect.height) * H), 0, H - 1),
    ]
  }
  frame.addEventListener('pointermove', (event) => revealed && probeAt(...pixelOf(event)))
  frame.addEventListener('pointerdown', (event) => probeAt(...pixelOf(event)))
  frame.addEventListener('pointerleave', (event) => event.pointerType === 'mouse' && hideProbe())
  frame.addEventListener('blur', hideProbe)
  frame.addEventListener('focus', () => {
    if (!state.probe && frame.matches(':focus-visible')) probeAt(W >> 1, H >> 1, true)
  })
  frame.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') return hideProbe()
    const step = event.shiftKey ? 8 : 2
    const move = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[event.key]
    if (!move) return
    event.preventDefault()
    const [x, y] = state.probe ?? [W >> 1, H >> 1]
    probeAt(clamp(x + move[0], 0, W - 1), clamp(y + move[1], 0, H - 1), true)
  })

  for (const tab of tabButtons) tab.addEventListener('click', () => select(tab.dataset.key))
  $('.hm-tabs').addEventListener('keydown', (event) => {
    const index = tabButtons.indexOf(document.activeElement)
    const next = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: tabButtons.length - 1 }[event.key]
    if (index < 0 || next === undefined) return
    event.preventDefault()
    const tab = tabButtons[(next + tabButtons.length) % tabButtons.length]
    tab.focus()
    select(tab.dataset.key)
  })

  raw.addEventListener('change', () => {
    state.raw = raw.checked
    refresh()
    if (state.probe) probeAt(...state.probe)
  })

  for (const button of chips) {
    const draw = Number(button.dataset.draw)
    if (draw < 0) continue
    button.addEventListener('pointerenter', () => setFocus(draw))
    button.addEventListener('pointerleave', () => setFocus(state.pinned))
    button.addEventListener('focus', () => setFocus(draw))
    button.addEventListener('blur', () => setFocus(state.pinned))
    button.addEventListener('click', () => {
      state.pinned = state.pinned === draw ? -1 : draw
      for (const other of chips) other.setAttribute('aria-pressed', String(Number(other.dataset.draw) === state.pinned))
      setFocus(state.pinned)
    })
  }

  describe(maps[0])
  if (revealed) compose()
  new ResizeObserver(resize).observe(frame)
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting
    if (visible && anim && !raf) raf = requestAnimationFrame(loop)
  }).observe(frame)
  fx.onReveal(frame, reveal, { threshold: 0.35 })
}
