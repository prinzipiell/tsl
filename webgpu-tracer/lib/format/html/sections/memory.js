/**
 * GPU memory: what the page's textures, render targets and buffers hold as the run ends, each kind's bytes, count and
 * Metal's bytes, a treemap of every resource, and a table of them, alike ones as one as the console lists them. A row
 * lights its blocks in the treemap, and a block its row.
 */
const MEMORY_KINDS = [
  ['texture', 'Textures', 'var(--teal)'],
  ['render target', 'Render targets', 'var(--indigo)'],
  ['buffer', 'Buffers', 'var(--amber)'],
]
const MOST_RESOURCES = 10 // the largest listed at first, as the console's
const METAL_DETAIL = DATA.memory?.metal ? ", and Metal's own sizes for those it found" : ''

/**
 * `items`, each `{ value }`, largest first, laid out in `{ x, y, w, h }` as near-square rectangles, squarified: a row
 * along the short side grows while that keeps its worst ratio of sides falling.
 */
function squarify(items, { x, y, w, h }) {
  const total = items.reduce((sum, item) => sum + item.value, 0)
  let rest = items.filter((item) => item.value > 0).map((item) => ({ item, area: (item.value * w * h) / total }))
  const out = []
  while (rest.length > 0 && w > 0 && h > 0) {
    const side = Math.min(w, h)
    const worst = (sum, most, least) =>
      Math.max((side * side * most) / (sum * sum), (sum * sum) / (side * side * least))
    let [count, sum] = [1, rest[0].area]
    while (count < rest.length) {
      const next = sum + rest[count].area
      if (worst(next, rest[0].area, rest[count].area) > worst(sum, rest[0].area, rest[count - 1].area)) break
      ;[count, sum] = [count + 1, next]
    }
    const thick = sum / side
    let along = 0
    for (const { item, area } of rest.slice(0, count)) {
      const length = area / thick
      out.push(w >= h ? { item, x, y: y + along, w: thick, h: length } : { item, x: x + along, y, w: length, h: thick })
      along += length
    }
    if (w >= h) [x, w] = [x + thick, w - thick]
    else [y, h] = [y + thick, h - thick]
    rest = rest.slice(count)
  }
  return out
}

