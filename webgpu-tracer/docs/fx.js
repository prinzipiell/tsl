/**
 * The page's shared motion: reveal on scroll, scrambled and typed text, rolling and counting numbers, and numerals
 * composed of small digits. Every helper returns a promise that settles once its element shows its final text, at
 * once when the reader prefers reduced motion.
 *
 *   onReveal(section, async () => { await scramble(title, 'GPU time'); await countTo(value, 27.31, { decimals: 2 }) })
 */

export const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, reduced ? 0 : ms))

export const GLYPHS = '0123456789abcdef#%&*+=-:./<>[]{}|'
const DIGITS = '0123456789'
const pick = (chars) => chars[Math.floor(Math.random() * chars.length)]

/** `html` parsed into its first element. */
export function h(html) {
  const template = document.createElement('template')
  template.innerHTML = html.trim()
  return template.content.firstElementChild
}

/** Text safe to put in HTML. */
export const esc = (text) =>
  String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

/** A time as the report prints it: `11.13 ms`. */
export const fmtMs = (ms, decimals = 2) => `${ms.toFixed(decimals)} ms`

/** A size as the report prints it: three significant digits, `17.1 KB`, `289 MB`, `1.1 GB`. */
export function fmtBytes(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  while (bytes >= 1000 && i < units.length - 1) ((bytes /= 1000), i++)
  const text = bytes >= 100 || i === 0 ? bytes.toFixed(0) : bytes.toFixed(1)
  return `${text} ${units[i]}`
}

/** A share as a whole percentage: `0.634` → `63%`. */
export const fmtPct = (share) => `${Math.round(share * 100)}%`

const observed = new WeakSet()

/**
 * Runs `fn(el)` once, when `el` first scrolls into view, and adds `is-in` to it then. CSS keys its entrance off
 * `.is-in`; `fn` runs the motion that needs script.
 */
export function onReveal(el, fn = () => {}, { threshold = 0.2, rootMargin = '0px 0px -10% 0px' } = {}) {
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue
        observer.disconnect()
        el.classList.add('is-in')
        Promise.resolve(fn(el)).catch((error) => console.error(error))
      }
    },
    { threshold, rootMargin },
  )
  observer.observe(el)
}

/** Adds `is-in` to every `[data-reveal]` under `root` as it scrolls into view, each once. Safe to call again. */
export function autoReveal(root = document) {
  for (const el of root.querySelectorAll('[data-reveal]')) {
    if (observed.has(el)) continue
    observed.add(el)
    onReveal(el)
  }
}

/**
 * `text` decoded into `el`: each character cycles through glyphs, then locks, left to right. Spaces stay spaces.
 */
export function scramble(el, text, { duration = 700, delay = 0, glyphs = GLYPHS } = {}) {
  if (reduced) return Promise.resolve((el.textContent = text))
  return new Promise((resolve) => {
    const start = performance.now() + delay
    const frame = (now) => {
      const t = Math.max(0, (now - start) / duration)
      if (t >= 1) {
        el.textContent = text
        return resolve()
      }
      const locked = Math.floor(t * text.length)
      let out = ''
      for (let i = 0; i < text.length; i++) out += i < locked || text[i] === ' ' ? text[i] : pick(glyphs)
      el.textContent = now < start ? '' : out
      requestAnimationFrame(frame)
    }
    requestAnimationFrame(frame)
  })
}

/** `text` typed into `el` at `cps` characters a second. */
export function typeText(el, text, { cps = 40, delay = 0 } = {}) {
  if (reduced) return Promise.resolve((el.textContent = text))
  return new Promise((resolve) => {
    const start = performance.now() + delay
    const frame = (now) => {
      const count = Math.max(0, Math.floor(((now - start) / 1000) * cps))
      el.textContent = text.slice(0, count)
      if (count >= text.length) return resolve()
      requestAnimationFrame(frame)
    }
    requestAnimationFrame(frame)
  })
}

const easeOut = (t) => 1 - Math.pow(1 - t, 3)

/**
 * `el` counting from `from` to `to`, eased, its text from `format(value)`: by default the value with `decimals`
 * decimals and `suffix` after it.
 */
export function countTo(el, to, { from = 0, duration = 1100, delay = 0, decimals = 0, suffix = '', format } = {}) {
  const show = format ?? ((value) => `${value.toFixed(decimals)}${suffix}`)
  if (reduced) return Promise.resolve((el.textContent = show(to)))
  return new Promise((resolve) => {
    const start = performance.now() + delay
    const frame = (now) => {
      const t = Math.min(1, Math.max(0, (now - start) / duration))
      el.textContent = show(from + (to - from) * easeOut(t))
      if (t >= 1) return resolve()
      requestAnimationFrame(frame)
    }
    requestAnimationFrame(frame)
  })
}

