/**
 * Files: what the run saved, each with a button that copies its path, then the run's footer: webgpu-trace's version,
 * the date, the command, which copies too, and the repo.
 */
const REPO = 'https://github.com/marcofugaro/webgpu-trace'
const FILES = DATA.files ?? []

// copies `text`, through the clipboard or a selected textarea, else selects `source` to copy by hand
async function copyText(text, button, source) {
  let done = false
  try {
    await navigator.clipboard.writeText(text)
    done = true
  } catch {
    const area = Object.assign(document.createElement('textarea'), { value: text, readOnly: true })
    area.style.cssText = 'position:fixed;opacity:0'
    document.body.append(area)
    area.select()
    try {
      done = document.execCommand('copy')
    } catch {}
    area.remove()
    button.focus()
  }
  if (!done) getSelection().selectAllChildren(source)
  button.dataset.label ??= button.getAttribute('aria-label')
  button.textContent = done ? 'copied' : '⌘C to copy'
  button.setAttribute('aria-label', button.textContent)
  setTimeout(() => {
    button.textContent = 'copy'
    button.setAttribute('aria-label', button.dataset.label)
  }, 1600)
}

section(
  { id: 'files', title: FILES.length > 0 ? 'Files' : '', detail: FILES.length > 0 ? 'what the run saved' : '' },
  (el) => {
    const copyButton = (what) => `<button type="button" aria-live="polite" aria-label="Copy ${esc(what)}">copy</button>`
    if (FILES.length > 0) {
      el.append(
        h(
          `<ul class="card">${FILES.map(
            (file, i) => `<li data-i="${i}"><b>${esc(file.name)}</b><span>${esc(file.path)}</span>
              ${copyButton(`the ${file.name}'s path`)}
              ${file.about ? `<span class="dim">${esc(file.about)}</span>` : ''}</li>`,
          ).join('')}</ul>`,
        ),
      )
    }
    const date = new Date(DATA.date)
    const when = Number.isNaN(date.getTime())
      ? ''
      : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
    const parts = [
      `${esc(DATA.tool?.name ?? 'webgpu-trace')}${DATA.tool?.version ? ` ${esc(DATA.tool.version)}` : ''}`,
      when && `<time datetime="${esc(DATA.date)}">${esc(when)}</time>`,
      DATA.command && `<span><span data-command>${esc(DATA.command)}</span> ${copyButton('the command')}</span>`,
      `<a href="${REPO}">${REPO.replace('https://', '')}</a>`,
    ]
    el.append(h(`<footer class="faint">${parts.filter(Boolean).join(' · ')}</footer>`))
    el.addEventListener('click', (event) => {
      const button = event.target.closest('button')
      if (!button) return
      const source = button.closest('li')?.children[1] ?? $('[data-command]', el)
      copyText(source.textContent, button, source)
    })
  },
)
