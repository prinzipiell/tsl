/**
 * The report as one HTML page that works offline: html/template.html with html/core.js, html/core.css and the
 * sections' scripts and styles, html/sections/<id>.js and .css, inlined, and the run's data, its screenshot and
 * heatmaps as data URLs among it.
 *
 *   writeFileSync('/tmp/page.html', formatHtml(await reportData(summary, report, run)))
 *
 * Each section's script runs after core.js, in SECTIONS' order: it calls core.js' section() to render, and talks to
 * the others through core.js' events.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { cpus, platform, release, version } from 'node:os'
import { stripVTControlCharacters } from 'node:util'
import sharp from 'sharp'
import { CONTENDED_MS, SKIP_FRAMES } from '../trace.js'
import { heatmapImages } from './heatmaps.js'
import { TERMS, changeOf, matchMetal, verdictOf } from './report.js'

const HTML = new URL('./html/', import.meta.url)
// in page order
export const SECTIONS = [
  'overview',
  'gpu-time',
  'passes',
  'effects',
  'shaders',
  'limits',
  'heatmaps',
  'memory',
  'messages',
  'files',
]
const VERSION = 1 // of the data's shape
const SHOT_QUALITY = 82 // the screenshot's, as a lossy WebP
const text = (value) => stripVTControlCharacters(String(value ?? ''))
const dataUrl = (buffer, type) => `data:${type};base64,${buffer.toString('base64')}`

/**
 * The data the page renders, from the run's `summary`, trace.js', `report`, formatTrace's options with traceEffects'
 * `work`, the screenshot's `shot` file and the page's `issues`, and `run`, `{ page, width, height, ratio, command,
 * files }`: its page, size, pixel ratio as the title names it, the command line, and the files it saved, each
 * `{ name, path, about }`.
 */
export async function reportData(summary, report, run) {
  const { fps = Number.NaN, clockBound = false, limits = null, threads = null, shaders = null } = report
  const { heatmaps = null, memory = null, resources = null, work = null, shot = null, issues = [] } = report
  const passes = summary.passes.map((pass) => {
    const found = limits?.get(pass.label) ?? null
    return { ...pass, limits: found, threads: threads?.get(pass.label) ?? null, ...verdictOf(found) }
  })
  return {
    version: VERSION,
    tool: { name: 'webgpu-trace', version: toolVersion() },
    date: new Date().toISOString(),
    machine: machine(run.gpu),
    ...run,
    budgetMs: 1000 / 60,
    fps: Number.isFinite(fps) ? fps : summary.fps,
    recordingFps: summary.fps,
    clockBound,
    frameMs: summary.frameMs,
    channels: summary.channels,
    frames: summary.frames,
    // the frames left out, as other processes used the GPU for CONTENDED_MS or more in them
    contended: summary.contended,
    contendedMs: CONTENDED_MS,
    recordings: summary.recordings,
    tolerance: summary.tolerance,
    passes,
    effects: summary.effects.map((effect) => ({ ...effect, change: changeOf(effect) })),
    timeline: timelineOf(work, summary.passes),
    shaders: shaders?.map((shader) => ({ ...shader, ...verdictOf(shader.limits) })) ?? [],
    limitsShared: limits?.shared ?? 0,
    heatmaps: await heatmapsOf(heatmaps, summary.passes),
    memory: memoryOf(memory, resources),
    screenshot:
      shot && existsSync(shot)
        ? dataUrl(await sharp(shot).webp({ quality: SHOT_QUALITY }).toBuffer(), 'image/webp')
        : null,
    warnings: report.warnings?.map(text) ?? [],
    notes: report.notes?.map(text) ?? [],
    issues: issues.map((issue) => ({ kind: issue.kind, text: text(issue.text) })),
    terms: TERMS,
  }
}

/**
 * The page for `data`, reportData's: the template with its styles, scripts and data inlined, each script in an element
 * of its own, so one that fails leaves the others: core.js' declarations are the page's globals, and each of
 * `sections`' scripts runs in a block of its own.
 */
