/**
 * Effects: how much each effect changes the frame's time, on against off, as the console's rows on its scale for
 * Passes and Effects, with each round's cost on a strip around their median. Then an oscilloscope of the frames the
 * picked effect's rounds ran, off and on, the off blocks shaded, so the drop it makes shows.
 */
const EFFECTS = (DATA.effects ?? []).filter((effect) => Number.isFinite(effect.ms))
const SKIP_FRAMES = 6 // trace.js': each block's first frames, left out as pipelines rebuild and temporal effects settle
const CONTENDED_MS = 1 // trace.js': other processes' GPU time that leaves a frame out
const middle = (values) => {
  const sorted = values.toSorted((a, b) => a - b)
  const half = sorted.length >> 1
  return sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2
}

section(
  {
    id: 'effects',
    title: 'Effects',
    detail: "how much each changes the frame's time, on against off · ± its margin of error, 95% sure",
  },
  (el) => {
    if (EFFECTS.length === 0) return false
    const { budgetMs, frameMs, tolerance } = DATA
    const margin = (effect) => (Number.isFinite(effect.interval) ? effect.interval : null)
    const spreads = EFFECTS.map((effect) =>
      margin(effect) == null ? '±?' : effect.interval > tolerance ? `±${effect.interval.toFixed(2)}` : '',
    )
    const spread = spreads.some(Boolean)
    // the console's scale: past the budget by half, or the longest pass or effect
    const scale = Math.max(budgetMs * 1.5, ...DATA.passes.map((pass) => pass.ms), ...EFFECTS.map((e) => e.change))
    // the strips share one scale, each centered on its effect's median, so their spreads compare
    const reach =
      1.1 *
      Math.max(
        tolerance,
        ...EFFECTS.flatMap((effect) => [
          margin(effect) ?? 0,
          ...effect.costs.map((cost) => Math.abs(cost - effect.ms)),
        ]),
      )
    const at = (effect, ms) => `${(50 + (50 * (ms - effect.ms)) / reach).toFixed(2)}%`
    const strip = (effect, i) => {
      const band =
        margin(effect) == null
          ? ''
          : `<rect x="${at(effect, effect.ms - effect.interval)}" y="4" height="12" rx="2"
              width="${((100 * effect.interval) / reach).toFixed(2)}%" style="fill:var(--magenta);opacity:.2"/>`
      const ticks = [-tolerance, tolerance].map(
        (d) => `<line x1="${at(effect, effect.ms + d)}" x2="${at(effect, effect.ms + d)}" y1="3" y2="17"/>`,
      )
      const dots = effect.costs.map((cost) => `<circle cx="${at(effect, cost)}" cy="10" r="3.5"/>`)
      const label = `${effect.rounds} rounds: ${effect.costs.map((cost) => cost.toFixed(2)).join(', ')} ms`
      return `<svg data-i="${i}" height="20" tabindex="0" role="img" aria-label="${esc(label)}">${band}
        <g style="stroke:var(--faint)">${ticks.join('')}</g>
        <line x1="50%" x2="50%" y1="1" y2="19" style="stroke:var(--text);stroke-width:1.5"/>
        <g style="fill:var(--magenta);stroke:var(--bg2)">${dots.join('')}</g></svg>`
    }
    const rows = EFFECTS.map(
      (effect, i) => `<tr data-i="${i}">
        <td>${esc(effect.name)}${effect.clockMoved > 0 ? ' <span class="warn">▲</span>' : ''}</td>
        <td class="num"><b>${fmt.ms(effect.change)}</b></td>
        ${spread ? `<td class="num dim">${spreads[i]}</td>` : ''}
        <td>${bar(effect.change / scale, 'var(--magenta)', budgetMs / scale)}</td>
        <td class="num dim">${fmt.pct(effect.change / frameMs, effect.change < 0.1 * frameMs ? 1 : 0)}</td>
        <td>${strip(effect, i)}</td>
      </tr>`,
    )
    const moved = EFFECTS.filter((effect) => effect.clockMoved > 0)
    const table = h(`<div class="card" data-reveal>
      <div class="scroll"><table>
        <thead><tr><th>effect</th><th class="num">change</th>${spread ? '<th class="num">±</th>' : ''}
          <th class="faint" style="width:40%">│ marks ${fmt.ms(budgetMs)}, 60 fps</th><th class="num">of frame</th>
          <th style="width:22%">rounds</th></tr></thead>
        <tbody>${rows.join('')}</tbody>
      </table></div>
      <p class="dim">rounds: each round's cost <span style="color:var(--magenta)">●</span>, their median │ and
        its ± margin, shaded, on one scale for every effect; the ticks at ±${tolerance} ms are the margin an effect
        settles within</p>
      ${moved
        .map(
          (effect) =>
            `<p class="warn">▲ ${esc(effect.name)}: ${effect.clockMoved} of its ${effect.rounds} rounds ran at
              different GPU clocks with it on and off, which mixes the clock's change into their cost.</p>`,
        )
        .join('')}
    </div>`)
    el.append(table)
    for (const svg of $$('svg[data-i]', table)) {
      const effect = EFFECTS[svg.dataset.i]
      tip(svg, (event) => {
        // the round nearest the pointer, in bold
        const rect = svg.getBoundingClientRect()
        const ms = effect.ms + ((event.clientX - rect.left) / rect.width - 0.5) * 2 * reach
        const near =
          event.type === 'focus' || !Number.isFinite(ms)
            ? -1
            : effect.costs.reduce(
                (best, cost, r) => (Math.abs(cost - ms) < Math.abs(effect.costs[best] - ms) ? r : best),
                0,
              )
        const list = effect.costs.map((cost, r) => (r === near ? `<b>${cost.toFixed(2)}</b>` : cost.toFixed(2)))
        const how =
          margin(effect) == null
            ? 'no margin from one round'
            : `±${effect.interval.toFixed(2)}, ${effect.settled ? 'settled' : 'not settled'} within ±${tolerance}`
        return `<b>${esc(effect.name)}</b>, ${effect.rounds} rounds${near >= 0 ? ` · round ${near + 1}` : ''}<br>
          ${list.join(' · ')} ms<br><span class="dim">median ${fmt.ms(effect.ms)}, ${how}</span>`
      })
    }

    // the oscilloscope: each frame of the picked effect's blocks, in order
    const byBlock = new Map()
    for (const frame of DATA.timeline?.frames ?? []) {
      if (!byBlock.has(frame[0])) byBlock.set(frame[0], [])
      byBlock.get(frame[0]).push(frame)
    }
    const viewOf = (effect) => {
      const blocks = []
      DATA.timeline.blocks.forEach((block, b) => {
        if (block.name !== effect.name || !byBlock.has(b)) return
        const frames = byBlock.get(b).map(([, , busy, others], k) => ({
          busy,
          others,
          k,
          kept: k >= SKIP_FRAMES && others < CONTENDED_MS,
        }))
        const kept = frames.filter((frame) => frame.kept).map((frame) => frame.busy)
        blocks.push({ ...block, frames, median: kept.length > 0 ? middle(kept) : Number.NaN })
      })
      const rounds = []
      for (const block of blocks) {
        const last = rounds.at(-1)
        if (last?.round === block.round && last.recording === block.recording) last.blocks.push(block)
        else rounds.push({ round: block.round, recording: block.recording, blocks: [block], cost: Number.NaN })
      }
      // each round with frames on and off has a cost, in order
      const both = (round) => [true, false].every((on) => round.blocks.some((b) => b.on === on && b.median >= 0))
      const measured = rounds.filter(both)
      if (measured.length === effect.costs.length) measured.forEach((round, r) => (round.cost = effect.costs[r]))
      const points = blocks.flatMap((block) => block.frames.map((frame) => ({ ...frame, block })))
      const level = (on) => middle(blocks.filter((b) => b.on === on && b.median >= 0).map((b) => b.median))
      return { effect, blocks, rounds, points, on: level(true), off: level(false) }
    }
    const views = EFFECTS.map((effect) => (DATA.timeline ? viewOf(effect) : null))
    const picks = EFFECTS.map((_, i) => i).filter((i) => views[i]?.points.length > 0)
    if (picks.length === 0) return
    const scope = h(`<div class="card">
      <div class="row" role="group" aria-label="Effect">${picks
        .map(
          (i) =>
            `<button type="button" data-i="${i}" aria-pressed="false">
              ${esc(EFFECTS[i].name)} <span class="dim">${EFFECTS[i].change.toFixed(2)}</span></button>`,
        )
        .join('')}</div>
      <p class="dim" data-readout></p>
      <canvas tabindex="0" role="img"></canvas>
      <p class="dim"><span class="sw" style="--c:var(--magenta);opacity:.3"></span> off ·
        <span style="color:var(--teal)">━</span> each frame's GPU time · ┄ each block's median ·
        <span class="faint">━ left out</span></p>
      <p class="dim">These frames ran as fast as the GPU draws them, at its top clock, so they can be shorter than the
        page's frame of ${fmt.ms(frameMs)}. Each round's cost is its drop, as a share of the frame with every effect as
        the page starts, times the page's frame. The first ${SKIP_FRAMES} frames after each switch are left out, as
        pipelines rebuild and temporal effects settle, and so is a frame another process used the GPU during.</p>
    </div>`)
    el.append(scope)
    const canvas = $('canvas', scope)
    const readout = $('[data-readout]', scope)
    let view = null
    let cursor = null
    let layout = null

    function draw() {
      if (!view) return
      const width = canvas.clientWidth || 640
      const height = canvas.clientHeight || 220
      const dpr = Math.min(2, devicePixelRatio || 1)
      canvas.width = Math.round(width * dpr)
      canvas.height = Math.round(height * dpr)
      const c = canvas.getContext('2d')
      if (!c) return
      c.setTransform(dpr, 0, 0, dpr, 0, 0)
      const [text, dim, faint, line] = ['--text', '--dim', '--faint', '--line'].map(cssVar)
      c.font = `11px ${cssVar('--mono')}`
      const [left, right, top, bottom] = [40, 8, 24, height - 20]
      const { points, blocks, rounds } = view
      const step = (width - left - right) / points.length
      const xOf = (i) => left + (i + 0.5) * step
      const kept = points.filter((point) => point.kept).map((point) => point.busy)
      const values = kept.length > 0 ? kept : points.map((point) => point.busy)
      const pad = Math.max(0.25, (Math.max(...values) - Math.min(...values)) * 0.12)
      const [lo, hi] = [Math.min(...values) - pad, Math.max(...values) + pad]
      const yOf = (ms) => bottom - ((ms - lo) / (hi - lo)) * (bottom - top)
      layout = { left, step, xOf, yOf }

      // the ms grid, labelled in the gutter
      const tick = [0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50].find((size) => (hi - lo) / size <= 5) ?? 100
      c.textAlign = 'right'
      c.textBaseline = 'middle'
      c.lineWidth = 1
      c.fillStyle = faint
      for (let ms = Math.ceil(lo / tick) * tick; ms <= hi; ms += tick) {
        const y = Math.round(yOf(ms)) + 0.5
        c.strokeStyle = line
        c.beginPath()
        c.moveTo(left, y)
        c.lineTo(width - right, y)
        c.stroke()
        c.fillText(String(Number(ms.toFixed(1))), left - 6, y)
      }
      c.fillText('ms', left - 6, top - 12)

      // the blocks: off shaded, a rule between rounds, dotted within one, their medians
      c.textAlign = 'center'
      let i = 0
      for (const block of blocks) {
        const [x0, w] = [left + i * step, block.frames.length * step]
        if (!block.on) {
          c.globalAlpha = 0.1
          c.fillStyle = cssVar('--magenta')
          c.fillRect(x0, top, w, bottom - top)
          c.globalAlpha = 1
        }
        const first = rounds.some((round) => round.blocks[0] === block)
        if (i > 0) {
          c.strokeStyle = first ? dim : line
          c.setLineDash(first ? [] : [2, 3])
          c.beginPath()
          c.moveTo(Math.round(x0) + 0.5, top)
          c.lineTo(Math.round(x0) + 0.5, bottom)
          c.stroke()
        }
        if (block.median >= 0) {
          c.strokeStyle = text
          c.setLineDash([4, 3])
          c.beginPath()
          c.moveTo(x0 + Math.min(SKIP_FRAMES, block.frames.length) * step, yOf(block.median))
          c.lineTo(x0 + w, yOf(block.median))
          c.stroke()
        }
        c.setLineDash([])
        c.fillStyle = block.on ? faint : dim
        if (w >= 22) c.fillText(block.on ? 'on' : 'off', x0 + w / 2, height - 8)
        i += block.frames.length
      }
      // each round's cost over it
      i = 0
      c.fillStyle = text
      for (const round of rounds) {
        const count = round.blocks.reduce((sum, block) => sum + block.frames.length, 0)
        const w = count * step
        const cost = Number.isFinite(round.cost) ? round.cost.toFixed(2) : ''
        if (cost && w >= 30) c.fillText(w >= 56 ? `${cost} ms` : cost, left + (i + count / 2) * step, top - 12)
        i += count
      }

      c.save()
      c.beginPath()
      c.rect(left, top, width - left - right, bottom - top)
      c.clip()
      if (budgetMs > lo && budgetMs < hi) {
        const y = Math.round(yOf(budgetMs)) + 0.5
        c.strokeStyle = c.fillStyle = cssVar('--red')
        c.setLineDash([4, 4])
        c.beginPath()
        c.moveTo(left, y)
        c.lineTo(width - right, y)
        c.stroke()
        c.setLineDash([])
        c.textAlign = 'right'
        c.fillText('60 fps', width - right - 4, y - 8)
      }
      // every frame faint, then the ones kept bright
      c.strokeStyle = faint
      c.beginPath()
      points.forEach((point, p) => c[p ? 'lineTo' : 'moveTo'](xOf(p), yOf(point.busy)))
      c.stroke()
      c.strokeStyle = cssVar('--teal')
      c.lineWidth = 1.5
      c.lineJoin = 'round'
      c.beginPath()
      points.forEach((point, p) => {
        if (point.kept) c[points[p - 1]?.kept ? 'lineTo' : 'moveTo'](xOf(p), yOf(point.busy))
      })
      c.stroke()
      c.restore()
      if (cursor != null) {
        const [x, y] = [Math.round(xOf(cursor)) + 0.5, yOf(points[cursor].busy)]
        c.strokeStyle = dim
        c.lineWidth = 1
        c.beginPath()
        c.moveTo(x, top)
        c.lineTo(x, bottom)
        c.stroke()
        c.fillStyle = points[cursor].kept ? cssVar('--teal') : faint
        c.beginPath()
        c.arc(x, Math.max(top, Math.min(bottom, y)), 3.5, 0, 2 * Math.PI)
        c.fill()
      }
    }

    const frameTip = (p) => {
      const { block, k, busy, others, kept } = view.points[p]
      const recording = DATA.recordings > 1 ? `, recording ${block.recording + 1}` : ''
      const why =
        k < SKIP_FRAMES
          ? `left out: among the first ${SKIP_FRAMES} after the switch`
          : others >= CONTENDED_MS
            ? 'left out: another process used the GPU during it'
            : ''
      return `<b>${esc(view.effect.name)} ${block.on ? 'on' : 'off'}</b> · round ${block.round + 1}${recording}<br>
        frame ${k + 1} of ${block.frames.length}: <b>${fmt.ms(busy)}</b>
        ${others > 0 ? ` · other processes ${fmt.ms(others)}` : ''}<br>
        <span class="${kept ? 'dim' : 'warn'}">${why || `the block's median ${fmt.ms(block.median)}`}</span>`
    }
    tip(canvas, (event) => {
      if (event.type === 'focus') {
        return `${esc(view.effect.name)}: ←/→ step through its frames, shift for ${SKIP_FRAMES} at a time`
      }
      const x = event.clientX - canvas.getBoundingClientRect().left
      if (!layout || x < layout.left) return null
      cursor = Math.max(0, Math.min(view.points.length - 1, Math.floor((x - layout.left) / layout.step)))
      draw()
      return frameTip(cursor)
    })
    canvas.addEventListener('pointerleave', () => {
      cursor = null
      draw()
    })
    canvas.addEventListener('keydown', (event) => {
      if (!layout) return
      const last = view.points.length - 1
      const by = event.shiftKey ? SKIP_FRAMES : 1
      const moves = { ArrowRight: by, ArrowLeft: -by, Home: -Infinity, End: Infinity }
      if (!(event.key in moves)) return
      event.preventDefault()
      cursor = Math.max(0, Math.min(last, (cursor ?? (moves[event.key] > 0 ? -1 : last + 1)) + moves[event.key]))
      draw()
      const rect = canvas.getBoundingClientRect()
      showTip(frameTip(cursor), rect.left + layout.xOf(cursor), rect.top + layout.yOf(view.points[cursor].busy))
    })
    canvas.addEventListener('blur', () => {
      cursor = null
      draw()
    })

    const pick = (i) => {
      view = views[i]
      cursor = null
      for (const button of $$('button', scope))
        button.setAttribute('aria-pressed', String(button.dataset.i === String(i)))
      for (const tr of $$('tbody tr', table)) tr.classList.toggle('on', tr.dataset.i === String(i))
      const { effect, on, off, rounds } = view
      const levels = on >= 0 && off >= 0 ? ` · on ${fmt.ms(on)}, off ${fmt.ms(off)}, the blocks' medians` : ''
      readout.innerHTML = `<b>${esc(effect.name)}</b> ${fmt.ms(effect.change)}${spreads[i] ? ` ${spreads[i]}` : ''}
        over ${rounds.length} rounds${levels}`
      const costs = rounds.filter((round) => Number.isFinite(round.cost)).map((round) => round.cost.toFixed(2))
      const costing = costs.length > 0 ? `, costing ${costs.join(', ')} ms` : ''
      canvas.setAttribute(
        'aria-label',
        `Each frame's GPU time as ${effect.name} switched off and on, ${rounds.length} rounds${costing}`,
      )
      draw()
    }
    $('[role=group]', scope).addEventListener('click', (event) => {
      const button = event.target.closest('button')
      if (button) pick(Number(button.dataset.i))
    })
    $('tbody', table).addEventListener('click', (event) => {
      const i = Number(event.target.closest('tr')?.dataset.i)
      if (picks.includes(i)) pick(i)
    })
    on('theme', draw)
    if ('ResizeObserver' in window) new ResizeObserver(draw).observe(canvas)
    pick(picks[0])
  },
)