/**
 * `text` on rolling reels: each digit spins down a column of 0–9 to its value, staggered right to left like an
 * odometer; other characters stand still. Screen readers get the text from a visually hidden copy. Style with `.odo`,
 * `.odo-reel`, `.odo-strip`.
 */
export function odometer(el, text, { duration = 1400, stagger = 90, delay = 0 } = {}) {
  el.classList.add('odo')
  el.textContent = ''
  el.append(Object.assign(document.createElement('span'), { className: 'sr-only', textContent: text }))
  const reels = []
  for (const char of text) {
    if (!DIGITS.includes(char)) {
      const still = Object.assign(document.createElement('span'), { className: 'odo-char', textContent: char })
      still.setAttribute('aria-hidden', 'true')
      el.append(still)
      continue
    }
    const reel = h('<span class="odo-reel" aria-hidden="true"><span class="odo-strip"></span></span>')
    const strip = reel.firstChild
    // two full turns, then the digit
    const laps = 2
    for (let i = 0; i <= laps * 10 + Number(char); i++) strip.append(h(`<span>${i % 10}</span>`))
    el.append(reel)
    reels.push({ strip, stop: laps * 10 + Number(char) })
  }
  const total = reels.length
  reels.forEach(({ strip, stop }, i) => {
    strip.style.transition = reduced
      ? 'none'
      : `transform ${duration + (total - i) * stagger}ms cubic-bezier(.16,.84,.24,1) ${delay}ms`
    strip.style.transform = 'translateY(0)'
    requestAnimationFrame(() =>
      requestAnimationFrame(() => (strip.style.transform = `translateY(calc(${-stop} * var(--odo-h, 1em)))`)),
    )
  })
  return sleep(delay + duration + total * stagger)
}

// a 5×7 dot-matrix font: each glyph's rows, `#` lit
const MATRIX = {
  0: ['.###.', '#...#', '#..##', '#.#.#', '##..#', '#...#', '.###.'],
  1: ['..#..', '.##..', '..#..', '..#..', '..#..', '..#..', '.###.'],
  2: ['.###.', '#...#', '....#', '...#.', '..#..', '.#...', '#####'],
  3: ['####.', '....#', '....#', '.###.', '....#', '....#', '####.'],
  4: ['...#.', '..##.', '.#.#.', '#..#.', '#####', '...#.', '...#.'],
  5: ['#####', '#....', '####.', '....#', '....#', '#...#', '.###.'],
  6: ['..##.', '.#...', '#....', '####.', '#...#', '#...#', '.###.'],
  7: ['#####', '....#', '...#.', '..#..', '.#...', '.#...', '.#...'],
  8: ['.###.', '#...#', '#...#', '.###.', '#...#', '#...#', '.###.'],
  9: ['.###.', '#...#', '#...#', '.####', '....#', '...#.', '.##..'],
  '.': ['.', '.', '.', '.', '.', '.', '#'],
  ',': ['..', '..', '..', '..', '..', '.#', '#.'],
  ':': ['.', '.', '#', '.', '#', '.', '.'],
  '%': ['##..#', '##..#', '...#.', '..#..', '.#...', '#..##', '#..##'],
  '×': ['.....', '#...#', '.#.#.', '..#..', '.#.#.', '#...#', '.....'],
  '±': ['..#..', '..#..', '#####', '..#..', '..#..', '.....', '#####'],
  '+': ['.....', '..#..', '..#..', '#####', '..#..', '..#..', '.....'],
  '-': ['.....', '.....', '.....', '#####', '.....', '.....', '.....'],
  ' ': ['..', '..', '..', '..', '..', '..', '..'],
  m: ['.....', '.....', '##.#.', '#.#.#', '#.#.#', '#.#.#', '#.#.#'],
  s: ['.....', '.....', '.####', '#....', '.###.', '....#', '####.'],
  f: ['..##.', '.#...', '####.', '.#...', '.#...', '.#...', '.#...'],
  p: ['.....', '.....', '####.', '#...#', '####.', '#....', '#....'],
  M: ['#...#', '##.##', '#.#.#', '#.#.#', '#...#', '#...#', '#...#'],
  G: ['.###.', '#...#', '#....', '#.###', '#...#', '#...#', '.###.'],
  K: ['#...#', '#..#.', '#.#..', '##...', '#.#..', '#..#.', '#...#'],
  B: ['####.', '#...#', '#...#', '####.', '#...#', '#...#', '####.'],
}

