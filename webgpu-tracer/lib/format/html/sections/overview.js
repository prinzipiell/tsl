/**
 * The page's header: the page recorded, its size and pixel ratio, when and on which Mac it ran, with which
 * webgpu-trace, the command, copyable, and the screenshot, opening at full size; then the key figures, the frame's
 * GPU time and the fps, and a meter of the GPU time against the 60 fps budget, linking to its section.
 */
section({ id: 'overview' }, (el) => {
  const { page, width, height, ratio, date, machine, tool, command, screenshot } = DATA
  const { budgetMs, frameMs, fps, recordingFps, clockBound } = DATA
  const when = date ? new Date(date).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : ''
  const size = width && height ? `${width} × ${height}${ratio ? `, ${ratio}` : ''}` : ratio
  const mac = [machine?.chip, machine?.os].filter(Boolean).join(' · ')
  const meta = [size, when, mac, tool?.version && `webgpu-trace ${tool.version}`].filter(Boolean)

  // a figure that counts up to `value` once in view, shown with `digits` decimals
  const counted = (value, digits = 0) => `<b data-to="${value}" data-digits="${digits}">${value.toFixed(digits)}</b>`
  // the key figures, each large over what it is
  const figures = []
  const figure = (value, unit, label, foot = '') =>
    figures.push(`<div><span class="big">${value} <small>${unit}</small></span><span class="dim">${label}</span>
      ${foot ? `<span class="faint">${foot}</span>` : ''}</div>`)
  if (Number.isFinite(frameMs)) figure(counted(frameMs, 2), 'ms', 'GPU time a frame')
  if (Number.isFinite(fps)) {
    const recording = Math.abs(recordingFps - fps) > 0.1 * fps ? `${recordingFps.toFixed(0)} while recording` : ''
    const held = clockBound ? '<span class="warn">▲ the GPU below its top clock</span>' : ''
    figure(counted(fps), 'fps', 'frame rate', [recording, held].filter(Boolean).join(', '))
  }
  // the frame's GPU time against the budget, marked, in teal up to it and red past it
  let meter = ''
  if (Number.isFinite(frameMs) && budgetMs > 0) {
    const share = frameMs / budgetMs
    const top = Math.max(frameMs, budgetMs) * 1.1
    const under = Math.min(100, 100 / share).toFixed(1)
    const fill = `linear-gradient(90deg, var(--teal) ${under}%, var(--red) ${under}%)`
    meter = `<a class="meter" href="#gpu-time" data-reveal>${bar(frameMs / top, fill, budgetMs / top)}
      <span class="dim"><b class="${share > 1 ? 'over' : 'ok'}">${fmt.pct(share)}</b> of the 60 fps budget,
      ${fmt.ms(budgetMs)} a frame</span></a>`
  }

  const copyButton = '<button type="button" class="copy">copy</button>'
  const dollar = '<span class="faint" aria-hidden="true">$</span>'
  const SHOT_WIDTH = 400 // the screenshot's width in the header, in CSS pixels
  const shotHeight = width > 0 && height > 0 ? Math.round((SHOT_WIDTH * height) / width) : ''
  const shot = screenshot
    ? `<button type="button" class="shot" aria-label="The page's screenshot: show it at full size">
        <img src="${screenshot}" alt="" width="${SHOT_WIDTH}" height="${shotHeight}"></button>
      <dialog aria-label="The page's screenshot">
        <img src="${screenshot}" alt="The page as the recording started">
        <form method="dialog"><button>close</button></form>
      </dialog>`
    : ''
  el.append(
    h(`<div>
      <h1>${esc(page)}</h1>
      <p class="dim">${meta.map(esc).join(' · ')}</p>
      ${command ? `<p>${dollar} <code>${esc(command)}</code> ${copyButton}</p>` : ''}
      ${figures.length ? `<div class="figs">${figures.join('')}</div>` : ''}${meter}
    </div>`),
    ...(shot ? [h(shot)] : []),
  )

  const copy = $('.copy', el)
  copy?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(command)
      copy.textContent = 'copied'
    } catch {
      // no clipboard, as on some file:// pages: select the command to copy by hand
      getSelection().selectAllChildren($('code', el))
      copy.textContent = 'press ⌘C'
    }
    setTimeout(() => (copy.textContent = 'copy'), 1600)
  })
  const dialog = $('dialog', el)
  $('.shot', el)?.addEventListener('click', () => dialog.showModal())
  // a click on the backdrop, outside the image, closes it
  dialog?.addEventListener('click', (event) => event.target === dialog && dialog.close())

  const figs = $('.figs', el)
  // the meter links to GPU time, which boot() may leave out after this one renders
  queueMicrotask(() => {
    const meterLink = $('.meter', el)
    if (meterLink && !document.getElementById('gpu-time')) meterLink.removeAttribute('href')
  })
  if (figs && !reduced) {
    onReveal(figs, () => {
      const start = performance.now()
      const numbers = $$('[data-to]', figs)
      const step = (now) => {
        const t = Math.min(1, (now - start) / 700)
        for (const number of numbers) {
          number.textContent = (Number(number.dataset.to) * (1 - (1 - t) ** 3)).toFixed(Number(number.dataset.digits))
        }
        if (t < 1) requestAnimationFrame(step)
      }
      requestAnimationFrame(step)
    })
  }
})
