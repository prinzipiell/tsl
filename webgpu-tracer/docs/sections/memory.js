/**
 * 07 GPU memory: what the page's textures, render targets and buffers hold as the run ends. Each kind's size counts up
 * through the units; a memory map lays every resource end to end in blocks, filling in address order as it scrolls
 * into view; the largest resources are listed by their labels, each lighting its blocks on the map.
 */
import { sectionHead, onReveal, autoReveal, countTo, h, esc, bar, fmtBytes, reduced } from '../fx.js'
import { memory } from '../data.js'

const MIB = 2 ** 20
const KIND_COLORS = ['#5eead4', '#e879f9', '#818cf8'] // in memory.kinds' order
const IMAGE = /\.(ktx2|basis|png|jpe?g|webp|avif|gif|hdr|exr)$/i
const CELL = 19 // the map's columns fit cells of about this many px
const ADDRESS_ROOM = 96 // px the address column and its gap take
const FILL_MS = 1100 // the blocks fill in address order over this
const CELL_MS = 300 // and each fades in over this

const LEDE = `What the page’s textures, render targets and buffers hold in GPU memory as the run ends, and the largest
  of them by their labels. Render targets are usually the bulk: their size, pixel ratio, MSAA and format are where the
  memory goes, and where to save it.`

const hex = (n) => `0x${n.toString(16).toUpperCase().padStart(8, '0')}`
const singular = (kind) => kind.name.toLowerCase().replace(/s$/, '')
// the resources a listed row stands for, as `×n` ends its shape
const countOf = (resource) => Number(resource.shape?.match(/×(\d+)$/)?.[1] ?? 1)
const colorOf = (k) => KIND_COLORS[k % KIND_COLORS.length]
const inMetal = (bytes) => (bytes ? `${fmtBytes(bytes)} in Metal` : '')

// a listed resource's kind: a buffer by its shape, a texture by an image's file name, else a render target
function kindOf(resource) {
  const name = /^buffer\b/.test(resource.shape) ? 'buffers' : IMAGE.test(resource.name) ? 'textures' : 'render targets'
  return Math.max(
    0,
    memory.kinds.findIndex((kind) => kind.name.toLowerCase() === name),
  )
}

// every resource in map order, kind by kind: the largest by their labels, then the rest of the kind as one
function allocations() {
  return memory.kinds.flatMap((kind, k) => {
    const listed = memory.largest
      .filter((resource) => kindOf(resource) === k)
      .map((resource) => ({ ...resource, k, source: resource }))
    const bytes = kind.bytes - listed.reduce((sum, resource) => sum + resource.bytes, 0)
    const count = kind.count - listed.reduce((sum, resource) => sum + countOf(resource), 0)
    if (bytes <= 0 || count <= 0) return listed
    const name = `${count} more ${count === 1 ? singular(kind) : kind.name.toLowerCase()}`
    return [...listed, { name, bytes, k, rest: true }]
  })
}

/** `el` counting up to `bytes` on a log scale, so it passes through B, KB and MB on its way. */
function countBytes(el, bytes, { duration = 1500, delay = 0 } = {}) {
  if (reduced || bytes < 2) return
  const top = Math.log(bytes)
  const start = performance.now() + delay
  el.textContent = fmtBytes(1)
  const frame = (now) => {
    const t = Math.min(1, Math.max(0, (now - start) / duration))
    el.textContent = t >= 1 ? fmtBytes(bytes) : fmtBytes(Math.exp(top * (1 - (1 - t) ** 2)))
    if (t < 1) requestAnimationFrame(frame)
  }
  requestAnimationFrame(frame)
}

