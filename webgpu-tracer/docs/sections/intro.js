/**
 * The opening, a full screen: the hero over an ASCII plasma, as the README's header draws it. The figlet title prints
 * a row at a time, the tagline types, then the copyable command and the repo's link fade in.
 */
import { esc, reduced, sleep, typeText } from '../fx.js'
import { repo } from '../data.js'

// figlet's ANSI Shadow, as the README's header prints it
const FIGLET = [
  '██╗    ██╗███████╗██████╗  ██████╗ ██████╗ ██╗   ██╗   ████████╗██████╗  █████╗  ██████╗███████╗',
  '██║    ██║██╔════╝██╔══██╗██╔════╝ ██╔══██╗██║   ██║   ╚══██╔══╝██╔══██╗██╔══██╗██╔════╝██╔════╝',
  '██║ █╗ ██║█████╗  ██████╔╝██║  ███╗██████╔╝██║   ██║█████╗██║   ██████╔╝███████║██║     █████╗',
  '██║███╗██║██╔══╝  ██╔══██╗██║   ██║██╔═══╝ ██║   ██║╚════╝██║   ██╔══██╗██╔══██║██║     ██╔══╝',
  '╚███╔███╔╝███████╗██████╔╝╚██████╔╝██║     ╚██████╔╝      ██║   ██║  ██║██║  ██║╚██████╗███████╗',
  ' ╚══╝╚══╝ ╚══════╝╚═════╝  ╚═════╝ ╚═╝      ╚═════╝       ╚═╝   ╚═╝  ╚═╝╚═╝  ╚═╝ ╚═════╝╚══════╝',
]
// the column where WEBGPU ends and -TRACE starts: narrow screens stack the two
const SPLIT = 52
// each block of the title prints this long, after this delay (intro.css matches them)
const PRINT_MS = 360
const PRINT_DELAY_MS = 120

const TAGLINE = 'Profile your WebGPU scenes, with Xcode'
const INSTALL = 'npx webgpu-trace index.html'
const RAMP = ' .:-=+*#%@'
// the header's --tint gradient, as canvas color stops
const TINT = [
  [0, '#2dd4bf'],
  [0.3, '#22d3ee'],
  [0.6, '#818cf8'],
  [0.8, '#e879f9'],
  [1, '#2dd4bf'],
]
const GITHUB_PATH = [
  'M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49',
  '-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52',
  '.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18',
  '1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07',
  '-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42',
  '-3.58-8-8-8z',
].join('')
const GITHUB_MARK = `<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">
  <path fill="currentColor" d="${GITHUB_PATH}"/></svg>`

const narrow = matchMedia('(max-width: 760px)')

export function mount(el) {
  el.innerHTML = template()
  const plasma = createPlasma(el, el.querySelector('.intro-plasma canvas'))
  wireCopy(el)
  enter(el, plasma).catch((error) => {
    console.error(error)
    el.classList.add('is-on', 'is-cta')
  })
}

function template() {
  const left = FIGLET.map((row) => [...row].slice(0, SPLIT).join(''))
  const right = FIGLET.map((row) => [...row].slice(SPLIT).join(''))
  return `
    <div class="intro-plasma" aria-hidden="true"><canvas></canvas></div>

    <div class="intro-hero">
      <h1 class="intro-title">
        <span class="intro-sr">webgpu-trace</span>
        <span class="intro-fig intro-fig-wide" aria-hidden="true">${figBlock(FIGLET, 0)}</span>
        <span class="intro-fig intro-fig-narrow" aria-hidden="true">${figBlock(left, 0)}${figBlock(right, 1)}</span>
      </h1>
      <p class="intro-tagline">
        <span class="intro-sr">${esc(TAGLINE)}</span>
        <span class="intro-tagline-box" aria-hidden="true">${[
          '<span class="sign">&gt; </span>',
          '<span class="intro-typed"></span>',
          '<span class="cursor">█</span>',
        ].join('')}</span>
      </p>
      <div class="intro-cta">
        <button class="btn intro-copy" type="button" data-copy="${esc(INSTALL)}"
          aria-label="Copy the command ${esc(INSTALL)}">
          <span class="sign" aria-hidden="true">$</span>
          <code>${esc(INSTALL)}</code>
          <span class="intro-copy-state" aria-hidden="true">copy</span>
        </button>
        <a class="btn intro-gh" href="${esc(repo)}">
          ${GITHUB_MARK}
          <span>GitHub</span>
          <span class="intro-gh-arrow" aria-hidden="true">↗</span>
        </a>
      </div>
      <p class="intro-sr intro-live" role="status" aria-live="polite"></p>
    </div>

    <a class="intro-hint" href="#boot">
      <span class="intro-hint-arrow" aria-hidden="true">↓</span> scroll to run it
    </a>

    <span class="intro-corner intro-tl" aria-hidden="true">┌──</span>
    <span class="intro-corner intro-tr" aria-hidden="true">──┐</span>
    <span class="intro-corner intro-bl" aria-hidden="true">└──</span>
    <span class="intro-corner intro-br" aria-hidden="true">──┘</span>`
}

