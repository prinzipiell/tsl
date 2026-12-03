/**
 * Notes: the run's warnings and notes, then the page's errors and warnings as a browser would log them, each kind
 * tinted as the console tints it, a message's first line in full and the rest dimmed.
 */
const ISSUE_TINTS = { exception: 'over', crash: 'over', console: 'over', warning: 'warn', network: 'warn' }
const RUN_NOTES = [DATA.warnings?.length > 0 && 'warnings', DATA.notes?.length > 0 && 'notes'].filter(Boolean)
const MESSAGES_DETAIL = [
  RUN_NOTES.length > 0 && `the run's ${RUN_NOTES.join(' and ')}`,
  DATA.issues?.length > 0 && "the page's errors and warnings, as a browser would log them",
].filter(Boolean)

section({ id: 'messages', title: 'Notes', detail: MESSAGES_DETAIL.join(', then ') }, (el) => {
  const { warnings = [], notes = [], issues = [] } = DATA
  const item = (mark, text, tint) => `<li><span class="${tint}">${mark}</span><span>${text}</span></li>`
  const lines = (text) => {
    const [first, ...rest] = text.split('\n')
    const more = rest.map((line) => line.trim()).filter(Boolean)
    return `${esc(first)}${more.length > 0 ? `<span class="dim">\n${esc(more.join('\n'))}</span>` : ''}`
  }
  const groups = [
    ['<h3 class="warn">Warnings</h3>', warnings.map((text) => item('▲', esc(text), 'warn'))],
    ['<h3>Notes</h3>', notes.map((text) => item('•', esc(text), 'dim'))],
    [
      '<h3>From the page</h3>',
      issues.map(({ kind, text }) => item(esc(kind), lines(text), ISSUE_TINTS[kind] ?? 'dim')),
    ],
  ].filter(([, items]) => items.length > 0)
  if (groups.length === 0) return false
  // headed only where there's more than one
  const html = groups.map(([head, items], i) => {
    const wide = i === groups.length - 1 && issues.length > 0 ? ' style="--k:9ch"' : ''
    return `${groups.length > 1 ? head : ''}<ul${wide}>${items.join('')}</ul>`
  })
  el.append(h(`<div class="card">${html.join('')}</div>`))
})
