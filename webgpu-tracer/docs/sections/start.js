/**
 * 08 Get started: what webgpu-trace needs, the commands that run it, the agent skill, how a page names its effects,
 * and every flag, the table filling a row at a time as each flag's name decodes.
 */
import { esc, onReveal, scramble, sectionHead, sleep } from '../fx.js'
import { flags, repo } from '../data.js'

const USAGE = [
  ["in your project's folder, with the page's path", 'npx webgpu-trace index.html'],
  ['past a "Start" button', 'npx webgpu-trace examples/physics.html --click=Start'],
  ['switch an effect from its GUI checkbox', 'npx webgpu-trace examples/sky.html --toggle=Bloom/Enabled'],
  ['cost the visibility of three.js objects', 'npx webgpu-trace index.html --hide=Trees,Water'],
]

const SNIPPET = `export const effects = {
  Bloom: (enabled) => {
    params.bloom = enabled
    buildPostProcessing()
  },
  'Ambient Occlusion': (enabled) => {
    params.ao = enabled
    buildPostProcessing()
  },
}`

const APP_STORE = 'https://apps.apple.com/app/xcode/id497799835'

export function mount(el) {
  el.append(
    sectionHead({
      index: '08',
      name: 'Get started',
      detail: 'what it needs, how to run it, and the flags it takes',
      lede:
        "One command in your project's folder, with the page's path. No dev server needed: it records a trace " +
        'with Instruments and prints the report right in your terminal.',
    }),
  )

  const body = document.createElement('div')
  body.className = 'start-body'
  body.innerHTML = `
    <div class="start-grid">
      <div class="start-req panel corners" data-reveal>
        <h3 class="start-h"><span class="start-slash" aria-hidden="true">//</span> Requirements</h3>
        <ul class="start-checks">
          <li style="--i:0">
            <span class="start-tick" aria-hidden="true">✔</span>
            <div>
              <strong>macOS</strong> with <strong>Xcode</strong>, for Instruments' <code>xctrace</code>.
              <span class="dim">Install it from the <a href="${APP_STORE}">App Store</a>, then open it once to accept
              its license.</span>
            </div>
          </li>
          <li style="--i:1">
            <span class="start-tick" aria-hidden="true">✔</span>
            <div><strong>Node.js</strong> 22.15 or newer.</div>
          </li>
          <li class="start-opt" style="--i:2">
            <span class="start-tick" aria-hidden="true">◆</span>
            <div>
              <span class="start-tag">to profile shaders</span> An <strong>M3</strong> or later,
              <strong>macOS 27</strong>, <strong>Developer Mode</strong> and a terminal in a GUI login session.
              <span class="dim"><code>sudo DevToolsSecurity -enable</code> turns Developer Mode on. Without them, the
              report's notes say why its shaders weren't profiled.</span>
            </div>
          </li>
        </ul>
      </div>

      <div class="start-usage" data-reveal style="--reveal-delay:0.08s">
        <h3 class="start-h"><span class="start-slash" aria-hidden="true">//</span> Usage</h3>
        <div class="term">
          <div class="term-bar">~/my-scene — zsh</div>
          <div class="start-cmds">
            ${USAGE.map(([comment, command], i) => commandBlock(command, comment, i * 0.42 + 0.3)).join('')}
          </div>
        </div>
      </div>
    </div>

    <div class="start-skill panel" data-reveal>
      <div class="start-skill-text">
        <h3 class="start-h"><span class="start-slash" aria-hidden="true">//</span> Agent skill</h3>
        <p class="dim">Give your coding agent the skill to run webgpu-trace and act on its report.</p>
      </div>
      <div class="start-skill-cmd term">${commandBlock(`npx skills add ${repo}`, '', 0.2)}</div>
    </div>

    <div class="start-effects">
      <div class="start-effects-text" data-reveal>
        <h3 class="start-h"><span class="start-slash" aria-hidden="true">//</span> Effects to cost</h3>
        <p>
          It switches each effect off and on while it records, and reports what each one costs. Name them one of
          three ways:
        </p>
        <ol class="start-ways">
          <li>
            <span class="start-way-no" aria-hidden="true">1</span>
            <div>
              Export <code>effects</code> from the page's module script: a switch for each effect the demo starts
              with on. <span class="dim">A Vite build drops the export, so use <code>--toggle</code> on a build.</span>
            </div>
          </li>
          <li>
            <span class="start-way-no" aria-hidden="true">2</span>
            <div>
              <code>--toggle=Bloom</code> clicks the page's checkbox labelled “Bloom”, from lil-gui or any HTML.
              <span class="dim"><code>--toggle=Bloom/Enabled</code> picks the “Enabled” checkbox in the “Bloom”
              folder.</span>
            </div>
          </li>
          <li>
            <span class="start-way-no" aria-hidden="true">3</span>
            <div><code>--hide=Trees,Water</code> costs the visibility of the three.js objects with those names.</div>
          </li>
        </ol>
      </div>
      <figure class="start-code term" data-reveal style="--reveal-delay:0.08s">
        <figcaption class="term-bar"><span>main.js</span>${copyButton(SNIPPET, 'Copy the effects export')}</figcaption>
        <pre class="start-pre"><code>${highlight(SNIPPET)
          .split('\n')
          .map(
            (line, i) =>
              `<span class="start-code-line" style="--i:${i}">` +
              `<span class="start-ln" aria-hidden="true">${i + 1}</span>${line}</span>`,
          )
          .join('')}</code></pre>
      </figure>
    </div>

    <div class="start-flags" data-reveal>
      <h3 class="start-h"><span class="start-slash" aria-hidden="true">//</span> Flags</h3>
      <div class="scroll-x">
        <table class="tt start-table">
          <thead>
            <tr><th scope="col">flag</th><th scope="col">default</th><th scope="col">what it does</th></tr>
          </thead>
          <tbody>
            ${flags
              .map(
                ([flag, fallback, what]) => `
              <tr>
                <th scope="row"><code class="start-flag">${esc(flag)}</code></th>
                <td class="start-default" data-label="default">
                  ${fallback ? esc(fallback) : '<span class="faint">—</span>'}
                </td>
                <td class="start-what">${codeFlags(what)}</td>
              </tr>`,
              )
              .join('')}
          </tbody>
        </table>
      </div>
      <p class="start-help faint"><code>--help</code> lists them in the terminal.</p>
    </div>

    <ul class="start-notes" data-reveal>
      <li>
        <span class="start-note" aria-hidden="true">›</span>
        <div>
          <strong>Sharing the GPU</strong>
          <span class="dim">Two runs timing the GPU at once would slow each other down, so a run waits on a lock
          while another uses the GPU, and says which job it's waiting for.</span>
        </div>
      </li>
      <li>
        <span class="start-note" aria-hidden="true">›</span>
        <div>
          <strong>Captures</strong>
          <span class="dim">Beside the trace, each run saves a <code>.gputrace</code> of one frame for Xcode's Metal
          Debugger, a Chrome trace for DevTools or Perfetto, the page's screenshot and its heatmaps.</span>
        </div>
      </li>
    </ul>
    <p class="start-sr start-live" role="status" aria-live="polite"></p>`
  el.append(body)

  wireCopy(el)

  // the flags fill in a row at a time, each name decoding as its row lands
  const table = body.querySelector('.start-table')
  onReveal(
    table,
    async () => {
      for (const row of table.querySelectorAll('tbody tr')) {
        row.classList.add('is-in')
        const name = row.querySelector('.start-flag')
        scramble(name, name.textContent, { duration: 480 })
        await sleep(85)
      }
    },
    { threshold: 0.1 },
  )
}

