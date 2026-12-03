/**
 * The effects to switch off and on, each `{ name, on, set }`: those the page's module scripts export as `effects`,
 * its checkboxes, and its three.js objects.
 *
 *   const toggles = [...exportedEffects(page.modules), findCheckbox('Bloom/Enabled'), findObjects('Trees', scenes)]
 */

/**
 * The effects the page's module scripts export, each a switch for an effect the page starts with on:
 *
 *   export const effects = {
 *     Bloom: (enabled) => { bloomPass.enabled = enabled },
 *   }
 */
export function exportedEffects(modules) {
  const effects = []
  for (const module of modules) {
    for (const [name, set] of Object.entries(module.effects ?? {})) {
      if (typeof set !== 'function') throw new Error(`effects["${name}"] isn't a function: (enabled) => { … }`)
      if (effects.some((effect) => effect.name === name)) throw new Error(`two module scripts export "${name}"`)
      effects.push({ name, on: true, set })
    }
  }
  return effects
}

const FIELDS = 'input, select, textarea'
const CONTROLS = `${FIELDS}, button`
const textOf = (element) => element?.textContent.replace(/\s+/g, ' ').trim() ?? ''

const joined = (elements) => elements.map(textOf).filter(Boolean).join(' ')

// The nearest element around a checkbox with text and no other control, or null.
function rowOf(input) {
  for (let row = input.parentElement; row && row !== document.body; row = row.parentElement) {
    if (row.querySelectorAll(CONTROLS).length > 1) return null
    if (textOf(row)) return row
  }
  return null
}

// A checkbox's label: its ARIA name, its <label>, or else its row's text. Its titles, outermost first, name the groups
// it's in: each enclosing element's first child that holds no control and isn't the label, like a folder's title, a
// <legend>, a <summary> or a heading.
function describe(input) {
  const ids = (input.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean)
  const labelledBy = ids.map((id) => document.getElementById(id)).filter(Boolean)
  const labels = [...(input.labels ?? [])]
  const labelElements = [...labelledBy, ...labels]
  const row = rowOf(input)
  const label = joined(labelledBy) || input.getAttribute('aria-label')?.trim() || joined(labels) || textOf(row)
  const titles = []
  const start = row && textOf(row) === label ? row.parentElement : input.parentElement
  for (let element = start; element && element !== document.body; element = element.parentElement) {
    const first = element.firstElementChild
    const isLabel = labelElements.some((labelElement) => first.contains(labelElement))
    if (isLabel || first.contains(input) || first.matches(FIELDS) || first.querySelector(CONTROLS)) continue
    if (textOf(first)) titles.unshift(textOf(first))
  }
  return { input, label, titles, path: [...titles, label].join('/') }
}

const checkboxes = () =>
  [...document.querySelectorAll('input[type="checkbox"]')].map(describe).filter((checkbox) => checkbox.label)

// Whether `parts` appear in `titles` in order, others between them allowed.
function inOrder(parts, titles) {
  let at = 0
  return parts.every((part) => (at = titles.indexOf(part, at) + 1) > 0)
}

/**
 * An effect from the page's checkbox at `path`: its label, after the titles of the folders or groups it's in if
 * needed ('Bloom/Enabled'). It's switched by a click, as a person would.
 */
export function findCheckbox(path) {
  const parts = path.split('/').map((part) => part.trim())
  const label = parts.pop()
  const matches = checkboxes().filter((checkbox) => checkbox.label === label && inOrder(parts, checkbox.titles))
  if (matches.length !== 1) {
    throw new Error(
      matches.length > 1
        ? `checkbox "${path}" is ambiguous: ${matches.map((checkbox) => checkbox.path).join(', ')}`
        : `no checkbox "${path}" on the page`,
    )
  }
  const { input } = matches[0]
  const set = (enabled) => {
    if (input.checked !== enabled) input.click()
    if (input.checked !== enabled) throw new Error(`checkbox "${path}" stayed ${input.checked ? 'on' : 'off'}`)
  }
  return { name: path, on: input.checked, set }
}

/** An effect from the visibility of the visible objects named `name` in `scenes`. */
export function findObjects(name, scenes) {
  const objects = []
  const names = new Set()
  for (const scene of scenes) {
    scene.traverse((object) => {
      if (object.name) names.add(object.name)
      if (object.name === name && object.visible) objects.push(object)
    })
  }
  if (objects.length === 0) {
    const some = [...names].slice(0, 20).join(', ') + (names.size > 20 ? ', …' : '')
    throw new Error(`no visible object named "${name}"; the scenes have ${some || 'no named objects'}`)
  }
  const set = (visible) => {
    for (const object of objects) object.visible = visible
  }
  return { name, on: true, set }
}

/** Clicks the innermost element that reads `text`, as a click on it bubbles to its button's listener. */
export function clickText(text) {
  const target = [...document.querySelectorAll('body *')].findLast((element) => element.textContent.trim() === text)
  if (!target) throw new Error(`no element reads "${text}" to click`)
  target.click()
}
