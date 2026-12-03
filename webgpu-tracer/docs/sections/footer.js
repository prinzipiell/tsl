/**
 * The footer: an ASCII rule that draws out from the mark, what the tool is for, the license and repo, and a last
 * prompt left blinking.
 */
import { esc, onReveal } from '../fx.js'
import { repo } from '../data.js'

export function mount(el) {
  const rule = '─'.repeat(160)
  el.innerHTML = `
    <div class="footer-inner">
      <div class="footer-rule" aria-hidden="true">
        <span class="footer-line footer-line-l">${rule}</span>
        <span class="footer-mark">
          <span class="footer-prompt">&gt;_</span> <span class="footer-name">webgpu-trace</span>
        </span>
        <span class="footer-line footer-line-r">${rule}</span>
      </div>
      <p class="footer-tag">For three.js and WebGPU scenes, on Apple silicon.</p>
      <p class="footer-meta">
        <span>MIT license</span>
        <span class="footer-dot" aria-hidden="true">·</span>
        <a href="${esc(repo)}">${esc(repo.replace(/^https:\/\//, ''))}</a>
        <span class="footer-dot" aria-hidden="true">·</span>
        <a href="#intro">back to the top <span aria-hidden="true">↑</span></a>
      </p>
      <p class="footer-note">The numbers on this page come from a made-up demo run, shaped like a real report.</p>
      <p class="footer-shell" aria-hidden="true"><span class="footer-exit">exit 0</span>
<span class="dim">~</span> <span class="sign">$</span> <span class="cursor">█</span></p>
    </div>`
  onReveal(el, () => {}, { threshold: 0.3 })
}
