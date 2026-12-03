/**
 * Limits: what holds each pass back, from the GPU's counters as the page ran, as the console's Limits: the passes of
 * DATA.terms.limitShare of the frame or more with counters or threads, or that spill. Each one's time and what holds it
 * back, its spills and the threads its registers allow a group, its units' load as a heat grid, a unit a column where
 * some pass has it as its kind's busiest or at otherShown or more, and its occupancy, then the glossary of the terms
 * used. Pointing at a pass lights it across the page, and its label links to it. The helpers are shaders.js', on
 * window.shaderUnits.
 */
const PERCENTAGES = "each unit's load, of its peak, over the frames recorded with the GPU's counters"

section(
  {
    id: 'limits',
    title: 'Limits',
    detail: DATA.passes?.some((pass) => pass.limits)
      ? "what holds each pass back, from the GPU's counters as the page ran"
      : 'the registers its shaders spill to memory, or that hold a threadgroup to fewer threads',
  },
  (el) => {
    const units = window.shaderUnits
    const { limitShare, own } = DATA.terms
    const large = (pass) => pass.ms >= limitShare * DATA.frameMs && (pass.limits || pass.threads)
    const passes = (DATA.passes ?? []).filter((pass) => pass.label !== own && (pass.spill > 0 || large(pass)))
    if (!units || passes.length === 0) return false
    const most = Math.max(...passes.map((pass) => pass.ms))
    const rows = passes.map((pass) => ({
      ...pass,
      key: pass.label,
      spilled: pass.spill,
      label: `<a class="ref" href="${href('pass', pass.label)}">
        <span class="sw" style="--c:${passColor(pass.label)}"></span> ${esc(pass.label)}</a>`,
    }))
    const warn = (text) => `<span class="warn">▲ ${text}</span>`
    const lead = [
      { head: 'time', cell: (row) => `<b>${fmt.ms(row.ms)}</b>`, right: true },
      { head: '', cell: (row) => bar(row.ms / most, passColor(row.key)), wide: true },
      { head: 'held back by', cell: units.verdictHtml },
      { head: 'spills', cell: (row) => (row.spilled > 0 ? warn(fmt.bytes(row.spilled)) : '') },
      { head: 'threads a group', cell: (row) => (row.threads ? warn(row.threads) : '') },
    ]
    const notes = units.footnotes()
    const table = units.heatTable(rows, { label: 'pass', lead, notes })
    const glossary = units.glossaryHtml([...notes.entries(), ...units.termsOf(rows, { percentages: PERCENTAGES })])
    // the counters' samples trace.js left out
    const left =
      DATA.limitsShared > 0
        ? `<p class="faint" style="margin-top:8px">${DATA.limitsShared} samples of the page's passes left out, as
            another process's work ran too</p>`
        : ''
    const card = h(`<div class="card" data-reveal>${table}${glossary}${left}</div>`)
    el.append(card)

    // a pass under the pointer or focus lights it everywhere, and one lit elsewhere lights here
    const body = $('tbody', card)
    let hovered = null
    const hover = (key) => key !== hovered && emit('hover', { kind: 'pass', key: (hovered = key) })
    const keyOf = (event) => event.target.closest('tr[data-key]')?.dataset.key ?? null
    body.addEventListener('pointerover', (event) => hover(keyOf(event)))
    body.addEventListener('pointerleave', () => hover(null))
    body.addEventListener('focusin', (event) => hover(keyOf(event)))
    body.addEventListener('focusout', () => hover(null))
    on('hover', ({ kind, key }) => {
      if (kind !== 'pass' && kind !== 'shader') return
      const named = (shader) => shader.name === key || `${shader.name}/${shader.stage}` === key
      const lit = kind === 'pass' ? [key] : (DATA.shaders ?? []).filter(named).flatMap((shader) => shader.passes ?? [])
      for (const tr of $$('tr[data-key]', body)) tr.classList.toggle('on', key != null && lit.includes(tr.dataset.key))
    })
  },
)