/**
 * Digit composition: `text` drawn large on a dot matrix whose lit cells are small digits. They fly in from scattered
 * places, scrambling, and settle as the digit they help draw (letters' cells settle as random digits). Unknown
 * characters draw as gaps. `label` is what screen readers read, `text` by default. Style with `.matrix`,
 * `.matrix-cell`, `.matrix-cell.on`; size it with `--cell`.
 */
export function composeDigits(el, text, { duration = 1300, spread = 1, delay = 0, label = text } = {}) {
  el.classList.add('matrix')
  el.setAttribute('role', 'img')
  el.setAttribute('aria-label', label)
  el.textContent = ''
  const columns = []
  for (const char of text) {
    const glyph = MATRIX[char] ?? MATRIX[' ']
    if (columns.length) columns.push({ gap: true })
    for (let x = 0; x < glyph[0].length; x++) columns.push({ char, rows: glyph.map((row) => row[x]) })
  }
  el.style.setProperty('--cols', columns.length)
  const cells = []
  for (let y = 0; y < 7; y++) {
    for (const column of columns) {
      const cell = document.createElement('span')
      cell.className = 'matrix-cell'
      cell.setAttribute('aria-hidden', 'true')
      if (!column.gap && column.rows[y] === '#') {
        cell.classList.add('on')
        const settle = DIGITS.includes(column.char) ? column.char : pick(DIGITS)
        cells.push({ cell, settle })
      }
      el.append(cell)
    }
  }
  if (reduced) {
    for (const { cell, settle } of cells) cell.textContent = settle
    return Promise.resolve()
  }
  for (const { cell } of cells) {
    const angle = Math.random() * Math.PI * 2
    const distance = (4 + Math.random() * 10) * spread
    cell.style.setProperty('--dx', `${Math.cos(angle) * distance}em`)
    cell.style.setProperty('--dy', `${Math.sin(angle) * distance}em`)
    cell.style.setProperty('--delay', `${delay + Math.random() * duration * 0.45}ms`)
    cell.style.setProperty('--dur', `${duration * 0.55}ms`)
    cell.textContent = pick(DIGITS)
  }
  // start scattered, then let the transition bring every cell home
  el.classList.remove('is-composed')
  requestAnimationFrame(() => requestAnimationFrame(() => el.classList.add('is-composed')))
  return new Promise((resolve) => {
    const start = performance.now()
    const frame = (now) => {
      const t = (now - start - delay) / duration
      for (const entry of cells) {
        if (entry.done) continue
        if (t > 0.55 + Math.random() * 0.45) {
          entry.cell.textContent = entry.settle
          entry.done = true
        } else if (Math.random() < 0.5) entry.cell.textContent = pick(DIGITS)
      }
      if (t < 1) return requestAnimationFrame(frame)
      for (const { cell, settle } of cells) cell.textContent = settle
      resolve()
    }
    requestAnimationFrame(frame)
  })
}

/**
 * A section's head: its number, its name as the report heads it, the report's dim detail line, and a lede in plain
 * words. Its name decodes in once it scrolls into view.
 */
export function sectionHead({ index, name, detail = '', lede = '' }) {
  const head = h(`
    <header class="section-head" data-reveal>
      <div class="section-index"><span class="sign">$</span> webgpu-trace <span class="dim">›</span> <span class="section-no">${esc(index)}</span></div>
      <h2 class="section-title"><span class="section-name">${esc(name)}</span>${detail ? ` <span class="section-detail">— ${esc(detail)}</span>` : ''}</h2>
      ${lede ? `<p class="section-lede">${lede}</p>` : ''}
    </header>`)
  const title = head.querySelector('.section-name')
  title.textContent = ''
  onReveal(head, () => scramble(title, name, { duration: 600 }))
  return head
}

/** `head`, a section's sectionHead, with what gpudebug's replay needs on its right, or under it on narrow screens. */
export function headWithNeeds(head) {
  const row = h(`
    <div class="head-row">
      <aside class="needs panel corners" data-reveal>
        <p class="needs-label">needs</p>
        <ul class="needs-chips" aria-label="Requirements">
          <li>M3 or later</li><li>macOS 27</li><li>Developer Mode</li>
        </ul>
        <p>gpudebug’s replay runs on an M3 or later with macOS 27, from a terminal in a GUI login session. Without
          them, the report’s notes say why the shaders weren’t profiled.</p>
        <pre class="needs-cmd"><span class="sign">$</span> sudo DevToolsSecurity -enable</pre>
      </aside>
    </div>`)
  row.prepend(head)
  return row
}

/** A horizontal bar whose fill grows to `share` (0–1) once `.is-in` lands on it or an ancestor. */
export const bar = (share, color = 'var(--fuchsia)', className = '') =>
  `<span class="bar ${className}" style="--share:${Math.max(0, Math.min(1, share))};--fill:${color}"><span class="bar-fill"></span></span>`
