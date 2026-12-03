/**
 * Mounts each part of the page from sections/<id>.js into the element with that id, then reveals [data-reveal]
 * elements as they scroll into view. A part that fails is logged and left empty, the others still mount.
 */
import { autoReveal } from './fx.js'

// in page order; sections/<id>.js exports `mount(el)`, which renders into `el` and starts its own motion
const PARTS = [
  'nav',
  'intro',
  'boot',
  'gpu-time',
  'passes',
  'effects',
  'shaders',
  'heatmaps',
  'limits',
  'memory',
  'start',
  'footer',
]

const results = await Promise.allSettled(
  PARTS.map(async (id) => {
    const el = document.getElementById(id)
    const { mount } = await import(`./sections/${id}.js`)
    await mount(el)
  }),
)
results.forEach((result, i) => {
  if (result.status === 'rejected') console.error(`sections/${PARTS[i]}.js failed to mount`, result.reason)
})

autoReveal(document)