// each kind's size, a bar of it, its count and Metal's size, then the total
function kindsTable() {
  const most = Math.max(...memory.kinds.map((kind) => kind.bytes))
  const rows = memory.kinds.map(
    (kind, k) => `
      <tr data-k="${k}" style="--c:${colorOf(k)};--bar-delay:${k * 160}ms">
        <th scope="row"><button type="button" class="mm-name">${esc(kind.name)}</button></th>
        <td class="mm-size"><span data-bytes="${kind.bytes}">${fmtBytes(kind.bytes)}</span></td>
        <td class="mm-barcell">${bar(kind.bytes / most, colorOf(k))}</td>
        <td class="mm-count"><span data-count="${kind.count}">${kind.count}</span></td>
        <td class="mm-metal">${inMetal(kind.metal)}</td>
      </tr>`,
  )
  return h(`
    <table class="tt mm-kinds">
      <caption class="mm-sr">The GPU memory the page holds, by kind: size, count, and Metal's own size</caption>
      <thead>
        <tr>
          <th scope="col"><span class="mm-sr">kind</span></th><th scope="col"><span class="mm-sr">size</span></th>
          <td></td><th scope="col"><span class="mm-sr">count</span></th><th scope="col"><span class="mm-sr">in Metal</span></th>
        </tr>
      </thead>
      <tbody>
        ${rows.join('')}
        <tr class="mm-total">
          <th scope="row">Total</th>
          <td class="mm-size"><span data-bytes="${memory.total.bytes}">${fmtBytes(memory.total.bytes)}</span></td>
          <td></td><td></td>
          <td class="mm-metal">${inMetal(memory.total.metal)}</td>
        </tr>
      </tbody>
    </table>`)
}

// the largest resources: label, size, shape and Metal's size
function largestTable(allocs) {
  const rows = memory.largest.map((resource) => {
    const r = allocs.findIndex((alloc) => alloc.source === resource)
    const k = allocs[r]?.k ?? 0
    return `
      <tr data-r="${r}" data-k="${k}" style="--c:${colorOf(k)}">
        <th scope="row"><button type="button" class="mm-name">${esc(resource.name)}</button></th>
        <td class="mm-size">${fmtBytes(resource.bytes)}</td>
        <td class="mm-shape">${esc(resource.shape ?? '')}</td>
        <td class="mm-metal">${inMetal(resource.metal)}</td>
      </tr>`
  })
  return h(`
    <table class="tt mm-largest">
      <caption class="mm-sr">The largest resources by their labels: size, shape, and Metal's own size</caption>
      <thead>
        <tr><th scope="col">resource</th><th scope="col">size</th><th scope="col" class="mm-shape">shape</th>
          <th scope="col">in Metal</th></tr>
      </thead>
      <tbody>${rows.join('')}</tbody>
    </table>`)
}

/**
 * The memory map: the resources end to end in blocks, an address on each row, colored by kind. It fills in address
 * order once it scrolls into view, a readout naming what the write head passes; pointing at a block, or a row of the
 * tables, lights a resource or a kind. `onLight(target)` hears what's lit, for the tables.
 */
