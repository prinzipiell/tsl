/**
 * GPU time: the frame's GPU time as one bar split by pass, then the Vertex, Fragment and Compute channels split the
 * same way, on one scale that runs past the 16.67 ms of a 60 fps frame, marked, each past it ending with its share of
 * it in red; between them the passes' legend, the six longest each in its own color and the rest together. Hovering,
 * focusing a pass, segment or legend, lights it in every bar, and here as other sections light it; a click pins it
 * here until another click or Escape.
 */
// the console's line: the page's fps, and while recording where that differs
const { fps, recordingFps } = DATA
const recording = Math.abs(recordingFps - fps) > 0.1 * fps ? `, ${recordingFps.toFixed(0)} while recording` : ''
const held = DATA.clockBound ? ', the GPU below its top clock' : ''
const ran = Number.isFinite(fps) ? `the page ran at ${fps.toFixed(0)} fps${recording}${held} · ` : ''

section({ id: 'gpu-time', title: 'GPU time', detail: `${ran}│ marks ${fmt.ms(DATA.budgetMs)}, 60 fps` }, (el) => {
  const { passes, budgetMs, frameMs } = DATA
  const channels = DATA.channels ?? {}
  if (!passes?.length || !Number.isFinite(frameMs)) return false
  const OWN_FILLS = 6 // the longest passes, each in a color of its own; the rest share one
  const own = passes.length > OWN_FILLS + 1 ? OWN_FILLS : passes.length
  const rest = passes.slice(own)
  const top = Math.max(budgetMs * 1.5, frameMs, ...Object.values(channels).filter(Number.isFinite))
  const at = (ms) => `${((100 * ms) / top).toFixed(3)}%`
  const byLabel = new Map(passes.map((pass) => [pass.label, pass]))
  const legend = [
    ...passes.slice(0, own).map((pass) => ({ name: pass.label, labels: [pass.label], color: passColor(pass.label) })),
    ...(rest.length > 0
      ? [{ name: `${rest.length} more passes`, labels: rest.map((pass) => pass.label), color: 'var(--terracotta)' }]
      : []),
  ].map((entry) => ({ ...entry, ms: entry.labels.reduce((sum, label) => sum + byLabel.get(label).ms, 0) }))

  // a pass's or the rest's time, its share of the frame and its channels'
  const describe = (labels) => {
    const ms = labels.reduce((sum, label) => sum + byLabel.get(label).ms, 0)
    const split = Object.keys(channels)
      .map((channel) => [
        channel,
        labels.reduce((sum, label) => sum + (byLabel.get(label).channels?.[channel] ?? 0), 0),
      ])
      .filter(([, value]) => value >= 0.005)
      .map(([channel, value]) => `${channel.toLowerCase()} ${fmt.ms(value)}`)
    const name = labels.length === 1 ? esc(labels[0]) : `${labels.length} more passes`
    const members = labels.length > 1 ? `<br><span class="faint">${labels.map(esc).join(', ')}</span>` : ''
    return `<b>${name}</b><br>${fmt.ms(ms)} · ${fmt.pct(ms / frameMs)} of the frame<br>
      <span class="dim">${split.join(' · ')}</span>${members}`
  }

  // a bar of `ms`, split by pass as `msOf` gives, the parts scaled to add up to it
  const row = (name, ms, msOf, frame = false) => {
    const sum = passes.reduce((all, pass) => all + Math.max(0, msOf(pass) || 0), 0)
    let end = 0
    const said = []
    const parts = passes.map((pass) => {
      const width = sum > 0 ? (ms * Math.max(0, msOf(pass) || 0)) / sum : 0
      const start = end
      end += width
      if (width < 0.005) return ''
      said.push(`${pass.label} ${fmt.ms(width)}`)
      const style = `left:${at(start)};--w:${width / top};--c:${passColor(pass.label)}`
      return `<i data-pass="${esc(pass.label)}" style="${style}"></i>`
    })
    const whole = sum > 0 ? '' : `<i style="--w:${ms / top};--c:var(--faint)"></i>`
    const fpsMark = frame ? `<span class="fps" style="left:${at(budgetMs)}">60 fps</span>` : ''
    const over = ms > budgetMs ? fmt.pct(ms / budgetMs) : ''
    const label = esc(`${name}, ${fmt.ms(ms)}: ${said.join(', ')}`)
    return `<div class="line${frame ? ' frame' : ''}">
      <span>${name}</span><b class="num">${fmt.ms(ms)}</b>
      <span class="bar" style="--m:${budgetMs / top}" role="img" aria-label="${label}">
        ${fpsMark}${parts.join('')}${whole}</span>
      <b class="num over">${over}</b>
    </div>`
  }
  const keys = legend.map(
    (entry, i) => `<button type="button" class="chip" data-entry="${i}" aria-pressed="false">
      <span class="sw" style="--c:${entry.color}"></span>${esc(entry.name)} <b>${fmt.ms(entry.ms)}</b></button>`,
  )
  const card = h(`<div class="card" data-reveal>
    ${row('Frame', frameMs, (pass) => pass.ms, true)}
    <div class="line"><div class="keys row" aria-label="The frame's passes">${keys.join('')}</div></div>
    ${Object.entries(channels)
      .filter(([, ms]) => Number.isFinite(ms))
      .map(([channel, ms]) => row(channel, ms, (pass) => pass.channels?.[channel] ?? 0))
      .join('')}
    <p class="faint">hover or focus a pass to light it in every bar · click it to keep it lit</p>
  </div>`)
  el.append(card)

  // the passes lit: those hovered here or elsewhere, else those pressed
  let hovered = null
  let pinned = null
  const same = (a, b) => a?.join('\0') === b?.join('\0')
  const light = () => {
    const lit = hovered ?? pinned
    card.classList.toggle('lit', lit !== null)
    for (const part of $$('[data-pass]', card)) part.classList.toggle('on', lit?.includes(part.dataset.pass) ?? false)
    for (const key of $$('[data-entry]', card)) {
      const { labels } = legend[key.dataset.entry]
      key.classList.toggle('on', labels.some((label) => lit?.includes(label)) || false)
      key.setAttribute('aria-pressed', String(same(labels, pinned)))
    }
  }
  const labelsAt = (target) => {
    const part = target.closest?.('[data-pass]')
    const key = target.closest?.('[data-entry]')
    return part ? [part.dataset.pass] : key ? legend[key.dataset.entry].labels : null
  }
  // one pass goes to the other sections too; the rest light only here
  let sent = null
  const hover = (labels) => {
    const key = labels?.length === 1 ? labels[0] : null
    if (key !== sent) emit('hover', { kind: 'pass', key: (sent = key) })
    hovered = labels
    light()
  }
  on('hover', ({ kind, key }) => {
    if (kind !== 'pass') return
    hovered = key === null ? null : [key]
    light()
  })
  card.addEventListener('pointerover', (event) => hover(labelsAt(event.target)))
  card.addEventListener('pointerleave', () => hover(null))
  card.addEventListener('focusin', (event) => hover(labelsAt(event.target)))
  card.addEventListener('focusout', () => hover(null))
  // a segment or a key pins its passes, or lets them go when pinned
  card.addEventListener('click', (event) => {
    const labels = labelsAt(event.target)
    if (!labels) return
    pinned = same(labels, pinned) ? null : labels
    light()
  })
  card.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || pinned === null) return
    pinned = null
    light()
  })
  for (const part of $$('[data-pass]', card)) tip(part, () => describe([part.dataset.pass]))
  for (const key of $$('[data-entry]', card)) tip(key, () => describe(legend[key.dataset.entry].labels))
})
