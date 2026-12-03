/**
 * Shared by every section of the HTML report: the run's data, helpers to render it, the sections' registry, the
 * theme, a tooltip, events between sections, links to a pass, shader or heatmap, and the heatmaps' pixels and colors.
 *
 *   section({ id: 'passes', title: 'Passes', detail: 'each pass's GPU time a frame' }, (el) => {
 *     el.append(h(`<div data-reveal>${bar(0.4, passColor(label))}</div>`))
 *   })
 *
 * Each section's script runs in a block of its own after this one (format/html.js), so its declarations stay its
 * own, and boot() renders the sections in order. A render that returns false leaves its section out, as one without
 * data, and one that throws shows its error in its place. Sections talk through events, on() and emit():
 *
 *   'hover'  { kind, key }  a pass, shader or draw under the pointer, key null once it leaves: light it everywhere
 *   'select' { kind, key }  a pass, shader or heatmap picked, by a link or select(): its kind's section shows it
 *   'theme'  { dark }       the theme changed: redraw canvases, whose colors cssVar() reads
 *
 * A section's picks are its own: a click in one never changes what another shows, so only the section that owns a
 * kind, by OWNERS, listens for its 'select', and the others pin what's clicked in them themselves. Links go to the
 * owner.
 */
const DATA = JSON.parse(document.getElementById('data').textContent)
const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches
const $ = (selector, root = document) => root.querySelector(selector)
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)]

// `html` as an element, or as a fragment when it has more than one
function h(html) {
  const template = document.createElement('template')
  template.innerHTML = html.trim()
  const { content } = template
  return content.childNodes.length === 1 && content.firstElementChild ? content.firstElementChild : content
}
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

// numbers as the console report prints them, a dash for a missing one
const fmt = {
  ms: (value, digits = 2) => (Number.isFinite(value) ? `${value.toFixed(digits)} ms` : '—'),
  pct: (share, digits = 0) => (Number.isFinite(share) ? `${(share * 100).toFixed(digits)}%` : '—'),
  // like 12.4 MB
  bytes(bytes) {
    if (!Number.isFinite(bytes)) return '—'
    const [size, unit] = [
      [2 ** 30, 'GB'],
      [2 ** 20, 'MB'],
      [2 ** 10, 'KB'],
    ].find(([size]) => bytes >= size) ?? [1, 'B']
    const value = bytes / size
    return `${unit === 'B' ? value : value.toFixed(value >= 100 ? 0 : 1)} ${unit}`
  },
  // like 8.5 G or 451 M
  count(count) {
    if (!Number.isFinite(count)) return '—'
    const [size, unit] = [
      [1e9, 'G'],
      [1e6, 'M'],
      [1e3, 'k'],
    ].find(([size]) => count >= size) ?? [1, '']
    const value = count / size
    return unit ? `${value.toFixed(value >= 10 ? 0 : 1)} ${unit}` : value.toFixed(0)
  },
}

// the passes' colors, as the console's fills: the six longest each their own, the rest one between them
const FILLS = ['--teal', '--magenta', '--amber', '--indigo', '--green', '--slate', '--terracotta']
const passIndex = (label) => DATA.passes.findIndex((pass) => pass.label === label)
const passColor = (label) => `var(${FILLS[Math.min(FILLS.length - 1, passIndex(label) < 0 ? 99 : passIndex(label))]})`
// a CSS variable's value, for canvases: cssVar('--teal')
const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim()

// a bar of `share`, from 0 to 1, in `color`, with a mark at `mark`, as a share of its length, where given
const bar = (share, color = 'var(--magenta)', mark = null) => {
  const at = mark == null ? '' : `;--m:${Math.min(1, mark)}`
  return `<span class="bar" style="--w:${Math.max(0, share) || 0};--c:${color}${at}"><i></i></span>`
}
// the units' kinds' colors, by limiters.js' KINDS: math, branching and memory
const KIND_COLORS = { ALU: 'var(--magenta)', 'control flow': 'var(--indigo)', memory: 'var(--teal)' }
// what holds work back, by verdictOf's `bound`: `{ word, text }`
const verdictOf = (row) => {
  const [word, text] = DATA.terms.verdicts[row?.bound] ?? []
  return row?.bound ? { word: row.verdict || word, text } : null
}

// events between sections
const bus = new EventTarget()
const emit = (type, detail) => bus.dispatchEvent(new CustomEvent(type, { detail }))
const on = (type, fn) => bus.addEventListener(type, (event) => fn(event.detail))

/**
 * Links: `#shader=<name>`, `#pass=<label>` and `#heatmap=<pass>` select it in its kind's section, and scroll that
 * section into view. ref() writes one; select() picks without a link, as a list's keys do.
 */