function memoryMap(allocs, { onLight }) {
  const total = allocs.reduce((sum, alloc) => sum + alloc.bytes, 0)
  const el = h(`
    <div class="mm-map">
      <p class="mm-readout" aria-hidden="true">
        <span class="mm-head">▸</span><span class="mm-at">${hex(0)}</span><span class="mm-what">ready</span>
      </p>
      <div class="mm-wrap">
        <div class="mm-grid" role="img"></div>
        <div class="mm-tip" hidden></div>
      </div>
      <p class="mm-scale"></p>
      <p class="mm-sr" aria-live="polite"></p>
    </div>`)
  const $ = (selector) => el.querySelector(selector)
  const wrap = $('.mm-wrap')
  const grid = $('.mm-grid')
  const tip = $('.mm-tip')
  const kindsLabel = memory.kinds.map((kind) => `${kind.name} ${fmtBytes(kind.bytes)}`).join(', ')

  let layout = null
  let lit = null // { r } a resource, or { k } a kind

  const build = () => {
    const width = wrap.clientWidth
    if (!width) return
    const cols = Math.max(16, Math.min(48, Math.floor((width - ADDRESS_ROOM) / CELL / 8) * 8))
    if (layout?.cols === cols) return
    const block = (cols <= 24 ? 2 : 1) * MIB
    const spans = []
    const owner = []
    for (const [r, alloc] of allocs.entries()) {
      const count = Math.max(1, Math.round(alloc.bytes / block))
      spans.push({ start: owner.length, count })
      for (let i = 0; i < count; i++) owner.push(r)
    }
    const rows = Math.ceil(owner.length / cols)
    // each block's delay as the fill reaches it
    const delay = (i) => `${Math.round((FILL_MS * i) / owner.length)}ms`
    let html = ''
    for (let row = 0; row < rows; row++) {
      const address = hex(row * cols * block)
      html += `<span class="mm-addr" style="--d:${delay(row * cols)}">${address}</span><span class="mm-row">`
      for (let i = row * cols; i < Math.min(owner.length, (row + 1) * cols); i++) {
        const alloc = allocs[owner[i]]
        const flags = `${alloc.rest ? ' data-rest' : ''}${owner[i] % 2 ? ' data-alt' : ''}`
        html += `<i class="mm-cell" style="--c:${colorOf(alloc.k)};--d:${delay(i)}"${flags}></i>`
      }
      html += '</span>'
    }
    grid.style.setProperty('--cols', cols)
    grid.innerHTML = html
    const mib = block / MIB
    const label = `Memory map of ${fmtBytes(total)} in ${owner.length} blocks of ${mib} MiB: ${kindsLabel}`
    grid.setAttribute('aria-label', label)
    $('.mm-scale').innerHTML = `
      <span>1 block = ${mib} MiB · ${owner.length} blocks, end to end, kind by kind</span>
      <span class="mm-keys">${memory.kinds
        .map((kind, k) => `<span class="mm-key" style="--c:${colorOf(k)}">${esc(kind.name.toLowerCase())}</span>`)
        .join('')}<span class="mm-key mm-key-rest">the rest of a kind</span></span>`
    layout = {
      cols,
      block,
      spans,
      owner,
      cells: [...grid.querySelectorAll('.mm-cell')],
    }
    if (lit) light(lit)
  }

  const finish = () => {
    $('.mm-at').textContent = fmtBytes(total)
    $('.mm-what').textContent = `written · point at a block`
    el.classList.add('is-done')
  }

  // CSS transitions fill the blocks, each at its delay; the readout follows them, a line of text a frame
  const fill = () => {
    build()
    if (reduced || !layout) return (grid.classList.add('is-on'), finish())
    el.classList.add('is-filling')
    // a frame after the blocks render, so they transition from empty
    requestAnimationFrame(() => {
      grid.classList.add('is-on')
      const start = performance.now()
      const tick = (now) => {
        const share = Math.min(1, (now - start) / FILL_MS)
        const { owner, block } = layout
        const count = Math.max(1, Math.round(share * owner.length))
        const alloc = allocs[owner[count - 1]]
        $('.mm-at').textContent = hex(count * block)
        $('.mm-what').innerHTML = `<b style="color:${colorOf(alloc.k)}">${esc(alloc.name)}</b> ${fmtBytes(alloc.bytes)}`
        if (share < 1) return requestAnimationFrame(tick)
        setTimeout(() => {
          el.classList.remove('is-filling')
          finish()
        }, CELL_MS)
      }
      requestAnimationFrame(tick)
    })
  }

  const tipFor = (target) => {
    if (target.r !== undefined) {
      const alloc = allocs[target.r]
      const { start, count } = layout.spans[target.r]
      const kind = memory.kinds[alloc.k]
      return `<b class="mm-tip-name" style="color:${colorOf(alloc.k)}">${esc(alloc.name)}</b>
        <span>${esc(alloc.rest ? kind.name.toLowerCase() : singular(kind))} · <b>${fmtBytes(alloc.bytes)}</b></span>
        ${alloc.shape ? `<span class="dim">${esc(alloc.shape)}</span>` : ''}
        ${alloc.metal ? `<span class="dim">${inMetal(alloc.metal)}</span>` : ''}
        <span class="mm-tip-addr">${hex(start * layout.block)}–${hex((start + count) * layout.block - 1)}</span>`
    }
    const kind = memory.kinds[target.k]
    return `<b class="mm-tip-name" style="color:${colorOf(target.k)}">${esc(kind.name)}</b>
      <span><b>${fmtBytes(kind.bytes)}</b> · ${kind.count} of them</span>
      ${kind.metal ? `<span class="dim">${inMetal(kind.metal)}</span>` : ''}`
  }

  const place = (anchor) => {
    tip.hidden = false
    const box = wrap.getBoundingClientRect()
    const cell = anchor.getBoundingClientRect()
    const centered = cell.left - box.left + cell.width / 2 - tip.offsetWidth / 2
    const left = Math.max(0, Math.min(box.width - tip.offsetWidth, centered))
    let top = cell.top - box.top - tip.offsetHeight - 10
    if (top < 0) top = cell.bottom - box.top + 10
    tip.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`
  }

  /** Lights `target`'s blocks, `{ r }` or `{ k }`, with its tip over `anchor` or its first block; null clears. */
  const light = (target, anchor) => {
    lit = target
    if (!layout) return
    const { cells, owner } = layout
    for (const [i, cell] of cells.entries()) {
      const alloc = allocs[owner[i]]
      const on = target !== null && (target.r !== undefined ? owner[i] === target.r : alloc.k === target.k)
      cell.classList.toggle('hot', on)
    }
    grid.classList.toggle('has-hot', target !== null)
    onLight(target)
    if (target === null) {
      tip.hidden = true
      $('.mm-sr').textContent = ''
      return
    }
    tip.innerHTML = tipFor(target)
    const first =
      target.r !== undefined ? layout.spans[target.r].start : owner.findIndex((r) => allocs[r].k === target.k)
    place(anchor ?? cells[first])
    $('.mm-sr').textContent = tip.textContent.replace(/\s+/g, ' ').trim()
  }

  grid.addEventListener('pointerover', (event) => {
    const cell = event.target.closest('.mm-cell')
    if (!layout || !cell || !grid.classList.contains('is-on')) return
    const r = layout.owner[layout.cells.indexOf(cell)]
    if (lit?.r === r) place(cell)
    else light({ r }, cell)
  })
  grid.addEventListener('pointerleave', (event) => event.pointerType !== 'touch' && light(null))

  new ResizeObserver(() => build()).observe(wrap)
  onReveal(wrap, fill, { threshold: 0.35 })
  return { el, build, light, isLit: () => lit !== null }
}

// rows of `table` light their resource or kind on the map while the pointer or focus is on them
function linkTable(table, key, light) {
  const targetOf = (node) => {
    const tr = node.closest?.(`tbody tr[data-${key}]`)
    return tr ? { [key]: Number(tr.dataset[key]) } : null
  }
  table.addEventListener('pointerover', (event) => {
    const target = targetOf(event.target)
    if (target) light(target)
  })
  table.addEventListener('pointerleave', (event) => event.pointerType !== 'touch' && light(null))
  table.addEventListener('focusin', (event) => light(targetOf(event.target)))
  table.addEventListener('focusout', () => light(null))
}

export function mount(el) {
  el.append(sectionHead({ index: '07', name: 'GPU memory', detail: '', lede: LEDE }))

  const allocs = allocations()
  const kinds = kindsTable()
  const largest = largestTable(allocs)

  // the tables' rows follow what the map lights: a resource and its kind, or a kind
  const onLight = (target) => {
    const k = target?.r !== undefined ? allocs[target.r].k : target?.k
    for (const tr of kinds.querySelectorAll('tbody tr[data-k]')) {
      tr.classList.toggle('is-current', Number(tr.dataset.k) === k)
    }
    for (const tr of largest.querySelectorAll('tbody tr[data-r]')) {
      tr.classList.toggle('is-current', target?.r !== undefined && Number(tr.dataset.r) === target.r)
    }
  }
  const map = memoryMap(allocs, { onLight })

  const board = h(`
    <div class="term mm-board" data-reveal>
      <div class="term-bar"><span>GPU memory</span><span class="mm-bar-note">as the run ends</span></div>
      <div class="mm-body"><div class="scroll-x mm-kinds-wrap"></div></div>
    </div>`)
  board.querySelector('.mm-kinds-wrap').append(kinds)
  board.querySelector('.mm-body').append(map.el)

  const list = h(`
    <div class="term mm-board" data-reveal>
      <div class="term-bar"><span>largest resources</span><span class="mm-bar-note">by their labels</span></div>
      <div class="mm-body"><div class="scroll-x"></div></div>
    </div>`)
  list.querySelector('.scroll-x').append(largest)

  el.append(board, list)
  map.build()

  linkTable(kinds, 'k', map.light)
  linkTable(largest, 'r', map.light)
  // a tap outside the map and the tables lets go of what a tap lit
  document.addEventListener('pointerdown', (event) => {
    if (event.pointerType !== 'touch' || !map.isLit()) return
    if (![map.el, kinds, largest].some((part) => part.contains(event.target))) map.light(null)
  })

  onReveal(
    kinds,
    () => {
      kinds.querySelectorAll('[data-bytes]').forEach((cell, i) => {
        countBytes(cell, Number(cell.dataset.bytes), { delay: i * 160 })
      })
      kinds.querySelectorAll('[data-count]').forEach((cell, i) => {
        countTo(cell, Number(cell.dataset.count), { duration: 1200, delay: i * 160 })
      })
    },
    { threshold: 0.4 },
  )
  autoReveal(el)
}