// a block of the title: its gradient ink, and two ghosts that glitch over it now and then
function figBlock(rows, index) {
  const text = esc(rows.join('\n'))
  // no whitespace between the spans: the block keeps it, as white-space: pre
  return [
    `<span class="intro-fig-block" style="--block:${index}">`,
    `<span class="intro-fig-ink">${text}</span>`,
    `<span class="intro-fig-ghost intro-ghost-a">${text}</span>`,
    `<span class="intro-fig-ghost intro-ghost-b">${text}</span>`,
    '</span>',
  ].join('')
}

// the header's own entrance: the title prints, the tagline types, then the buttons and the scroll hint fade in
async function enter(el, plasma) {
  const typed = el.querySelector('.intro-typed')
  el.classList.add('is-on')
  plasma.start()
  if (reduced) {
    typed.textContent = TAGLINE
    el.classList.add('is-cta')
    return
  }
  const blocks = narrow.matches ? 2 : 1
  await sleep(PRINT_DELAY_MS + PRINT_MS * blocks * 0.8)
  await typeText(typed, TAGLINE, { cps: 64 })
  el.classList.add('is-cta')
}

/**
 * The hero's backdrop: an ASCII plasma on a canvas, a row of characters from ' .:-=+*#%@' per line, tinted by the
 * header's gradient as it slides sideways, its centre drifting toward the pointer. It draws at 24 fps while the intro
 * is on screen, once when motion is unwanted.
 */