const OWNERS = { pass: 'passes', shader: 'shaders', heatmap: 'heatmaps' }
const href = (kind, key) => `#${kind}=${encodeURIComponent(key)}`
const ref = (kind, key, text = key) => `<a class="ref" href="${href(kind, key)}">${esc(text)}</a>`
function select(kind, key, { scroll = false } = {}) {
  history.replaceState(null, '', href(kind, key))
  emit('select', { kind, key })
  if (scroll) document.getElementById(OWNERS[kind])?.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth' })
}
// a link's `#kind=key` as `[kind, key]`, or null for another hash or a malformed one
function linked(hash) {
  const [, kind, key] = /^#(\w+)=(.*)$/.exec(hash ?? '') ?? []
  try {
    return OWNERS[kind] ? [kind, decodeURIComponent(key)] : null
  } catch {
    return null
  }
}
function route() {
  const link = linked(location.hash)
  if (link) select(...link, { scroll: true })
}

// one tooltip for the page: tip() gives an element one, its content a string or a function of the event, null for none
const tipEl = () => document.getElementById('tip')
function showTip(html, x, y) {
  const el = tipEl()
  if (!html) return hideTip()
  el.innerHTML = html
  el.hidden = false
  // measured from the left edge, as its last position near the right one would squeeze it
  el.style.left = '0px'
  const { width, height } = el.getBoundingClientRect()
  el.style.left = `${Math.max(8, Math.min(x + 14, innerWidth - width - 8))}px`
  el.style.top = `${y + 18 + height > innerHeight ? Math.max(8, y - height - 12) : y + 18}px`
}
const hideTip = () => (tipEl().hidden = true)
function tip(el, content) {
  const html = (event) => (typeof content === 'function' ? content(event) : content)
  el.addEventListener('pointermove', (event) => showTip(html(event), event.clientX, event.clientY))
  el.addEventListener('pointerleave', hideTip)
  el.addEventListener('focus', (event) => {
    const rect = el.getBoundingClientRect()
    showTip(html(event), rect.left, rect.bottom - 10)
  })
  el.addEventListener('blur', hideTip)
}

// `fn` once `threshold` of `el` scrolls into view, or that much of the window where `el` is taller; reveal() gives
// every [data-reveal] under `root` the class `in` then
function onReveal(el, fn, threshold = 0.15) {
  if (reduced || !('IntersectionObserver' in window)) return fn()
  const seen = (entry) =>
    entry.isIntersecting &&
    (entry.intersectionRatio >= threshold || entry.intersectionRect.height >= threshold * innerHeight)
  const observer = new IntersectionObserver(
    (entries) => {
      if (!entries.some(seen)) return
      observer.disconnect()
      fn()
    },
    // steps up to `threshold`, as an element taller than the window may never reach it
    { threshold: [...Array.from({ length: 15 }, (_, i) => (threshold * i) / 15), threshold] },
  )
  observer.observe(el)
}
const reveal = (root = document) =>
  $$('[data-reveal]:not(.in)', root).forEach((el) => onReveal(el, () => el.classList.add('in')))

// the theme: auto follows the system's
const THEMES = ['auto', 'light', 'dark']
const storage = {
  get: (key) => {
    try {
      return localStorage.getItem(key)
    } catch {
      return null
    }
  },
  set: (key, value) => {
    try {
      localStorage.setItem(key, value)
    } catch {}
  },
}
const darkScheme = matchMedia('(prefers-color-scheme: dark)')
const isDark = () => document.documentElement.dataset.theme === 'dark'
function applyTheme() {
  const choice = storage.get('webgpu-trace-theme') ?? 'auto'
  const dark = choice === 'dark' || (choice === 'auto' && darkScheme.matches)
  document.documentElement.dataset.theme = dark ? 'dark' : 'light'
  const button = $('#theme')
  if (button) button.textContent = `◐ ${choice}`
  emit('theme', { dark })
}
darkScheme.addEventListener('change', applyTheme)

/**
 * A heatmap image's pixels, from its data URL, as `{ width, height, values }`: each pixel's value, red, from 0 to 255,
 * -1 where nothing was shaded; with `index`, a draws map's draw, red plus 256 × green, 0 for none. Decoded once.
 */
const decoded = new Map()
function mapPixels(src, { index = false } = {}) {
  const key = `${index}${src}`
  if (!decoded.has(key)) {
    decoded.set(
      key,
      (async () => {
        const image = new Image()
        image.src = src
        await image.decode()
        const { naturalWidth: width, naturalHeight: height } = image
        const canvas = Object.assign(document.createElement('canvas'), { width, height })
        const context = canvas.getContext('2d', { willReadFrequently: true })
        context.drawImage(image, 0, 0)
        const { data } = context.getImageData(0, 0, width, height)
        const values = index ? new Uint16Array(width * height) : new Int16Array(width * height)
        for (let i = 0, p = 0; i < values.length; i++, p += 4) {
          values[i] = index ? (data[p + 3] ? data[p] + 256 * data[p + 1] : 0) : data[p + 3] ? data[p] : -1
        }
        return { width, height, values }
      })(),
    )
  }
  return decoded.get(key)
}

/**
 * Colormaps, `t` from 0 to 1 to `[r, g, b]`: `ramp`, gpudebug's light gray to red, `magma`, dark to light for dark
 * pages, and `cubehelix`, purple to yellow the long way round, the console's for the draws' cost.
 */
