/**
 * The run: a terminal runs webgpu-trace on the demo page once it scrolls into view. The command types, the CLI's
 * progress lines stream, time compressed, then the report starts: its title and the frame's bar growing past the
 * 60 fps budget's mark. Memory dumps stream down the sides of wide screens while it runs. Every line is laid out from
 * the start, hidden, so the terminal never changes height.
 */
import { esc, h, onReveal, reduced, sleep } from '../fx.js'
import { gpuTime, passes, run } from '../data.js'

const SPINNER = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'
// the frame bar's cells, and the cell where the 60 fps budget ends
const CELLS = 18
const MARK = Math.min(CELLS, Math.round(CELLS / gpuTime.budgetShare))

// the demo's folder, named after its page
const project = run.page
  .split('/')
  .pop()
  .replace(/\.[^.]+$/, '')

export function mount(el) {
  const stage = h(`
    <div class="boot-stage" data-reveal>
      <pre class="boot-hex boot-hex-l" aria-hidden="true"></pre>
      <pre class="boot-hex boot-hex-r" aria-hidden="true"></pre>
      <div class="boot-term term">
        <div class="term-bar">
          <span class="boot-title">~/${esc(project)} — zsh</span>
          <button class="boot-replay" type="button" aria-label="Replay the run">↻ replay</button>
        </div>
        <div class="boot-log" role="img" aria-label="${esc(summary())}">${lines()}</div>
      </div>
      <a class="boot-next" href="#gpu-time"><span aria-hidden="true">↓</span> scroll to read report</a>
    </div>`)
  el.append(stage)

  const player = createPlayer(stage)
  stage.querySelector('.boot-replay').addEventListener('click', () => player.play())
  if (reduced) player.show()
  else onReveal(stage.querySelector('.boot-term'), () => player.play(), { threshold: 0.5 })
}

// what the terminal shows, for screen readers
function summary() {
  const share = Math.round(gpuTime.budgetShare * 100)
  return (
    `A terminal runs ${run.command}. It loads the page, animates it, records it with Instruments, profiles its ` +
    `shaders and reads the GPU's counters, then reports ${gpuTime.frameMs.toFixed(2)} ms of GPU time a frame, ` +
    `${share}% of the 60 fps budget.`
  )
}

// every line in its final state; the player hides them and plays them back in
function lines() {
  const rows = [
    `<div class="boot-ln" data-kind="prompt"><span class="dim">~/${esc(project)}</span> <span class="sign">$</span> ` +
      `<span class="boot-cmd">${esc(run.command)}</span><span class="cursor boot-cursor">█</span></div>`,
  ]
  for (const step of run.steps) {
    if (step.kind === 'note') {
      rows.push(`<div class="boot-ln" data-kind="note">  <span class="boot-note">›</span> ${esc(step.text)}</div>`)
      continue
    }
    rows.push(
      `<div class="boot-ln" data-kind="task" data-s="${step.s}">  <span class="boot-mark boot-ok">✔</span> ` +
        `${esc(step.text)} <span class="dim boot-took">· ${step.s} s</span></div>`,
    )
  }
  rows.push(
    '<div class="boot-ln" data-kind="gap"> </div>',
    `<div class="boot-ln" data-kind="line"><span class="boot-page">${esc(run.page)}</span> ` +
      `<span class="dim">— ${esc(run.size)}, renderer pixelRatio ${run.pixelRatio}</span></div>`,
    `<div class="boot-ln" data-kind="line"><span class="bold">GPU time</span> <span class="dim">— the page ran at</span> ` +
      `<span class="bold">${gpuTime.fps} fps</span> <span class="dim">· │ marks 16.67 ms, 60 fps</span></div>`,
    `<div class="boot-ln" data-kind="frame">${label('Frame', gpuTime.frameMs)}  ` +
      `<span class="boot-bar">${frameBar(CELLS)}</span>  ` +
      `<span class="over boot-share">${Math.round(gpuTime.budgetShare * 100)}%</span></div>`,
  )
  // the report going on, past the window's faded bottom: the channels, then the first passes
  const cells = (ms) => Math.max(1, Math.round((CELLS * ms) / gpuTime.frameMs))
  for (const [name, ms] of Object.entries(gpuTime.channels)) {
    const title = name[0].toUpperCase() + name.slice(1)
    rows.push(`<div class="boot-ln" data-kind="more">${label(title, ms)}  ${frameBar(cells(ms))}</div>`)
  }
  rows.push(
    '<div class="boot-ln" data-kind="more"> </div>',
    '<div class="boot-ln" data-kind="more">  <span class="bold">Passes</span></div>',
  )
  const width = Math.max(...passes.slice(0, 3).map((pass) => pass.name.length))
  for (const pass of passes.slice(0, 3)) {
    const bar = `<span class="teal">${'▆'.repeat(cells(pass.ms))}</span>`
    rows.push(
      `<div class="boot-ln" data-kind="more">    ${esc(pass.name.padEnd(width))}  ` +
        `<span class="bold">${pass.ms.toFixed(2).padStart(5)} ms</span>  ${bar}</div>`,
    )
  }
  return rows.join('')
}

// a graph's label and time, lined up as the report lines them up
const label = (name, ms) => `  ${name.padEnd(8)}  <span class="bold">${ms.toFixed(2).padStart(5)} ms</span>`

