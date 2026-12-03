/**
 * 02 Passes: every pass of a frame, longest first. Rows enter in turn, each name decoding and its time counting up,
 * its bar on the report's scale with the 60 fps marker; beside them, how passes get their names.
 */
import { BUDGET_MS, effects, gpuTime, legend, passes } from '../data.js'
import { countTo, esc, fmtPct, h, onReveal, reduced, scramble, sectionHead } from '../fx.js'

const STAGGER = 120
const OWN = "copies and Dawn's own passes"

// the scale the report gives the Passes and Effects rows: past the budget by half, or the longest row
const TOP = Math.max(BUDGET_MS * 1.5, ...passes.map((pass) => pass.ms), ...effects.rows.map((row) => row.ms))
const pct = (ms) => `${((Math.max(0, ms) / TOP) * 100).toFixed(3)}%`
const colorOf = (i) => legend[Math.min(i, legend.length - 1)].color

// a pass's name with its target, after →, set apart
function styled(name) {
  if (name === OWN) return `<span class="ps-own">${esc(name)}</span>`
  const [source, target] = name.split(' → ')
  return target === undefined ? esc(name) : `${esc(source)} <span class="ps-to">→ ${esc(target)}</span>`
}

// how a pass gets its name, each with an example from the run
const onlyCompute = (pass) => Object.keys(pass.channels ?? {}).every((channel) => channel === 'compute')
const example = (test, fallback) => passes.find((pass) => pass.name !== OWN && test(pass))?.name ?? fallback
const NAMES = [
  [
    example((pass) => / → /.test(pass.name) && !/canvas$|\d×\d/.test(pass.name), 'Scene → output'),
    'a scene <b>→</b> the target it draws into',
  ],
  [example((pass) => pass.name.endsWith('→ canvas'), 'RenderPipeline → canvas'), 'drawn straight to the canvas'],
  [example((pass) => /\d×\d/.test(pass.name), 'RTT → 960×540'), 'an unnamed target, by its size'],
  [example((pass) => !/ → /.test(pass.name) && !onlyCompute(pass), 'GTAONode'), "an effect's passes, as one row"],
  [example((pass) => onlyCompute(pass), 'Grass culling'), 'a compute pass, by its node'],
  [OWN, "copies, and Dawn's own work"],
]

export function mount(el) {
  const total = passes.reduce((sum, pass) => sum + pass.ms, 0)
  const whole = Math.abs(total - gpuTime.frameMs) < 0.01
  const rows = passes.map(
    (pass, i) => `
      <tr role="row" class="ps-row" style="--d:${i * STAGGER}ms">
        <th role="rowheader" scope="row" class="ps-name"><span class="ps-name-text">${styled(pass.name)}</span></th>
        <td role="cell" class="ps-ms">${pass.ms.toFixed(2)} ms</td>
        <td role="cell" class="ps-bar">
          <span class="ps-track" aria-hidden="true">
            <span class="ps-fill" style="width:${pct(pass.ms)};--c:${colorOf(i)};--d:${i * STAGGER + 120}ms"></span>
            <span class="ps-mark" style="left:${pct(BUDGET_MS)}"></span>
          </span>
          <span class="sr">${fmtPct(pass.ms / total)} of the frame</span>
        </td>
      </tr>`,
  )

  el.append(
    sectionHead({
      index: '02',
      name: 'Passes',
      detail: 'every pass of a frame, longest first',
      lede: 'Every render and compute pass the page runs in a frame, with its GPU time. The longest is where a fix saves the most.',
    }),
  )
  const grid = h(`
    <div class="ps-grid">
      <div class="ps-panel panel corners" data-reveal>
        <div class="scroll-x">
          <table class="tt ps-table" role="table">
            <caption class="sr">Every pass of a frame, longest first, with its GPU time</caption>
            <thead role="rowgroup">
              <tr role="row">
                <th role="columnheader" scope="col">pass</th>
                <th role="columnheader" scope="col" class="ps-ms">time</th>
                <th role="columnheader" scope="col" class="ps-bar">
                  <span class="sr">share of the frame</span>
                  <span class="ps-head-track" aria-hidden="true">
                    <span class="ps-fps" style="left:${pct(BUDGET_MS)}">60 fps</span>
                  </span>
                </th>
              </tr>
            </thead>
            <tbody role="rowgroup">${rows.join('')}</tbody>
            <tfoot role="rowgroup">
              <tr role="row" class="ps-total" style="--d:${passes.length * STAGGER + 150}ms">
                <th role="rowheader" scope="row">${passes.length} passes</th>
                <td role="cell" class="ps-ms">${total.toFixed(2)} ms</td>
                <td role="cell" class="ps-bar ps-total-note">${whole ? 'the whole frame' : ''}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>
      <aside class="ps-names panel" data-reveal style="--reveal-delay: 0.1s">
        <h3><span class="faint" aria-hidden="true">//</span> how passes get their names</h3>
        <dl>
          ${NAMES.map(([name, text]) => `<div><dt><code>${styled(name)}</code></dt><dd>${text}</dd></div>`).join('')}
        </dl>
        <p class="ps-names-foot">Without three.js, their WebGPU labels.</p>
      </aside>
    </div>`)
  el.append(grid)

  const table = grid.querySelector('.ps-table')
  if (reduced) {
    table.classList.add('is-on')
    return
  }
  onReveal(grid.querySelector('.ps-panel'), () => {
    table.classList.add('is-on')
    for (const [i, row] of [...table.querySelectorAll('.ps-row')].entries()) {
      const name = row.querySelector('.ps-name-text')
      const delay = i * STAGGER
      scramble(name, passes[i].name, { duration: 520, delay }).then(() => (name.innerHTML = styled(passes[i].name)))
      countTo(row.querySelector('.ps-ms'), passes[i].ms, { decimals: 2, suffix: ' ms', delay, duration: 800 })
    }
    countTo(table.querySelector('.ps-total .ps-ms'), total, {
      decimals: 2,
      suffix: ' ms',
      delay: passes.length * STAGGER + 150,
      duration: 700,
    })
  })
}
