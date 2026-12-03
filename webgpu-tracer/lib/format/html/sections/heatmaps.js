/**
 * Heatmaps: where on screen each profiled render pass's fragment shaders spent their time in gpudebug's replay, every
 * pass and every map at full resolution. Buttons pick the pass and the map; the map draws on a canvas in a colormap for
 * the theme, zooms and pans, and the readout under it gives every map's value at the pixel under the pointer and the
 * draw that shaded it. The draws list lights a draw's pixels while hovered or focused, and a click, there or on the
 * map, keeps them lit; a shader hovered elsewhere lights its draws, where the pass has any. Where the pass has the
 * screenshot's shape, the screenshot shows under the map as the map's opacity drops.
 */
const DRAWS_MAP = {
  file: 'draws',
  title: 'Draw calls',
  about: 'which one shaded each pixel',
  low: 'cheapest',
  high: 'costliest',
}
const SOLE_DRAW = 0.99 // the share of the pixels one draw shades for it to cover the pass, as heatmaps.js has it
const MAGMA_FROM = 0.1 // where magma starts, past its black, so a map's lowest values stand apart from clear pixels
const DIMMED = 40 // the alpha, of 255, of the pixels of the draws not lit while one is
const MOST_ZOOM = 32 // screen pixels a map pixel, at most
const FIT_HEIGHT = 0.8 // the share of the window's height a fitted map takes at most
const SHAPE = 0.02 // how far a pass's aspect may differ from the screenshot's for the screenshot to show under it
const THUMB_HEIGHT = 56 // a map's preview in its tab, in CSS pixels
const ZOOMS = [
  ['fit', 'fit'],
  ['1', '1:1'],
  ['2', '2×'],
  ['4', '4×'],
]
const HINT = 'hover the map to read a pixel · click to light its draw · drag to pan · pinch, ctrl-scroll or + − to zoom'
const shaderNames = new Set((DATA.shaders ?? []).map((shader) => shader.name))
// a share as HTML, like 64% or <1%
const shareText = (share) => (share > 0 && share < 0.01 ? '&lt;1%' : fmt.pct(share))
const perPixelText = ({ perPixel }) => (Number.isFinite(perPixel) ? `${perPixel.toFixed(2)}×` : '—')
const rgb = (color) => `rgb(${color.join(' ')})`
// an rgb color as a pixel of a little-endian Uint32Array over RGBA bytes
const pack = ([r, g, b], alpha = 255) => ((alpha << 24) | (b << 16) | (g << 8) | r) >>> 0
// a map's value, from 0 to 1, on the theme's colormap: magma on dark pages, gpudebug's ramp on light ones
const shade = (t) => (isDark() ? colormaps.magma(MAGMA_FROM + (1 - MAGMA_FROM) * t) : colormaps.ramp(t))
const gradient = (color) =>
  `linear-gradient(90deg, ${Array.from({ length: 9 }, (_, i) => rgb(color(i / 8))).join(', ')})`
// a draw's name, or its index without one; `linked` to its shader where the report has one
const drawName = (row, index, linked = false) =>
  !row.name
    ? `<span class="faint">draw ${index}</span>`
    : linked && shaderNames.has(row.name)
      ? ref('shader', row.name)
      : esc(row.name)

// a pass's maps in their buttons' order: the cost map, the draws, then the rest
function mapsOf({ maps = [], draws = null }) {
  const sole = draws?.list.find((row) => row.pixels >= SOLE_DRAW)
  const flat = sole ? `one draw call${sole.name ? `, ${sole.name},` : ''} covers the pass` : null
  const drawn = draws ? [{ ...DRAWS_MAP, src: draws.src, flat }] : []
  return [...maps.filter((map) => map.file === 'cost'), ...drawn, ...maps.filter((map) => map.file !== 'cost')]
}

// each draw's color, index 0 for none: its share of the pass's cost against the costliest's, on cubehelix
function drawColors({ draws }) {
  const most = Math.max(0, ...draws.list.map((row) => row.share))
  return [[0, 0, 0], ...draws.list.map((row) => colormaps.cubehelix(most > 0 ? row.share / most : 0))]
}