function createPlasma(host, canvas) {
  const ctx = canvas.getContext('2d')
  const begin = performance.now()
  const pointer = { x: 0.5, y: 0.45, tx: 0.5, ty: 0.45 }
  let width = 0
  let height = 0
  let cellH = 0
  let cols = 0
  let rows = 0
  let font = ''
  let colWave = new Float32Array(0)
  let rowWave = new Float32Array(0)
  let on = false
  let inView = true
  let raf = 0
  let last = 0

  function measure() {
    const rect = canvas.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    const dpr = Math.min(devicePixelRatio || 1, 2)
    width = canvas.width = Math.round(rect.width * dpr)
    height = canvas.height = Math.round(rect.height * dpr)
    const size = (rect.width < 640 ? 10 : 12) * dpr
    font = `${size}px 'JetBrains Mono', ui-monospace, Menlo, Consolas, monospace`
    ctx.font = font
    const cellW = ctx.measureText('@').width || size * 0.6
    cellH = Math.round(size * 1.2)
    cols = Math.ceil(width / cellW)
    rows = Math.ceil(height / cellH)
    colWave = new Float32Array(cols)
    rowWave = new Float32Array(rows)
    if (on) draw(performance.now())
  }

  function draw(now) {
    if (!cols || !rows) return
    const t = (now - begin) / 1000
    pointer.x += (pointer.tx - pointer.x) * 0.04
    pointer.y += (pointer.ty - pointer.y) * 0.04
    const px = pointer.x * cols
    const py = pointer.y * rows
    for (let x = 0; x < cols; x++) colWave[x] = Math.sin(x * 0.07 + t * 0.8)
    for (let y = 0; y < rows; y++) rowWave[y] = Math.sin(y * 0.16 - t * 0.6)

    ctx.globalCompositeOperation = 'source-over'
    ctx.clearRect(0, 0, width, height)
    ctx.font = font
    ctx.textBaseline = 'top'
    ctx.fillStyle = '#fff'
    for (let y = 0; y < rows; y++) {
      // cells are twice as tall as wide, so rows count double toward the ripple's radius
      const dy = (y - py) * 2
      let text = ''
      for (let x = 0; x < cols; x++) {
        const dx = x - px
        const wave =
          colWave[x] +
          rowWave[y] +
          Math.sin(x * 0.045 + y * 0.1 + t * 0.4) +
          Math.sin(Math.sqrt(dx * dx + dy * dy) * 0.09 - t * 1.2)
        const v = (wave + 4) / 8
        text += RAMP[Math.max(0, Math.min(9, Math.floor(v * v * (3 - 2 * v) * 10)))]
      }
      ctx.fillText(text, 0, y * cellH)
    }

    // tint what was drawn with the gradient, two periods long so it slides without a seam
    const span = width * 2
    const x0 = -((t / 12) % 1) * span
    const gradient = ctx.createLinearGradient(x0, 0, x0 + span * 2, 0)
    for (const [stop, color] of TINT) {
      gradient.addColorStop(stop / 2, color)
      gradient.addColorStop(0.5 + stop / 2, color)
    }
    ctx.globalCompositeOperation = 'source-in'
    ctx.fillStyle = gradient
    ctx.fillRect(0, 0, width, height)
    ctx.globalCompositeOperation = 'source-over'
  }

  function loop(now) {
    raf = 0
    if (!on || !inView || document.hidden) return
    raf = requestAnimationFrame(loop)
    if (now - last < 1000 / 24) return
    last = now
    draw(now)
  }
  const kick = () => {
    if (!raf && on && inView && !reduced && !document.hidden) raf = requestAnimationFrame(loop)
  }

  new IntersectionObserver(([entry]) => {
    inView = entry.isIntersecting
    kick()
  }).observe(host)
  document.addEventListener('visibilitychange', kick)

  let resizing = 0
  new ResizeObserver(() => {
    cancelAnimationFrame(resizing)
    resizing = requestAnimationFrame(measure)
  }).observe(canvas)
  document.fonts?.load(`12px 'JetBrains Mono'`).then(measure, () => {})

  host.addEventListener(
    'pointermove',
    (event) => {
      const rect = host.getBoundingClientRect()
      pointer.tx = (event.clientX - rect.left) / rect.width
      pointer.ty = (event.clientY - rect.top) / rect.height
    },
    { passive: true },
  )
  host.addEventListener('pointerleave', () => {
    pointer.tx = 0.5
    pointer.ty = 0.45
  })

  return {
    start() {
      if (on) return
      on = true
      measure()
      kick()
    },
  }
}

// the command button copies its command, says so for a moment, and tells screen readers
function wireCopy(el) {
  const button = el.querySelector('.intro-copy')
  const state = button.querySelector('.intro-copy-state')
  const live = el.querySelector('.intro-live')
  let timer = 0
  button.addEventListener('click', async () => {
    const ok = await copyText(button.dataset.copy)
    state.textContent = ok ? 'copied' : 'select it'
    button.classList.toggle('is-copied', ok)
    live.textContent = ok ? 'Copied to the clipboard' : 'Copying failed: select the command to copy it'
    clearTimeout(timer)
    timer = setTimeout(() => {
      state.textContent = 'copy'
      button.classList.remove('is-copied')
      live.textContent = ''
    }, 1800)
  })
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const area = Object.assign(document.createElement('textarea'), { value: text })
    area.setAttribute('readonly', '')
    area.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none'
    document.body.append(area)
    area.select()
    let ok = false
    try {
      ok = document.execCommand('copy')
    } catch {}
    area.remove()
    return ok
  }
}