// the frame's bar after `filled` of its cells: teal up to the budget's mark, red past it
function frameBar(filled) {
  const under = '▆'.repeat(Math.min(filled, MARK))
  const over = filled > MARK ? `<span class="faint">│</span><span class="over">${'▆'.repeat(filled - MARK)}</span>` : ''
  return `<span class="faint">▕</span><span class="teal">${under}</span>${over}`
}

/**
 * Plays the lines back in. A new play cancels the one running: each step checks it's still the current play after
 * every wait.
 */
function createPlayer(stage) {
  const rows = [...stage.querySelectorAll('.boot-ln')]
  const hex = [...stage.querySelectorAll('.boot-hex')]
  const wide = matchMedia('(min-width: 1320px)')
  let current = 0
  let stopNoise = () => {}

  // every line hidden, and the animated parts emptied
  function reset() {
    for (const row of rows) row.classList.add('is-hidden')
    rows[0].querySelector('.boot-cmd').textContent = ''
    rows[0].querySelector('.boot-cursor').hidden = false
    for (const row of rows.filter((row) => row.dataset.kind === 'task')) {
      const mark = row.querySelector('.boot-mark')
      mark.textContent = SPINNER[0]
      mark.className = 'boot-mark boot-spin'
      row.querySelector('.boot-took').textContent = ''
    }
    const frame = rows.find((row) => row.dataset.kind === 'frame')
    frame.querySelector('.boot-bar').innerHTML = frameBar(0)
    frame.querySelector('.boot-share').hidden = true
  }

  // every line in its final state
  function show() {
    current++
    stopNoise()
    for (const row of rows) row.classList.remove('is-hidden')
    rows[0].querySelector('.boot-cmd').textContent = run.command
    rows[0].querySelector('.boot-cursor').hidden = true
    for (const row of rows.filter((row) => row.dataset.kind === 'task')) {
      const mark = row.querySelector('.boot-mark')
      mark.textContent = '✔'
      mark.className = 'boot-mark boot-ok'
      row.querySelector('.boot-took').textContent = `· ${row.dataset.s} s`
    }
    const frame = rows.find((row) => row.dataset.kind === 'frame')
    frame.querySelector('.boot-bar').innerHTML = frameBar(CELLS)
    frame.querySelector('.boot-share').hidden = false
    stage.classList.add('is-done')
  }

  async function play() {
    if (reduced) return show()
    const id = ++current
    const live = () => id === current
    stopNoise()
    stage.classList.remove('is-done')
    reset()
    if (wide.matches) stopNoise = hexNoise(hex)

    // the command, typed in bursts of four keys with an uneven breath between
    const [prompt, ...rest] = rows
    const command = prompt.querySelector('.boot-cmd')
    prompt.classList.remove('is-hidden')
    await sleep(350)
    for (let i = 1; i <= run.command.length; i++) {
      if (!live()) return
      command.textContent = run.command.slice(0, i)
      if (i % 4 === 0) await sleep(10 + Math.random() * 14)
    }
    prompt.querySelector('.boot-cursor').hidden = true
    await sleep(140)

    for (const row of rest) {
      if (!live()) return
      row.classList.remove('is-hidden')
      const kind = row.dataset.kind
      if (kind === 'task') await spin(row, live)
      else if (kind === 'frame') await grow(row, live)
      else await sleep(kind === 'note' ? 70 : kind === 'more' ? 50 : 90)
    }
    if (!live()) return
    stopNoise()
    stage.classList.add('is-done')
  }

  // a task spins, its seconds racing up, then ticks
  async function spin(row, live) {
    const mark = row.querySelector('.boot-mark')
    const took = row.querySelector('.boot-took')
    const seconds = Number(row.dataset.s)
    const ms = 40 + seconds * 5
    const start = performance.now()
    for (let frame = 0; ; frame++) {
      const k = (performance.now() - start) / ms
      if (k >= 1) break
      mark.textContent = SPINNER[frame % SPINNER.length]
      const shown = Math.floor(k * seconds)
      took.textContent = shown ? `· ${shown} s` : ''
      await sleep(40)
      if (!live()) return
    }
    mark.textContent = '✔'
    mark.className = 'boot-mark boot-ok'
    took.textContent = `· ${seconds} s`
  }

  // the frame's bar grows a cell at a time past the budget's mark, then its share shows in red
  async function grow(row, live) {
    const bar = row.querySelector('.boot-bar')
    for (let i = 1; i <= CELLS; i++) {
      if (!live()) return
      bar.innerHTML = frameBar(i)
      await sleep(i > MARK ? 46 : 24)
    }
    row.querySelector('.boot-share').hidden = false
  }

  reset()
  return { play, show }
}

// memory dumps streaming down both sides; returns a function that stops them
function hexNoise(pres) {
  if (!pres.length) return () => {}
  const ROWS = 40
  let address = Math.floor(Math.random() * 0xfffff) * 16
  const byte = () =>
    Math.floor(Math.random() * 256)
      .toString(16)
      .padStart(2, '0')
  const row = () => {
    address += 16
    return `0x${address.toString(16).padStart(8, '0')}  ${byte()}${byte()} ${byte()}${byte()} ${byte()}${byte()}`
  }
  const columns = pres.map(() => Array.from({ length: ROWS }, row))
  const tick = () => {
    columns.forEach((rows, i) => {
      rows.shift()
      rows.push(row())
      pres[i].textContent = rows.join('\n')
    })
  }
  for (const pre of pres) pre.classList.add('is-on')
  tick()
  const timer = setInterval(tick, 60)
  return () => {
    clearInterval(timer)
    for (const pre of pres) pre.classList.remove('is-on')
  }
}
