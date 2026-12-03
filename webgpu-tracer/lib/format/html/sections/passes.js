/**
 * Passes: every pass of a frame, longest first: its time, its share of the frame, a bar on the scale the console
 * gives Passes and Effects with the budget marked, its channels, its spill and what holds it back. A row opens on its
 * channels' times, the shaders that ran in it, its units' loads and what holds it back, and its cost heatmap, each
 * linking to its section. A link to a pass opens, lights and scrolls to its row; one hovered anywhere lights.
 */
section(
  { id: 'passes', title: 'Passes', detail: 'every pass of a frame, longest first, and what holds it back' },
  (el) => {
    const { passes, budgetMs, frameMs, terms } = DATA
    if (!passes?.length) return false
    const changes = (DATA.effects ?? []).map((effect) => effect.change).filter(Number.isFinite)
    const top = Math.max(budgetMs * 1.5, ...passes.map((pass) => pass.ms), ...changes)
    const spills = passes.some((pass) => pass.spill > 0)
    const verdicts = passes.some((pass) => pass.bound)
    const columns = 5 + spills + verdicts
    const word = (pass) => {
      const verdict = verdictOf(pass)
      return verdict ? `<span style="color:${KIND_COLORS[pass.bound] ?? 'inherit'}">${esc(verdict.word)}</span>` : ''
    }
    // a shader's key in #shader=: its name, with its stage where another stage shares the name
    const keyOf = (shader) =>
      DATA.shaders.some((other) => other !== shader && other.name === shader.name)
        ? `${shader.name}/${shader.stage}`
        : shader.name

    // "source → target", the target dimmer
    const named = (label) => {
      if (label === terms?.own) return `<span class="dim">${esc(label)}</span>`
      const at = label.indexOf(' → ')
      return at < 0 ? esc(label) : `${esc(label.slice(0, at))} <span class="dim">→ ${esc(label.slice(at + 3))}</span>`
    }
    const channelsOf = (pass) => Object.entries(pass.channels ?? {}).filter(([, ms]) => ms >= 0.005)
    const split = (pass) => {
      const sum = channelsOf(pass).reduce((all, [, ms]) => all + ms, 0)
      return channelsOf(pass)
        .filter(([, ms]) => ms / sum >= 0.01)
        .map(([channel, ms]) => `${channel.toLowerCase()} ${fmt.pct(ms / sum)}`)
        .join(' · ')
    }
    const rows = passes.map((pass, i) => {
      const color = passColor(pass.label)
      const button = `<button type="button" aria-expanded="false" aria-controls="pass-more-${i}">
        <span class="faint">▸</span> <span class="sw" style="--c:${color}"></span> ${named(pass.label)}</button>`
      const cells = [
        `<th scope="row">${button}</th>`,
        `<td class="num"><b>${fmt.ms(pass.ms)}</b></td>`,
        `<td class="num dim">${fmt.pct(pass.ms / frameMs)}</td>`,
        `<td>${bar(pass.ms / top, color, budgetMs / top)}</td>`,
        `<td class="wide dim">${split(pass)}</td>`,
        spills ? `<td class="wide warn">${pass.spill > 0 ? `▲ ${fmt.bytes(pass.spill)}` : ''}</td>` : '',
        verdicts ? `<td class="wide">${word(pass)}</td>` : '',
      ]
      return `<tr data-i="${i}">${cells.join('')}</tr>
        <tr class="more" id="pass-more-${i}" data-i="${i}" hidden><td colspan="${columns}"></td></tr>`
    })
    const mark = `margin-left:calc(${((100 * budgetMs) / top).toFixed(2)}% - 3ch)`
    const card = h(`<div class="card scroll" data-reveal><table>
      <thead><tr>
        <th>pass</th><th class="num">time</th><th class="num">share</th>
        <th class="b"><span style="${mark}">60 fps</span></th><th class="wide">channels</th>
        ${spills ? '<th class="wide">spills</th>' : ''}${verdicts ? '<th class="wide">held back by</th>' : ''}
      </tr></thead>
      <tbody>${rows.join('')}</tbody>
    </table></div>`)
    el.append(card)
    const mains = $$('tbody tr:not(.more)', card)
    const mores = $$('tr.more', card)
    mains.forEach((tr, i) => {
      const verdict = verdictOf(passes[i])
      if (verdicts && verdict) tip(tr.lastElementChild, `<b>${esc(verdict.word)}</b>: ${esc(verdict.text)}`)
    })

    // a row's details, made the first time it opens
    const details = (pass) => {
      const parts = []
      const line = ([name, value, share, color, at]) =>
        `<dt>${esc(name)}</dt><dd class="num">${value}</dd><dd>${bar(share, color, at)}</dd>`
      const lines = (rows) => `<dl>${rows.map(line).join('')}</dl>`
      const sum = channelsOf(pass).reduce((all, [, ms]) => all + ms, 0)
      const channels = channelsOf(pass).map(([name, ms]) => [name, fmt.ms(ms), ms / sum, passColor(pass.label)])
      if (channels.length > 0) parts.push(`<h3 class="dim">channels</h3>${lines(channels)}`)

      const shaders = (DATA.shaders ?? []).filter((shader) => shader.passes?.includes(pass.label))
      if (shaders.length > 0) {
        const items = shaders.map((shader) => {
          const how = terms?.how?.[shader.how]?.[0] ?? ''
          const across =
            shader.passes.length > 1 ? ` <span class="faint">over ${shader.passes.length} passes</span>` : ''
          return `<p>${ref('shader', keyOf(shader), shader.name)} <span class="dim">${esc(shader.stage)}</span>
          <b class="num">${how}${fmt.ms(shader.ms)}</b>${across}</p>`
        })
        parts.push(`<h3 class="dim">shaders</h3>${items.join('')}`)
      }

      const verdict = verdictOf(pass)
      const limits = pass.limits
      const held = []
      if (verdict) held.push(`<p><b>${word(pass)}</b>: <span class="dim">${esc(verdict.text)}</span></p>`)
      const units = (limits?.limiters ?? [])
        .filter((unit) => unit.value >= (terms?.otherShown ?? 10))
        .toSorted((a, b) => b.value - a.value)
        .slice(0, 5)
      const bound = (terms?.bound ?? 50) / 100
      const loads = units.map((unit) => [
        terms?.units?.names?.[unit.name] ?? unit.name,
        fmt.pct(unit.value / 100),
        unit.value / 100,
        KIND_COLORS[terms?.units?.kinds?.[unit.name]] ?? 'var(--faint)',
        bound,
      ])
      if (Number.isFinite(limits?.occupancy)) {
        const target = Math.max(limits.target ?? Number.NaN, limits.occupancy)
        const of = target < (terms?.targetShown ?? 90) ? ` of ${fmt.pct(target / 100)}` : ''
        loads.push(['occupancy', `${fmt.pct(limits.occupancy / 100)}${of}`, limits.occupancy / 100, 'var(--faint)'])
      }
      if (loads.length > 0) held.push(lines(loads))
      const warn = (text) => held.push(`<p class="warn">▲ ${text}</p>`)
      if (pass.spill > 0) warn(`spills ${fmt.bytes(pass.spill)}: ${esc(terms?.spills?.[1])}`)
      if (pass.threads) warn(`${pass.threads} threads a group: ${esc(terms?.threads?.[1])}`)
      if (held.length > 0) {
        held.push('<p class="faint">every unit in <a href="#limits">Limits</a></p>')
        parts.push(`<h3 class="dim">held back by</h3>${held.join('')}`)
      }

      const heatmap = (DATA.heatmaps ?? []).find((map) => map.pass === pass.label)
      const cost = heatmap?.maps.find((map) => map.file === 'cost') ?? heatmap?.maps[0]
      if (cost) {
        const label = `Where on screen ${pass.label} spent its time: its cost heatmap, in Heatmaps`
        parts.push(`<h3 class="dim">${ref('heatmap', pass.label, 'heatmap')}</h3>
        <a class="ref" href="${href('heatmap', pass.label)}"><canvas role="img" aria-label="${esc(label)}"></canvas></a>
        <p class="faint">${esc(cost.about)}, ${esc(cost.low)} to ${esc(cost.high)}</p>`)
      }
      if (parts.length === 0) parts.push('<p class="faint">nothing more was measured of it</p>')
      return { html: `<div>${parts.map((part) => `<div>${part}</div>`).join('')}</div>`, cost }
    }

    // the cost map as Heatmaps shows it at first, unstretched: magma past its black on dark pages, gpudebug's ramp on
    // light ones, as small as the thumbnail shows it
    const shade = (t) => (isDark() ? colormaps.magma(0.1 + 0.9 * t) : colormaps.ramp(t))
    const thumb = async (canvas, map) => {
      const { width, height, values } = await mapPixels(map.src)
      if (!width || !height) return
      const w = Math.min(width, 640)
      const hh = Math.max(1, Math.round((height * w) / width))
      Object.assign(canvas, { width: w, height: hh })
      const draw = () => {
        const table = Array.from({ length: 256 }, (_, value) => shade(value / 255))
        const context = canvas.getContext('2d')
        const image = context.createImageData(w, hh)
        for (let y = 0, o = 0; y < hh; y++) {
          const row = Math.floor((y * height) / hh) * width
          for (let x = 0; x < w; x++, o += 4) {
            const value = values[row + Math.floor((x * width) / w)]
            if (value < 0) continue
            image.data.set(table[value], o)
            image.data[o + 3] = 255
          }
        }
        context.putImageData(image, 0, 0)
      }
      draw()
      on('theme', draw)
    }

    const open = (i, state) => {
      const button = $('button', mains[i])
      const more = mores[i]
      const opened = state ?? button.getAttribute('aria-expanded') !== 'true'
      button.setAttribute('aria-expanded', String(opened))
      button.firstElementChild.textContent = opened ? '▾' : '▸'
      more.hidden = !opened
      if (opened && !more.dataset.made) {
        more.dataset.made = '1'
        const { html, cost } = details(passes[i])
        more.firstElementChild.append(h(html))
        reveal(more)
        const canvas = $('canvas', more)
        if (canvas) thumb(canvas, cost).catch((error) => console.error('The heatmap failed to draw', error))
      }
    }
    mains.forEach((tr, i) => $('button', tr).addEventListener('click', () => open(i)))

    // a row lights as its pass is hovered anywhere, and tells the others when it's hovered
    let sent = null
    const hover = (key) => key !== sent && emit('hover', { kind: 'pass', key: (sent = key) })
    const tbody = $('tbody', card)
    tbody.addEventListener('pointerover', (event) => {
      const i = event.target.closest?.('tr')?.dataset.i
      hover(i === undefined ? null : passes[i].label)
    })
    tbody.addEventListener('pointerleave', () => hover(null))
    on('hover', ({ kind, key }) => {
      if (kind === 'pass') mains.forEach((tr, i) => tr.classList.toggle('on', passes[i].label === key))
    })
    on('select', ({ kind, key }) => {
      const i = kind === 'pass' ? passes.findIndex((pass) => pass.label === key) : -1
      if (i < 0) return
      mains.forEach((tr, j) => tr.classList.toggle('sel', j === i))
      open(i, true)
      // after select() scrolls to the section
      requestAnimationFrame(() => mains[i].scrollIntoView({ block: 'center', behavior: reduced ? 'auto' : 'smooth' }))
    })
  },
)
