/**
 * The top bar: hidden over the intro, it slides in once the intro scrolls away. It links each part of the report,
 * marks the one being read, and draws how far down the page the reader is. Narrow screens show only the current part,
 * a button that opens the list.
 */
import { esc, scramble } from '../fx.js'
import { repo } from '../data.js'

const SECTIONS = [
  ['gpu-time', 'GPU time'],
  ['passes', 'Passes'],
  ['effects', 'Effects'],
  ['shaders', 'Shaders'],
  ['heatmaps', 'Heatmaps'],
  ['limits', 'Limits'],
  ['memory', 'Memory'],
  ['start', 'Get started'],
]
const number = (i) => String(i + 1).padStart(2, '0')

export function mount(el) {
  el.innerHTML = `
    <div class="nav-bar">
      <a class="nav-mark" href="#intro"><span class="nav-prompt" aria-hidden="true">&gt;_</span> webgpu-trace</a>
      <button class="nav-toggle" type="button" aria-expanded="false" aria-controls="nav-list">
        <span class="nav-toggle-no" aria-hidden="true">&gt;_</span>
        <span class="nav-toggle-name">webgpu-trace</span>
        <span class="nav-caret" aria-hidden="true">▾</span>
      </button>
      <ol class="nav-list" id="nav-list">
        ${SECTIONS.map(
          ([id, name], i) => `
          <li>
            <a href="#${id}" data-id="${id}" title="${esc(name)}">
              <span class="nav-no">${number(i)}</span>
              <span class="nav-name">${esc(name)}</span>
            </a>
          </li>`,
        ).join('')}
      </ol>
      <a class="nav-gh" href="${esc(repo)}">GitHub <span aria-hidden="true">↗</span></a>
    </div>
    <div class="nav-progress" aria-hidden="true"><span class="nav-progress-fill"></span></div>`

  const toggle = el.querySelector('.nav-toggle')
  const links = new Map([...el.querySelectorAll('.nav-list a')].map((a) => [a.dataset.id, a]))
  const fill = el.querySelector('.nav-progress-fill')

  const setOpen = (open) => {
    el.classList.toggle('is-open', open)
    toggle.setAttribute('aria-expanded', String(open))
  }
  toggle.addEventListener('click', () => setOpen(!el.classList.contains('is-open')))
  el.querySelector('.nav-list').addEventListener('click', (event) => event.target.closest('a') && setOpen(false))
  el.querySelector('.nav-mark').addEventListener('click', () => setOpen(false))
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !el.classList.contains('is-open')) return
    setOpen(false)
    toggle.focus()
  })
  document.addEventListener('pointerdown', (event) => !el.contains(event.target) && setOpen(false))

  // shown once the intro's bottom passes a third of the way up the screen
  const intro = document.getElementById('intro')
  if (intro) {
    new IntersectionObserver(
      ([entry]) => {
        const shown = !entry.isIntersecting
        el.classList.toggle('is-shown', shown)
        if (!shown) setOpen(false)
      },
      { rootMargin: '-33% 0px 0px 0px' },
    ).observe(intro)
  } else el.classList.add('is-shown')

  // the current part is the one crossing a line 40% down the screen
  const crossing = new Set()
  let current = null
  const setCurrent = (id) => {
    if (id === current) return
    current = id
    for (const [key, a] of links) {
      if (key === id) a.setAttribute('aria-current', 'location')
      else a.removeAttribute('aria-current')
    }
    const i = SECTIONS.findIndex(([key]) => key === id)
    toggle.querySelector('.nav-toggle-no').textContent = i < 0 ? '>_' : number(i)
    const name = toggle.querySelector('.nav-toggle-name')
    if (i < 0) name.textContent = 'webgpu-trace'
    else scramble(name, SECTIONS[i][1], { duration: 320 })
  }
  const sections = SECTIONS.map(([id]) => document.getElementById(id)).filter(Boolean)
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) crossing.add(entry.target.id)
        else crossing.delete(entry.target.id)
      }
      const inView = sections.filter((section) => crossing.has(section.id))
      if (inView.length) return setCurrent(inView[inView.length - 1].id)
      // past the last part, in the footer, it stays current
      const last = sections[sections.length - 1]
      setCurrent(last && last.getBoundingClientRect().bottom < innerHeight * 0.4 ? last.id : null)
    },
    { rootMargin: '-40% 0px -59% 0px' },
  )
  for (const section of sections) observer.observe(section)

  // how far down the page, redrawn at most once a frame
  let queued = false
  const progress = () => {
    queued = false
    const room = document.documentElement.scrollHeight - innerHeight
    fill.style.transform = `scaleX(${room > 0 ? Math.min(1, Math.max(0, scrollY / room)) : 0})`
  }
  const queue = () => {
    if (queued) return
    queued = true
    requestAnimationFrame(progress)
  }
  addEventListener('scroll', queue, { passive: true })
  addEventListener('resize', queue, { passive: true })
  new ResizeObserver(queue).observe(document.body)
  progress()
}
