/**
 * 06 Limits: what holds each pass of 3% of the frame or more back, from the GPU's counters as the page ran: each
 * pass's time and verdict, and its counters, sampled live until they settle on their averages.
 */
import { sectionHead, onReveal, autoReveal, h, esc, bar, fmtMs, fmtPct, reduced } from '../fx.js'
import { limits } from '../data.js'
import { countersTable, linkRows, verdictTag } from './shaders.js'

const SAMPLE_MS = 1900 // how long the counters read live before they settle
const TICK_MS = 70 // between live readings

// the passes' time and what holds each back
function passTable(rows) {
  const most = Math.max(...rows.map((row) => row.ms))
  const body = rows.map((row, i) => {
    const time = `<span class="lm-ms">${fmtMs(row.ms)}</span>${bar(row.ms / most, 'var(--fuchsia-deep)', 'lm-bar')}`
    return `
      <tr data-i="${i}" style="--i:${i};--bar-delay:${200 + i * 90}ms">
        <th scope="row">${esc(row.pass)}</th>
        <td class="lm-time">${time}</td>
        <td class="lm-held">${verdictTag(row.heldBy)}</td>
      </tr>`
  })
  return h(`
    <table class="tt cn lm-passes">
      <caption class="cn-sr">The passes of 3% of the frame or more: their time and what holds each back</caption>
      <thead>
        <tr>
          <th scope="col">pass</th><th scope="col" class="lm-time">time</th>
          <th scope="col" class="lm-held">held back by</th>
        </tr>
      </thead>
      <tbody>${body.join('')}</tbody>
    </table>`)
}

/**
 * The counters read live: each load jitters around its average, the jitter dying away, while a scan line sweeps the
 * table, until every cell settles on the number the report prints.
 */
function sample(table, wrap, badge) {
  const cells = [...table.querySelectorAll('.cn-cell[data-v]')].map((cell) => ({
    cell,
    num: cell.querySelector('.cn-num'),
    value: Number(cell.dataset.v),
  }))
  const settle = () => {
    for (const { cell, num, value } of cells) {
      cell.style.removeProperty('--live')
      num.textContent = fmtPct(value)
    }
    for (const target of [table, wrap, badge]) target.classList.remove('is-sampling')
    badge.classList.add('is-done')
    badge.querySelector('.lm-rec-text').textContent = 'averaged over the frames recorded'
  }
  table.classList.add('is-live')
  if (reduced) return settle()
  for (const target of [table, wrap, badge]) target.classList.add('is-sampling')
  badge.querySelector('.lm-rec-text').textContent = 'sampling the GPU’s counters'
  const start = performance.now()
  let last = 0
  const frame = (now) => {
    const t = (now - start) / SAMPLE_MS
    if (t >= 1) return settle()
    if (now - last >= TICK_MS) {
      last = now
      const spread = 0.24 * (1 - t) ** 1.6
      for (const { cell, num, value } of cells) {
        const shown = Math.min(1, Math.max(0, value + (Math.random() * 2 - 1) * spread))
        cell.style.setProperty('--live', shown.toFixed(3))
        num.textContent = fmtPct(shown)
      }
    }
    requestAnimationFrame(frame)
  }
  requestAnimationFrame(frame)
}

export function mount(el) {
  const rows = limits.rows
  el.append(sectionHead({ index: '06', name: 'Limits', detail: limits.detail }))

  const times = passTable(rows)
  const counters = countersTable(rows, {
    label: 'pass',
    nameOf: (row) => row.pass,
    caption: "Each pass's load on each GPU unit, as a share of its peak, and its occupancy",
  })
  const board = h(`
    <div class="term lm-board" data-reveal>
      <div class="term-bar">
        <span>counters</span>
        <span class="lm-rec">
          <i aria-hidden="true"></i><span class="lm-rec-text">the GPU’s counters, as the page ran</span>
        </span>
      </div>
      <div class="lm-body">
        <div class="scroll-x lm-times"></div>
        <div class="lm-scanwrap">
          <div class="scroll-x lm-counters"></div>
          <span class="lm-scan" aria-hidden="true"></span>
        </div>
      </div>
    </div>`)
  board.querySelector('.lm-times').append(times)
  board.querySelector('.lm-counters').append(counters)
  linkRows([times, counters])

  el.append(board)

  const badge = board.querySelector('.lm-rec')
  const wrap = board.querySelector('.lm-scanwrap')
  onReveal(wrap, () => sample(counters, wrap, badge), { threshold: 0.3 })
  autoReveal(el)
}