// a prompt line to type out and copy, under its comment
function commandBlock(command, comment, delay) {
  return `
    <div class="start-cmd">
      ${comment ? `<div class="start-comment"># ${esc(comment)}</div>` : ''}
      <div class="start-line">
        <span class="sign" aria-hidden="true">$</span>
        <code class="start-typed" style="--n:${command.length};--d:${delay}s">${esc(command)}</code>
        ${copyButton(command, `Copy the command ${command}`)}
      </div>
    </div>`
}

const copyButton = (text, label) =>
  `<button class="start-copy" type="button" data-copy="${esc(text)}" aria-label="${esc(label)}">copy</button>`

// a flag's description with the flags it names set as code
const codeFlags = (text) => esc(text).replace(/(--[a-z][a-z-]*)/g, '<code>$1</code>')

// a light highlight of the effects snippet: keywords, keys, strings, calls, parameters, punctuation
const TOKEN = /('(?:[^'\\]|\\.)*')|([A-Za-z_$][\w$]*)|(=>|[{}()[\],.:=])/g
const KEYWORDS = new Set(['export', 'const', 'let', 'return', 'true', 'false'])

function highlight(code) {
  const params = new Set()
  let html = ''
  let last = 0
  for (const match of code.matchAll(TOKEN)) {
    const [text, string, word] = match
    html += esc(code.slice(last, match.index))
    last = match.index + text.length
    const before = code.slice(0, match.index).trimEnd()
    const after = code.slice(last).trimStart()
    let kind = 'punct'
    if (string) kind = after.startsWith(':') ? 'key' : 'str'
    else if (word && KEYWORDS.has(word)) kind = 'kw'
    else if (word && before.endsWith('const')) kind = 'def'
    else if (word && after.startsWith('(')) kind = 'fn'
    else if (word && after.startsWith(':')) kind = 'key'
    else if (word && (before.endsWith('(') || params.has(word))) kind = 'param'
    else if (word && before.endsWith('.')) kind = 'prop'
    else if (word) kind = 'id'
    if (kind === 'param') params.add(word)
    html += `<span class="start-${kind}">${esc(text)}</span>`
  }
  return html + esc(code.slice(last))
}

// copy buttons copy their text, say so for a moment, and tell screen readers
function wireCopy(el) {
  const live = el.querySelector('.start-live')
  const timers = new WeakMap()
  el.addEventListener('click', async (event) => {
    const button = event.target.closest('.start-copy')
    if (!button) return
    const ok = await copyText(button.dataset.copy)
    button.textContent = ok ? 'copied' : 'failed'
    button.classList.toggle('is-copied', ok)
    live.textContent = ok ? 'Copied to the clipboard' : 'Copying failed: select the text to copy it'
    clearTimeout(timers.get(button))
    timers.set(
      button,
      setTimeout(() => {
        button.textContent = 'copy'
        button.classList.remove('is-copied')
        live.textContent = ''
      }, 1800),
    )
  })
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const area = Object.assign(document.createElement('textarea'), { value: text })
    area.setAttribute('readonly', '')
    area.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none'
    document.body.append(area)
    area.select()
    let ok = false
    try {
      ok = document.execCommand('copy')
    } catch {}
    area.remove()
    return ok
  }
}