section(
  {
    id: 'memory',
    title: 'GPU memory',
    detail: `what the page's resources hold as the run ends, as WebGPU sizes them${METAL_DETAIL}`,
  },
  (el) => {
    const { resources = [], metal = null } = DATA.memory ?? {}
    if (resources.length === 0) return false
    const sumOf = (list) => list.reduce((sum, resource) => sum + resource.bytes, 0)
    const known = new Set(MEMORY_KINDS.map(([kind]) => kind))
    const extra = [...new Set(resources.map((resource) => resource.kind).filter((kind) => !known.has(kind)))]
    const kinds = [...MEMORY_KINDS, ...extra.map((kind) => [kind, kind, 'var(--slate)'])]
      .map(([kind, name, color]) => {
        const members = resources.flatMap((resource, r) => (resource.kind === kind ? [r] : []))
        const bytes = sumOf(members.map((r) => resources[r]))
        return { kind, name, color, members, bytes, metal: metal?.[kind] ?? 0 }
      })
      .filter((kind) => kind.members.length > 0 || kind.metal > 0)
    const kindOf = new Map(kinds.map((kind) => [kind.kind, kind]))
    const nameOf = (resource) => resource.label || `unnamed ${resource.kind}`
    const inMetal = (bytes) => (metal && bytes != null ? fmt.bytes(bytes) : '')

    // alike resources, of the same kind, label and shape, as one
    const groups = []
    const groupOf = []
    const byKey = new Map()
    resources.forEach((resource, r) => {
      const key = `${resource.kind}\0${resource.label}\0${resource.shape}`
      if (!byKey.has(key)) {
        byKey.set(key, groups.length)
        groups.push({ ...resource, name: nameOf(resource), bytes: 0, members: [] })
      }
      const group = groups[byKey.get(key)]
      group.bytes += resource.bytes
      group.members.push(r)
      groupOf[r] = byKey.get(key)
    })
    for (const group of groups) {
      const all = group.members.every((r) => resources[r].metal != null)
      group.metal = all ? group.members.reduce((sum, r) => sum + resources[r].metal, 0) : null
    }

    const most = Math.max(...kinds.map((kind) => kind.bytes))
    const metalHead = metal ? '<th class="num">in Metal</th>' : ''
    const summary = kinds.map((kind) => `${kind.name} ${fmt.bytes(kind.bytes)}`).join(', ')
    const card = h(`<div class="card" data-reveal>
      <div class="scroll"><table>
        <thead><tr><th>kind</th><th class="num">bytes</th><th style="width:50%"></th><th class="num">count</th>
          ${metalHead}</tr></thead>
        <tbody>${kinds
          .map(
            (kind, k) => `<tr data-k="${k}" tabindex="0">
              <td><span class="sw" style="--c:${kind.color}"></span> ${esc(kind.name)}</td>
              <td class="num"><b>${fmt.bytes(kind.bytes)}</b></td>
              <td>${bar(most > 0 ? kind.bytes / most : 0, kind.color)}</td>
              <td class="num dim">${kind.members.length}</td>
              ${metal ? `<td class="num dim">${inMetal(kind.metal)}</td>` : ''}
            </tr>`,
          )
          .join('')}
          <tr><td><b>Total</b></td><td class="num"><b>${fmt.bytes(sumOf(resources))}</b></td><td></td>
            <td class="num dim">${resources.length}</td>
            ${metal ? `<td class="num dim">${inMetal(metal.total)}</td>` : ''}</tr>
        </tbody>
      </table></div>
      <svg role="img" aria-label="${esc(`A treemap of the ${resources.length} resources, ${summary}`)}"></svg>
    </div>`)
    const list = h(`<div class="card">
      <div class="row tools">
        <input type="search" placeholder="label" aria-label="Search the resources by label">
        ${
          groups.length > MOST_RESOURCES
            ? `<button type="button" aria-pressed="false">all ${groups.length}</button>`
            : ''
        }
      </div>
      <div class="scroll"><table>
        <thead><tr><th>resource</th><th class="num" aria-sort="descending"><button type="button">bytes ↓</button></th>
          <th>shape</th>${metalHead}</tr></thead>
        <tbody></tbody>
      </table></div>
    </div>`)
    el.append(card, list)
    const svg = $('svg', card)
    const tbody = $('tbody', list)
    const search = $('input', list)
    const all = $('.tools button', list)
    const sortHead = $('th[aria-sort]', list)

    // the treemap: the kinds, then each kind's resources in it
    let width = 0
    function layout() {
      const w = Math.round(svg.getBoundingClientRect().width) || 800
      if (w === width) return
      width = w
      const height = Math.round(Math.max(240, Math.min(420, w * 0.42)))
      svg.setAttribute('height', height)
      const blocks = squarify(
        kinds.map((kind) => ({ value: kind.bytes, kind })).sort((a, b) => b.value - a.value),
        { x: 0, y: 0, w, h: height },
      ).flatMap(({ item, ...rect }) =>
        squarify(
          item.kind.members.map((r) => ({ value: resources[r].bytes, r })).sort((a, b) => b.value - a.value),
          rect,
        ),
      )
      svg.innerHTML = blocks
        .map(({ item: { r }, ...box }) => {
          const resource = resources[r]
          const [x, y, w, tall] = [box.x, box.y, box.w, box.h].map((value) => Math.round(value * 10) / 10)
          const chars = Math.floor((w - 8) / 6.8)
          const name = nameOf(resource)
          const label = name.length > chars ? `${name.slice(0, chars - 1)}…` : name
          const size =
            tall >= 34 && chars >= 6
              ? `<text x="${x + 4}" y="${y + 28}" opacity=".75">${fmt.bytes(resource.bytes)}</text>`
              : ''
          const text = chars >= 4 && tall >= 18 ? `<text x="${x + 4}" y="${y + 14}">${esc(label)}</text>${size}` : ''
          const fill = kindOf.get(resource.kind).color
          const rect = `<rect x="${x}" y="${y}" width="${w}" height="${tall}" style="fill:${fill}"/>`
          return `<g data-r="${r}">${rect}${text}</g>`
        })
        .join('')
      light(lit)
    }

    // the resources lit: a set of their indices, or null for none
    let lit = null
    let found = null // those the search matches
    function light(members, from = null) {
      lit = members
      svg.classList.toggle('lit', members != null)
      for (const g of svg.children) g.classList.toggle('on', members?.has(Number(g.dataset.r)) ?? false)
      for (const tr of tbody.children) tr.classList.toggle('on', tr.dataset.g != null && tr.dataset.g === from)
    }
    const unlight = () => light(found)

    const blockTip = (event) => {
      const g = event.target.closest?.('g[data-r]')
      if (!g) return null
      const resource = resources[g.dataset.r]
      const group = groups[groupOf[g.dataset.r]]
      const alike =
        group.members.length > 1
          ? `<br><span class="dim">one of ${group.members.length} alike, ${fmt.bytes(group.bytes)} in all</span>`
          : ''
      return `<b>${esc(nameOf(resource))}</b> <span class="dim">${esc(resource.kind)}</span><br>
        ${resource.shape ? `${esc(resource.shape)}<br>` : ''}<b>${fmt.bytes(resource.bytes)}</b>
        ${metal && resource.metal != null ? `<span class="dim">· ${fmt.bytes(resource.metal)} in Metal</span>` : ''}
        ${alike}`
    }
    tip(svg, blockTip)
    svg.addEventListener('pointerover', (event) => {
      const r = event.target.closest?.('g[data-r]')?.dataset.r
      if (r != null) light(new Set(groups[groupOf[r]].members), String(groupOf[r]))
    })
    svg.addEventListener('pointerleave', unlight)

    // the table: the largest at first, or all of them, or those whose label has the search's text
    let descending = true
    function rows() {
      const query = search.value.trim().toLowerCase()
      const order = groups.map((_, g) => g).sort((a, b) => (descending ? 1 : -1) * (groups[b].bytes - groups[a].bytes))
      const matches = query ? order.filter((g) => groups[g].name.toLowerCase().includes(query)) : order
      const shown = query || all?.getAttribute('aria-pressed') === 'true' ? matches : matches.slice(0, MOST_RESOURCES)
      found = query ? new Set(matches.flatMap((g) => groups[g].members)) : null
      tbody.innerHTML =
        shown
          .map((g) => {
            const group = groups[g]
            const shape = `${group.shape || group.kind}${group.members.length > 1 ? ` ×${group.members.length}` : ''}`
            return `<tr data-g="${g}" tabindex="0">
              <td><span class="sw" style="--c:${kindOf.get(group.kind).color}"></span> ${esc(group.name)}</td>
              <td class="num"><b>${fmt.bytes(group.bytes)}</b></td>
              <td class="dim">${esc(shape)}</td>
              ${metal ? `<td class="num dim">${inMetal(group.metal)}</td>` : ''}
            </tr>`
          })
          .join('') ||
        `<tr><td colspan="4" class="faint">no resource's label has “${esc(search.value.trim())}”</td></tr>`
      unlight()
    }
    const rowLight = (event) => {
      const tr = event.target.closest?.('tr[data-g]')
      if (tr) light(new Set(groups[tr.dataset.g].members), tr.dataset.g)
    }
    tbody.addEventListener('pointerover', rowLight)
    tbody.addEventListener('focusin', rowLight)
    tbody.addEventListener('pointerleave', unlight)
    tbody.addEventListener('focusout', unlight)
    const kindRows = $('tbody', card)
    const kindLight = (event) => {
      const tr = event.target.closest?.('tr[data-k]')
      if (tr) light(new Set(kinds[tr.dataset.k].members))
    }
    kindRows.addEventListener('pointerover', kindLight)
    kindRows.addEventListener('focusin', kindLight)
    kindRows.addEventListener('pointerleave', unlight)
    kindRows.addEventListener('focusout', unlight)
    search.addEventListener('input', rows)
    all?.addEventListener('click', () => {
      all.setAttribute('aria-pressed', String(all.getAttribute('aria-pressed') !== 'true'))
      rows()
    })
    $('button', sortHead).addEventListener('click', (event) => {
      descending = !descending
      sortHead.setAttribute('aria-sort', descending ? 'descending' : 'ascending')
      event.currentTarget.textContent = `bytes ${descending ? '↓' : '↑'}`
      rows()
    })

    rows()
    layout()
    // in the next frame, as layout() resizes the card, which within the observer's turn is a loop error
    if ('ResizeObserver' in window) new ResizeObserver(() => requestAnimationFrame(layout)).observe(card)
  },
)