// a pass's button, at its first heatmap, with how many it has where it has several, as a pass's encoders do
const passButton = ({ pass }, i, count) =>
  `<button type="button" data-pass="${i}"><span class="sw" style="--c:${passColor(pass.pass)}"></span>
    ${esc(pass.pass)}${count > 1 ? ` <span class="faint">×${count}</span>` : ''}
    <span class="dim">${fmt.ms(pass.ms)}</span></button>`

function drawsTable(pass) {
  if (!pass.draws) return ''
  const colors = drawColors(pass)
  const rows = pass.draws.list.map(
    (row, i) => `<tr data-i="${i + 1}">
      <td><span class="sw" style="--c:${rgb(colors[i + 1])}"></span></td>
      <td><button type="button" data-draw="${i + 1}">${drawName(row, i + 1)}</button></td>
      <td>${bar(row.share)}</td>
      <td class="num">${shareText(row.share)}</td>
      <td class="num">${shareText(row.pixels)}</td>
      <td class="num${row.measured ? '' : ' faint'}">${perPixelText(row)}</td>
      <td${row.measured ? '' : ' class="faint"'}>${row.measured ? 'yes' : 'too few samples'}</td>
    </tr>`,
  )
  return `<p class="row"><b>Draw calls</b>
      <span class="dim">hover one to light its pixels, click it to keep them lit</span>
      <button type="button" data-clear hidden>clear</button></p>
    <div class="scroll"><table data-reveal>
      <thead><tr><th></th><th>Draw call</th><th colspan="2" style="width:36%">Cost</th><th class="num">Pixels</th>
        <th class="num">Per pixel</th><th>Measured</th></tr></thead>
      <tbody>${rows.join('')}</tbody>
    </table></div>`
}