const MAGMA = [
  '000004',
  '140e36',
  '3b0f70',
  '641a80',
  '8c2981',
  'b73779',
  'de4968',
  'f7705c',
  'fe9f6d',
  'fecf92',
  'fcfdbf',
]
const hexRgb = (hex) => [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16))
const clamp01 = (t) => Math.min(1, Math.max(0, t || 0))
const colormaps = {
  ramp: (t) => [204, Math.round(204 * (1 - clamp01(t))), Math.round(204 * (1 - clamp01(t)))],
  magma(t) {
    const x = clamp01(t) * (MAGMA.length - 1)
    const i = Math.min(MAGMA.length - 2, Math.floor(x))
    const [a, b] = [hexRgb(MAGMA[i]), hexRgb(MAGMA[i + 1])]
    return a.map((value, c) => Math.round(value + (b[c] - value) * (x - i)))
  },
  cubehelix(t) {
    // heatmaps.js shadeOf: CSS purple and yellow in d3's cubehelix, each part straight from one to the other
    const [h0, s0, l0, h1, s1, l1] = [289.959, 1.42755, 0.205803, 56.9422, 4.61439, 0.89]
    const k = clamp01(t)
    const angle = ((h0 + (h1 - h0) * k + 120) * Math.PI) / 180
    const l = l0 + (l1 - l0) * k
    const a = (s0 + (s1 - s0) * k) * l * (1 - l)
    const [cos, sin] = [Math.cos(angle), Math.sin(angle)]
    const rgb = [
      l + a * (-0.14861 * cos + 1.78277 * sin),
      l + a * (-0.29227 * cos - 0.90649 * sin),
      l + a * 1.97294 * cos,
    ]
    return rgb.map((value) => Math.max(0, Math.min(255, Math.round(value * 255))))
  },
}
// a colormap as 256 rgb entries, for a map's values
const lut = (name) => {
  const table = new Uint8ClampedArray(256 * 3)
  for (let v = 0; v < 256; v++) table.set(colormaps[name](v / 255), v * 3)
  return table
}

// the sections, in order: section() adds one, boot() renders them
const SECTIONS = []
const section = (meta, render) => SECTIONS.push({ ...meta, render })
function boot() {
  const main = $('#report')
  // the tool's name, apart from the links to the sections, which scroll on their own where they don't fit
  const nav = $('#nav')
  nav.append(
    h(`<a href="#" class="brand" aria-label="webgpu-trace, to the top">
    <span class="mark" aria-hidden="true">&gt;_</span><b class="ink">webgpu-trace</b></a>`),
  )
  const sections = h('<div class="links"></div>')
  nav.append(sections)
  for (const { id, title = '', detail = '', render } of SECTIONS) {
    const el = h(
      `<section id="${id}">${title ? `<h2>${esc(title)}</h2>` : ''}${detail ? `<p>${esc(detail)}</p>` : ''}</section>`,
    )
    main.append(el)
    try {
      if (render(el) === false) {
        el.remove()
        continue
      }
    } catch (error) {
      console.error(`The ${id} section failed`, error)
      el.append(h(`<p class="over">This section failed to render: ${esc(error.message)}</p>`))
    }
    if (title) sections.append(h(`<a href="#${id}">${esc(title)}</a>`))
  }
  const button = h('<button id="theme" type="button" title="Theme: auto, light or dark"></button>')
  button.addEventListener('click', () => {
    const choice = storage.get('webgpu-trace-theme') ?? 'auto'
    storage.set('webgpu-trace-theme', THEMES[(THEMES.indexOf(choice) + 1) % THEMES.length])
    applyTheme()
  })
  nav.append(button)
  applyTheme()
  reveal()
  // the nav lights the section in view
  const links = new Map($$('a', sections).map((link) => [link.getAttribute('href').slice(1), link]))
  if ('IntersectionObserver' in window) {
    const spy = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue
          for (const link of links.values()) link.classList.toggle('on', link === links.get(entry.target.id))
        }
      },
      { rootMargin: '-45% 0px -50% 0px' },
    )
    for (const id of links.keys()) if (document.getElementById(id)) spy.observe(document.getElementById(id))
  }
  addEventListener('hashchange', route)
  // links select directly, so one to what the hash already names still does
  document.addEventListener('click', (event) => {
    const link = linked(event.target.closest?.('a.ref')?.getAttribute('href'))
    if (!link || event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.shiftKey) return
    event.preventDefault()
    select(...link, { scroll: true })
  })
  route()
}

// the API on the window too, for a runner that gives each script a scope of its own
Object.assign(window, {
  DATA,
  reduced,
  $,
  $$,
  h,
  esc,
  fmt,
  FILLS,
  passIndex,
  passColor,
  cssVar,
  bar,
  KIND_COLORS,
  verdictOf,
  emit,
  on,
  OWNERS,
  href,
  ref,
  select,
  showTip,
  hideTip,
  tip,
  onReveal,
  reveal,
  storage,
  isDark,
  mapPixels,
  colormaps,
  lut,
  section,
  boot,
})