export function formatHtml(data, { sections = SECTIONS } = {}) {
  const read = (path) => readFileSync(new URL(path, HTML), 'utf8')
  const optional = (path) => (existsSync(new URL(path, HTML)) ? read(path) : '')
  const styles = [read('core.css'), ...sections.map((id) => optional(`sections/${id}.css`))]
  const script = (code) => `<script>'use strict'\n${code.replace(/<\/(script)/gi, '<\\/$1')}\n</script>`
  const scripts = [
    script(read('core.js')),
    ...sections.map((id) => optional(`sections/${id}.js`) && script(`{ // ${id}\n${optional(`sections/${id}.js`)}\n}`)),
    script('boot()'),
  ]
  // numbers to 6 significant digits, NaN and infinities as null, and nothing that closes the script
  const json = JSON.stringify(data, (key, value) =>
    typeof value === 'number' && !Number.isInteger(value) && Number.isFinite(value)
      ? Number(value.toPrecision(6))
      : value,
  ).replace(/</g, '\\u003c')
  const fills = {
    title: escapeHtml(`${data.page} · webgpu-trace`),
    style: styles.filter(Boolean).join('\n'),
    scripts: scripts.filter(Boolean).join('\n'),
    data: json,
  }
  return read('template.html').replace(
    /<!--\{\{(\w+)\}\}-->|\/\*\{\{(\w+)\}\}\*\/|\{\{(\w+)\}\}/g,
    (_, a, b, c) => fills[a ?? b ?? c] ?? '',
  )
}

const escapeHtml = (value) => String(value).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)

function toolVersion() {
  try {
    return JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version
  } catch {
    return null
  }
}

// the machine the run was on: its chip, or its GPU where the run names it, and its OS
function machine(gpu = null) {
  let os = null
  try {
    if (platform() === 'darwin') {
      os = `macOS ${execFileSync('sw_vers', ['-productVersion'], { encoding: 'utf8' }).trim()}`
    } else {
      os = `${version()} ${release()}`
    }
  } catch {}
  const chip = [gpu, cpus()[0]?.model?.trim()].filter(Boolean).join(' · ')
  return { chip: chip || null, os }
}

/**
 * Each frame of traceEffects' `work`, for the timeline, as `{ passes, blocks, frames, skip }`: the pass labels, `passes`'
 * first, the blocks the frames ran in, `{ name, on, round, warm, initial, recording }`, and each frame as `[block,
 * start, busy, others, ...ms]`: its block's index, its start in ms from the first's, the GPU's busy time in it, other
 * processes' GPU time during it, and each pass's share of the busy time, in ms, in the labels' order; `skip`, the
 * frames after each switch that a block's time leaves out. Null without work.
 */
function timelineOf(work, passes) {
  if (!work?.length) return null
  const labels = passes.map((pass) => pass.label)
  const indexOf = new Map(labels.map((label, i) => [label, i]))
  const blocks = []
  const blockIds = new Map()
  const frames = []
  const origin = work[0].frames[0]?.start ?? 0
  work.forEach((recording, r) => {
    const byFrame = Map.groupBy(recording.intervals, (interval) => interval.frame)
    const others = recording.others.toSorted((a, b) => a.start - b.start)
    recording.frames.forEach((frame, i) => {
      if (!blockIds.has(frame.block)) {
        const { name = null, on = null, round = null, warm = false, initial = null } = frame.block ?? {}
        blockIds.set(frame.block, blocks.length)
        blocks.push({ name, on, round, warm, initial, recording: r })
      }
      const intervals = byFrame.get(i) ?? []
      const busy = unionOf(intervals)
      const shared = others
        .filter((other) => other.end > frame.start && other.start < frame.end)
        .map((other) => ({ start: Math.max(other.start, frame.start), end: Math.min(other.end, frame.end) }))
      const ms = labels.map(() => 0)
      for (const [pass, own] of Map.groupBy(intervals, (interval) => interval.pass)) {
        if (!indexOf.has(pass)) {
          indexOf.set(pass, labels.length)
          labels.push(pass)
          for (const row of frames) row.push(0)
          ms.push(0)
        }
        ms[indexOf.get(pass)] = unionOf(own)
      }
      // the passes' times scaled to add up to the busy time, as they overlap
      const sum = ms.reduce((all, value) => all + value, 0)
      const scale = sum > 0 ? busy / sum : 0
      const round = (ns) => Math.round(ns / 1e3) / 1e3
      const times = ms.map((value) => round(value * scale))
      frames.push([
        blockIds.get(frame.block),
        round(frame.start - origin),
        round(busy),
        round(unionOf(shared)),
        ...times,
      ])
    })
  })
  return { passes: labels, blocks, frames, skip: SKIP_FRAMES }
}