section(
  {
    id: 'heatmaps',
    title: 'Heatmaps',
    detail: "where on screen each profiled render pass's fragment shaders spent their time, in gpudebug's replay",
  },
  (el) => {
    const entries = (DATA.heatmaps ?? [])
      .map((pass) => ({ pass, maps: mapsOf(pass), readings: {}, reading: null }))
      .filter((entry) => entry.maps.length > 0)
    if (entries.length === 0) return false

    const state = { pass: 0, file: entries[0].maps[0].file, stretch: new Map(), opacity: 1, hover: null, pin: null }
    let view = { scale: 1, x: 0, y: 0, fit: 1, width: 0, height: 0 }
    let shown = false // once the section scrolls into view, which decodes its maps
    let lit = null // the pass and draws the map was last colored for
    let [token, frameRequest] = [0, 0] // the latest coloring, and the frame a draw waits for
    let at = null // the map pixel the readout reads
    let [shot, shotAspect, image] = [null, 0, null] // the screenshot, its aspect, and the colored map's pixels
    const current = () => entries[state.pass]
    const mapOf = () => current().maps.find((map) => map.file === state.file) ?? current().maps[0]
    const stretched = (map) => map.file !== 'draws' && (state.stretch.get(map.file) ?? map.file !== 'cost')
    const shotFits = (pass) => shotAspect > 0 && Math.abs(pass.width / pass.height / shotAspect - 1) < SHAPE
    const offscreen = document.createElement('canvas')

    // the heatmaps of the pass `entry` is of, with their indices
    const groupOf = (entry) =>
      entries.map((other, i) => [other, i]).filter(([other]) => other.pass.pass === entry.pass.pass)
    const passButtons = entries
      .map((entry, i) => (groupOf(entry)[0][1] === i ? passButton(entry, i, groupOf(entry).length) : ''))
      .join('')
    const card = h(`<div class="card">
      <div class="row" role="group" aria-label="Render pass">${passButtons}</div>
      <div class="row" role="group" aria-label="The pass's encoders" hidden></div>
      <div role="group" aria-labelledby="heatmaps-maps"></div>
      <div class="row"><p></p><span class="row" style="margin-left:auto">
        <button type="button" data-stretch>stretch to top 1%</button>
        <span class="row" role="group" aria-label="Zoom">${ZOOMS.map(
          ([zoom, text]) => `<button type="button" data-zoom="${zoom}">${text}</button>`,
        ).join('')}</span>
        <label class="dim" hidden>map <input type="range" min="0" max="1" step="0.05" value="1"
          style="padding:0;border:0;accent-color:var(--teal);vertical-align:middle" /></label>
      </span></div>
      <p class="dim" hidden></p>
      <div class="frame" tabindex="0" role="group"
        aria-label="Map: hover or tap a pixel to read it, drag or the arrow keys to pan, + and − to zoom, 0 to fit">
        <canvas role="img"></canvas></div>
      <p class="row"></p>
      <p style="min-height:3.1em"></p>
      <div></div>
    </div>`)
    el.append(card)
    const [passRow, encoderRow, mapRow, infoRow, flatEl, frame, legend, readout, drawsEl] = card.children
    const info = infoRow.firstElementChild
    const canvas = $('canvas', frame)
    const stretchButton = $('[data-stretch]', card)
    const slider = $('input', card)
    const zoomButtons = $$('[data-zoom]', card)
    tip(stretchButton, "Stretch the colors to the map's highest 1%, so a few outliers don't wash out the rest")

    // pointer and focus on `target` call `enter`, and leaving them `leave`
    const hovers = (target, enter, leave) => {
      for (const type of ['pointerenter', 'focusin']) target.addEventListener(type, enter)
      for (const type of ['pointerleave', 'focusout']) target.addEventListener(type, leave)
    }
    for (const button of $$('[data-pass]', passRow)) {
      const key = entries[button.dataset.pass].pass.pass
      hovers(
        button,
        () => emit('hover', { kind: 'pass', key }),
        () => emit('hover', { kind: 'pass', key: null }),
      )
    }

    function render() {
      const entry = current()
      if (!entry.maps.some((map) => map.file === state.file)) state.file = entry.maps[0].file
      for (const button of $$('[data-pass]', passRow)) {
        button.setAttribute('aria-pressed', String(entries[button.dataset.pass].pass.pass === entry.pass.pass))
      }
      // by name, which keeps each target's encoders together
      const group = groupOf(entry).toSorted(([a], [b]) =>
        a.pass.name.localeCompare(b.pass.name, 'en', { numeric: true }),
      )
      encoderRow.hidden = group.length < 2
      encoderRow.innerHTML = group
        .map(([other, i]) => {
          const pressed = String(i === state.pass)
          return `<button type="button" data-pass="${i}" aria-pressed="${pressed}">${esc(other.pass.name)}</button>`
        })
        .join('')
      // the pass's maps as tabs, each with its preview and what it shows
      const tab = (map) => `<button type="button" data-file="${esc(map.file)}">
        <canvas aria-hidden="true"></canvas><b>${esc(map.title)}</b><span class="dim">${esc(map.about)}</span></button>`
      mapRow.innerHTML = `<p id="heatmaps-maps" class="dim">${entry.maps.length} heatmaps of this pass, each a different
        measure of the same pixels: pick one to show it</p><div class="maps">${entry.maps.map(tab).join('')}</div>`
      thumbs()
      drawsEl.innerHTML = drawsTable(entry.pass)
      for (const tr of $$('tr[data-i]', drawsEl)) {
        const i = Number(tr.dataset.i)
        const { name } = entry.pass.draws.list[i - 1]
        // a draw lights as its shader does, everywhere; one without a name by its index, here alone
        const enter = () => {
          if (name) return emit('hover', { kind: 'shader', key: name })
          state.hover = i
          lightUp()
        }
        hovers(tr, enter, () => emit('hover', { kind: 'shader', key: null }))
      }
      reveal(drawsEl)
      readout.textContent = HINT
      at = null
      describe()
      layout()
      lit = null
      lightUp()
    }

    // the map's title, legend, controls and label, as the map and theme have them
    function describe() {
      const { pass } = current()
      const map = mapOf()
      const draws = map.file === 'draws'
      for (const button of $$('[data-file]', mapRow)) {
        button.setAttribute('aria-pressed', String(button.dataset.file === map.file))
      }
      info.innerHTML = `<b>${esc(map.title)}</b> <span class="dim">${esc(map.about)}</span>`
      flatEl.hidden = !map.flat
      flatEl.textContent = map.flat ?? ''
      frame.hidden = Boolean(map.flat)
      stretchButton.hidden = draws || Boolean(map.flat)
      stretchButton.setAttribute('aria-pressed', String(stretched(map)))
      slider.parentElement.hidden = Boolean(map.flat) || !shotFits(pass)
      canvas.setAttribute(
        'aria-label',
        `The ${map.title} map of ${pass.name ?? pass.pass}: ${map.about}, from ${map.low} to ${map.high}`,
      )
      // gpudebug leaves clear the pixels a map has nothing for, as `dark` says: they show the frame's background
      const clear = map.dark
        ? `<span class="sw" style="--c:var(--bg);box-shadow:inset 0 0 0 1px var(--line)"></span>
          <span class="dim">${esc(map.dark.replace(/^dark:\s*/, ''))}</span>`
        : ''
      const colors = gradient(draws ? colormaps.cubehelix : shade)
      const ramp = `<span style="width:120px;height:8px;border-radius:2px;background:${colors}"></span>`
      legend.innerHTML = map.flat
        ? ''
        : `<span class="dim">${esc(map.low)}</span>${ramp}<span class="dim">${esc(map.high)}</span>
          ${stretched(map) ? '<span class="faint">stretched to its top 1%</span>' : ''}${clear}`
      if (!map.flat && frame.clientWidth !== view.width) layout()
    }

    // the frame fitted to the pass, as wide as it is and at most FIT_HEIGHT of the window high, the map fitted in it
    function layout() {
      const { pass } = current()
      const width = frame.clientWidth
      if (!width) return
      const fit = Math.min(width / pass.width, (innerHeight * FIT_HEIGHT) / pass.height)
      const height = Math.max(1, Math.round(pass.height * fit))
      frame.style.height = `${height}px`
      const ratio = devicePixelRatio || 1
      Object.assign(canvas, { width: Math.round(width * ratio), height: Math.round(height * ratio) })
      view = { ...view, width, height, fit }
      zoomAt(fit)
    }

    // `scale` screen pixels a map pixel, keeping the map pixel at (`cx`, `cy`) in the frame where it is
    function zoomAt(scale, cx = view.width / 2, cy = view.height / 2) {
      const [mx, my] = [view.x + cx / view.scale, view.y + cy / view.scale]
      view.scale = Math.min(MOST_ZOOM, Math.max(Math.min(view.fit, 1), scale))
      view.x = mx - cx / view.scale
      view.y = my - cy / view.scale
      moved()
    }
    // the view kept on the map, centered along a side it doesn't fill
    function moved() {
      const { pass } = current()
      const keep = (from, size, span) => (span >= size ? (size - span) / 2 : Math.min(Math.max(from, 0), size - span))
      view.x = keep(view.x, pass.width, view.width / view.scale)
      view.y = keep(view.y, pass.height, view.height / view.scale)
      // a touch pans the page until the map is zoomed in
      frame.style.touchAction = view.scale > view.fit * 1.001 ? 'none' : 'pan-y'
      for (const button of zoomButtons) {
        const target = button.dataset.zoom === 'fit' ? view.fit : Number(button.dataset.zoom)
        button.setAttribute('aria-pressed', String(Math.abs(view.scale / target - 1) < 1e-3))
      }
      schedule()
    }

    const schedule = () => (frameRequest ||= requestAnimationFrame(draw))
    function draw() {
      frameRequest = 0
      const context = canvas.getContext('2d')
      const { pass } = current()
      context.setTransform(1, 0, 0, 1, 0, 0)
      context.clearRect(0, 0, canvas.width, canvas.height)
      if (!offscreen.width || mapOf().flat) return
      const s = view.scale * (devicePixelRatio || 1)
      context.setTransform(s, 0, 0, s, -view.x * s, -view.y * s)
      context.imageSmoothingEnabled = s < 1
      context.imageSmoothingQuality = 'high'
      if (state.opacity < 1 && shotFits(pass)) context.drawImage(shot, 0, 0, pass.width, pass.height)
      // the opacity only where its slider shows
      context.globalAlpha = shotFits(pass) ? state.opacity : 1
      context.drawImage(offscreen, 0, 0, pass.width, pass.height)
      context.globalAlpha = 1
    }

    // the map colored into the offscreen canvas, stretched where it is and the draws not lit dimmed
    async function recolor() {
      const entry = current()
      const map = mapOf()
      if (!shown || map.flat) return
      const run = ++token
      const flags = litFlags()
      const draws = map.file === 'draws'
      const [pixels, owners] = await Promise.all([
        mapPixels(map.src, { index: draws }),
        flags ? mapPixels(entry.pass.draws.src, { index: true }) : null,
      ])
      if (run !== token || !pixels.width) return
      const k = stretched(map) && map.high99 > 0 ? 255 / map.high99 : 1
      const colors = draws
        ? drawColors(entry.pass)
        : Array.from({ length: 256 }, (_, v) => shade(Math.min(1, (v * k) / 255)))
      const [on, off] = [colors.map((color) => pack(color)), colors.map((color) => pack(color, DIMMED))]
      if (draws) on[0] = off[0] = 0
      const { width, height, values } = pixels
      if (image?.width !== width || image?.height !== height) image = new ImageData(width, height)
      const out = new Uint32Array(image.data.buffer).fill(0)
      const owner = owners?.width === width && owners.height === height ? owners.values : null
      for (let i = 0; i < values.length; i++) {
        const v = values[i]
        if (v >= 0) out[i] = owner && !flags[owner[i]] ? off[v] : on[v]
      }
      Object.assign(offscreen, { width, height })
      offscreen.getContext('2d').putImageData(image, 0, 0)
      schedule()
    }

    // each map's preview in its tab, colored as the map is, once the section is in view
    let thumbRun = 0
    async function thumbs() {
      if (!shown) return
      const run = ++thumbRun
      const entry = current()
      const height = Math.round(THUMB_HEIGHT * (devicePixelRatio || 1))
      const width = Math.max(1, Math.round((height * entry.pass.width) / entry.pass.height))
      for (const [i, button] of $$('[data-file]', mapRow).entries()) {
        const map = entry.maps[i]
        if (map.flat) continue
        const image = new Image()
        image.src = map.src
        try {
          await image.decode()
        } catch {
          continue
        }
        if (run !== thumbRun) return
        const canvas = $('canvas', button)
        Object.assign(canvas, { width, height })
        const context = canvas.getContext('2d', { willReadFrequently: true })
        // the draws' indices kept whole, the values averaged
        const draws = map.file === 'draws'
        context.imageSmoothingEnabled = !draws
        context.drawImage(image, 0, 0, width, height)
        const pixels = context.getImageData(0, 0, width, height)
        const { data } = pixels
        const colors = draws ? drawColors(entry.pass) : null
        const k = stretched(map) && map.high99 > 0 ? 255 / map.high99 : 1
        for (let p = 0; p < data.length; p += 4) {
          if (!data[p + 3]) continue
          const color = draws
            ? (colors[data[p] + 256 * data[p + 1]] ?? colors[0])
            : shade(Math.min(1, (data[p] * k) / 255))
          data.set(color, p)
        }
        context.putImageData(pixels, 0, 0)
      }
    }

    // the draws lit, by index from 1: the hovered key's, else the pinned one's, a name or a nameless draw's index
    function litFlags() {
      const list = current().pass.draws?.list ?? []
      for (const key of [state.hover, state.pin]) {
        const flags = list.map((row, i) => key != null && (row.name ?? i + 1) === key)
        if (flags.some(Boolean)) return [false, ...flags]
      }
      return null
    }
    function lightUp() {
      const flags = litFlags()
      const list = current().pass.draws?.list ?? []
      for (const tr of $$('tr[data-i]', drawsEl)) {
        const i = Number(tr.dataset.i)
        tr.classList.toggle('on', Boolean(flags?.[i]))
        $('button', tr).setAttribute('aria-pressed', String((list[i - 1].name ?? i) === state.pin))
      }
      const clear = $('[data-clear]', drawsEl)
      if (clear) clear.hidden = state.pin == null
      const next = `${state.pass} ${flags ?? ''}`
      if (next === lit) return
      lit = next
      recolor()
    }

    // a shader hovered elsewhere lights its draws, where this pass has any
    function lightShader(name) {
      const drawsHere = current().pass.draws?.list.some((row) => row.name === name) ?? false
      state.hover = name != null && drawsHere ? name : null
      lightUp()
    }

    function showPass(i) {
      if (i < 0 || i === state.pass) return
      state.pass = i
      for (const slot of ['hover', 'pin']) if (typeof state[slot] === 'number') state[slot] = null
      offscreen.width = 0
      render()
    }

    // the pass's maps decoded one after another on its first hover, the readout updated as each arrives
    function read(entry) {
      entry.reading ??= (async () => {
        for (const map of entry.maps) {
          entry.readings[map.file] = await mapPixels(map.src, { index: map.file === 'draws' })
          if (entry === current() && at) probe(...at)
        }
      })()
    }

    // every map's value at the map pixel (`x`, `y`), as a share of its highest, and the draw that shaded it
    function probe(x, y) {
      const entry = current()
      const { pass } = entry
      at = [x, y]
      if (!(x >= 0 && y >= 0 && x < pass.width && y < pass.height)) {
        readout.textContent = HINT
        return
      }
      read(entry)
      const valueOf = (file) => {
        const pixels = entry.readings[file]
        return pixels && x < pixels.width && y < pixels.height ? pixels.values[y * pixels.width + x] : null
      }
      const parts = [`<span class="num">${x}, ${y}</span>`]
      if (pass.draws) {
        const index = valueOf('draws')
        const row = pass.draws.list[index - 1]
        const costs = row && `${shareText(row.share)} of the cost, ${perPixelText(row)} per pixel`
        parts.push(
          index == null
            ? '<span class="faint">…</span>'
            : row
              ? `${drawName(row, index, true)} <span class="dim">${costs}</span>`
              : '<span class="dim">no draw</span>',
        )
      }
      for (const map of entry.maps) {
        if (map.file === 'draws') continue
        const value = valueOf(map.file)
        const text = `${esc(map.title)} ${value == null ? '…' : value < 0 ? 'none' : fmt.pct(value / 255)}`
        parts.push(map.file === state.file ? `<b>${text}</b>` : `<span class="dim">${text}</span>`)
      }
      readout.innerHTML = parts.join(' · ')
    }

    // a click on the map pins the draw under it, or unpins it
    async function pickAt(x, y) {
      const { pass } = current()
      if (!pass.draws || !(x >= 0 && y >= 0 && x < pass.width && y < pass.height)) return
      const pixels = await mapPixels(pass.draws.src, { index: true })
      const index = pixels.values[y * pixels.width + x] ?? 0
      const key = index ? (pass.draws.list[index - 1]?.name ?? index) : null
      state.pin = state.pin === key ? null : key
      lightUp()
    }

    // a click on a draw pins it, or unpins it
    function pinDraw(i) {
      const row = current().pass.draws.list[i - 1]
      const key = row.name ?? i
      state.pin = state.pin === key ? null : key
      lightUp()
    }

    card.addEventListener('click', (event) => {
      const button = event.target.closest('button')
      if (!button) return
      const { pass, file, zoom, draw } = button.dataset
      if (pass) select('heatmap', entries[pass].pass.name ?? entries[pass].pass.pass)
      else if (file) {
        state.file = file
        describe()
        recolor()
        if (at) probe(...at)
      } else if (zoom) zoomAt(zoom === 'fit' ? view.fit : Number(zoom))
      else if (draw) pinDraw(Number(draw))
      else if (button === stretchButton) {
        state.stretch.set(state.file, !stretched(mapOf()))
        describe()
        recolor()
        thumbs()
      } else if ('clear' in button.dataset) {
        state.pin = null
        lightUp()
      }
    })
    slider.addEventListener('input', () => {
      state.opacity = Number(slider.value)
      schedule()
    })

    // drag pans, two pointers pinch, a click without a drag picks a draw, and hovering reads a pixel
    const pixelAt = (clientX, clientY) => {
      const rect = frame.getBoundingClientRect()
      return [
        Math.floor(view.x + (clientX - rect.left) / view.scale),
        Math.floor(view.y + (clientY - rect.top) / view.scale),
      ]
    }
    const pointers = new Map()
    let travel = 0
    frame.addEventListener('pointerdown', (event) => {
      if (event.button > 0) return
      frame.setPointerCapture?.(event.pointerId)
      pointers.set(event.pointerId, [event.clientX, event.clientY])
      travel = pointers.size > 1 ? Infinity : 0
      probe(...pixelAt(event.clientX, event.clientY))
    })
    frame.addEventListener('pointermove', (event) => {
      const last = pointers.get(event.pointerId)
      if (!last) return probe(...pixelAt(event.clientX, event.clientY))
      const next = [event.clientX, event.clientY]
      if (pointers.size === 2) {
        const [a, b] = pointers.values()
        pointers.set(event.pointerId, next)
        const [c, d] = pointers.values()
        const [before, after] = [Math.hypot(a[0] - b[0], a[1] - b[1]), Math.hypot(c[0] - d[0], c[1] - d[1])]
        const rect = frame.getBoundingClientRect()
        if (before > 0) {
          zoomAt((view.scale * after) / before, (c[0] + d[0]) / 2 - rect.left, (c[1] + d[1]) / 2 - rect.top)
        }
        return
      }
      pointers.set(event.pointerId, next)
      travel += Math.abs(next[0] - last[0]) + Math.abs(next[1] - last[1])
      view.x -= (next[0] - last[0]) / view.scale
      view.y -= (next[1] - last[1]) / view.scale
      moved()
    })
    const lift = (event) => {
      if (!pointers.delete(event.pointerId)) return
      if (event.type === 'pointerup' && pointers.size === 0 && travel < 4) {
        pickAt(...pixelAt(event.clientX, event.clientY))
      }
    }
    frame.addEventListener('pointerup', lift)
    frame.addEventListener('pointercancel', lift)
    // a pinch, or the wheel with ctrl or ⌘, zooms around the pointer; the wheel alone pans a zoomed map, else scrolls
    frame.addEventListener(
      'wheel',
      (event) => {
        const zoom = event.ctrlKey || event.metaKey
        if (!zoom && view.scale <= view.fit * 1.001) return
        event.preventDefault()
        const unit = [1, 16, view.height][event.deltaMode] ?? 1
        if (!zoom) {
          view.x += (event.deltaX * unit) / view.scale
          view.y += (event.deltaY * unit) / view.scale
          return moved()
        }
        const rect = frame.getBoundingClientRect()
        const step = Math.max(-50, Math.min(50, event.deltaY * unit))
        zoomAt(view.scale * Math.exp(-step * 0.01), event.clientX - rect.left, event.clientY - rect.top)
      },
      { passive: false },
    )
    frame.addEventListener('keydown', (event) => {
      const pan = (dx, dy) => () => {
        view.x += (dx * view.width) / view.scale / 8
        view.y += (dy * view.height) / view.scale / 8
        moved()
      }
      const action = {
        '+': () => zoomAt(view.scale * 1.5),
        '=': () => zoomAt(view.scale * 1.5),
        '-': () => zoomAt(view.scale / 1.5),
        0: () => zoomAt(view.fit),
        ArrowLeft: pan(-1, 0),
        ArrowRight: pan(1, 0),
        ArrowUp: pan(0, -1),
        ArrowDown: pan(0, 1),
        Escape: () => {
          state.pin = null
          lightUp()
        },
      }[event.key]
      if (!action || event.ctrlKey || event.metaKey) return
      event.preventDefault()
      action()
      // the readout follows the view's center for the keyboard
      probe(...[view.x + view.width / view.scale / 2, view.y + view.height / view.scale / 2].map(Math.floor))
    })
    // in the next frame, as layout() resizes the frame, which within the observer's turn is a loop error
    new ResizeObserver(() => requestAnimationFrame(() => frame.clientWidth !== view.width && layout())).observe(frame)

    on('theme', () => {
      describe()
      recolor()
      thumbs()
    })
    on('hover', ({ kind, key }) => kind === 'shader' && lightShader(key))
    // a heatmap by its name, or by its pass's label
    on('select', ({ kind, key }) => {
      if (kind === 'heatmap') showPass(entries.findIndex((entry) => entry.pass.name === key || entry.pass.pass === key))
    })

    render()
    // the maps and the screenshot decode once the section scrolls into view
    onReveal(card, () => {
      shown = true
      thumbs()
      if (DATA.screenshot) {
        shot = new Image()
        shot.src = DATA.screenshot
        shot.decode().then(
          () => {
            shotAspect = shot.naturalWidth / shot.naturalHeight || 0
            describe()
          },
          () => {},
        )
      }
      layout()
      recolor()
    })
  },
)