// the time `intervals`, `{ start, end }` in ns, cover
function unionOf(intervals) {
  const sorted = intervals.map(({ start, end }) => [start, end]).sort((a, b) => a[0] - b[0])
  let [total, until] = [0, -Infinity]
  for (const [start, end] of sorted) {
    if (end <= until) continue
    total += end - Math.max(start, until)
    until = end
  }
  return total
}

/**
 * capture.js profileFrame's `heatmaps`, every pass's, with heatmaps.js heatmapImages' maps as data URLs: `{ pass, name,
 * ms, width, height, maps, draws }`, `ms` the pass's time as `passes` have it, `name` the pass's label, or where other
 * heatmaps share it, as a pass's encoders do, its own label, its target short of the pass's name, and its size, each
 * map `{ file, title, about, low, high, dark, low1, high99, flat, src }` and `draws` `{ src, list }`.
 */
async function heatmapsOf(heatmaps, passes) {
  const out = []
  for (const heatmap of heatmaps ?? []) {
    const images = await heatmapImages(heatmap).catch(() => null)
    if (!images) continue
    const { webp: drawsWebp, list } = images.draws ?? {}
    out.push({
      pass: heatmap.pass,
      label: heatmap.label ?? null,
      ms: passes.find((pass) => pass.label === heatmap.pass)?.ms ?? null,
      width: images.width,
      height: images.height,
      maps: images.maps.map(({ webp, ...map }) => ({ ...map, src: dataUrl(webp, 'image/webp') })),
      draws: drawsWebp ? { src: dataUrl(drawsWebp, 'image/webp'), list } : null,
    })
  }
  const taken = new Set()
  for (const heatmap of out) {
    const shared = out.filter((other) => other.pass === heatmap.pass).length > 1
    const own = (heatmap.label || heatmap.pass).replace(` → ${heatmap.pass}.`, ' → ')
    const base = shared ? `${own} · ${heatmap.width}×${heatmap.height}` : heatmap.pass
    let name = base
    for (let n = 2; taken.has(name); n++) name = `${base} (${n})`
    taken.add(name)
    heatmap.name = name
  }
  return out
}

/**
 * memory.js' `memory` and capture.js' Metal `resources`, as `{ resources, metal }`: each resource `{ kind, label,
 * bytes, shape, width, height, format, mips, metal }`, `metal` the bytes of the resource Metal has for it
 * (report.js matchMetal) or null, and `metal` Metal's bytes `{ total, texture, 'render target', buffer }`, each kind's
 * those of the resources the page's matched and the others of the kind Metal's usage gives, or null without them.
 */
function memoryOf(memory, metal) {
  if (!memory?.length) return null
  const matches = matchMetal(memory, metal)
  const resources = memory.map((resource) => ({ ...resource, metal: matches.get(resource)?.bytes ?? null }))
  if (!metal?.length) return { resources, metal: null }
  const kindOf = new Map([...matches].map(([resource, other]) => [other, resource.kind]))
  const sums = { total: 0, texture: 0, 'render target': 0, buffer: 0 }
  for (const other of metal) {
    const kind = kindOf.get(other) ?? other.kind
    sums.total += other.bytes
    if (kind in sums) sums[kind] += other.bytes
  }
  return { resources, metal: sums }
}
