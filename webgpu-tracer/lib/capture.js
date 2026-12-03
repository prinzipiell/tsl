/**
 * One frame of the page's GPU work captured to a Metal .gputrace, which Xcode's Metal Debugger opens, and profiled with
 * gpudebug where it runs: macOS's GPU debugger replays the frame and costs each shader on an Apple GPU from the M3 on.
 * gpudebug works through gputoolsserviced, which runs only in a GUI login session, and needs Developer Mode.
 *
 *   const profiling = await profilingAvailable()
 *   await captureInChild({ page: 'index.html', output: '/tmp/page.gputrace', … }) // capture-page.js's options
 *   const replay = await replayFrame('/tmp/page.gputrace') // where profiling.available
 *   const { shaders, notes } = profileFrame(replay, { passes }) // summarizeTrace's passes give the shaders their time
 *
 * The capture comes from MTLCaptureManager, through a small addon (metal-capture.m) built with Xcode's clang the first
 * time, into `cache`. It runs in a child process, which runs its main run loop as a Mac app does (pumpRunLoop), so the
 * run that times the page never has capture on.
 */
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { INFLUENCES, LIMITERS, OCCUPANCY, OCCUPANCY_TARGET } from './limiters.js'

const SOURCE = fileURLToPath(new URL('./metal-capture.m', import.meta.url))
const CHILD = fileURLToPath(new URL('./capture-page.js', import.meta.url))
// the page deletes the global `process` when it opens: import this module before
const nodeProcess = globalThis.process
const SHADER_SHARE = 0.9 // the costliest shaders that add up to this share of the shaders' GPU time are reported
const MOST_SHADERS = 12
const CLEAN_SAMPLES = 20 // a shader's replay samples with no other shader running that are enough to leave out the rest
const MOST_HEATMAPS = 32 // the render passes with fragment work that get heatmaps, the longest first
const NAMED_DRAWS = 32 // the costliest draws of a heatmap's pass that the draws map's legend names
// the heatmaps saved for each of those passes: gpudebug's names for them, and their files'
const HEATMAPS = {
  cost: 'cost',
  alu: 'alu',
  nonalu: 'non-alu',
  duration: 'latency',
  divergence: 'divergence',
  instr_count: 'instructions',
  overdraw: 'overdraw',
  draw_mapping: 'draws',
}

/**
 * Whether gpudebug can profile shaders here, `{ available, reason }`: an Apple GPU from the M3 on, Developer Mode, and
 * gputoolsserviced in reach. `reason` says what keeps it from running.
 */
export async function profilingAvailable() {
  let chip = ''
  try {
    chip = execFileSync('sysctl', ['-n', 'machdep.cpu.brand_string'], { encoding: 'utf8' })
  } catch {}
  const generation = Number(/\bApple M(\d+)/.exec(chip)?.[1] ?? 0)
  if (generation < 3) {
    return { available: false, reason: "gpudebug profiles shaders on an Apple M3 or later, so this Mac's weren't." }
  }
  if (!developerMode()) {
    const reason =
      "Developer Mode is off for this user, so the shaders weren't profiled: the GPU tools would wait on a password " +
      "dialog a terminal can't show, and stay stuck until it's answered. Turn it on with `sudo DevToolsSecurity " +
      '-enable`, as an admin or a member of _developer.'
    return { available: false, reason }
  }
  // gpudebug tells whether it reaches gputoolsserviced before it reads the trace, so an empty one does
  const folder = mkdtempSync(join(tmpdir(), 'webgpu-trace-'))
  const empty = join(folder, 'empty.gputrace')
  mkdirSync(empty)
  try {
    const check = ['--oneshot', '-q', '-t', empty, '-c', 'status']
    const { error, stdout, stderr } = await attempt('gpudebug', check, 30_000)
    if (error?.code === 'ENOENT') {
      return { available: false, reason: "This macOS has no gpudebug, which comes with macOS 27, to profile shaders." }
    }
    if (error?.code === 'ETIMEDOUT') {
      const reason =
        "gpudebug didn't answer in 30 s, so the shaders weren't profiled: a replay session cut short can hold its " +
        `replayer for hours. To free it, ${RECOVERY}.`
      return { available: false, reason }
    }
    if (error) return { available: false, reason: `gpudebug failed, so no shaders were profiled: ${error.message}.` }
    if (/cannot connect to gputoolsserviced/i.test(stdout + stderr)) {
      const reason =
        "The shaders weren't profiled: gpudebug's service runs only in the Mac's desktop session, not over SSH. Run " +
        'webgpu-trace from a terminal on the desktop to profile them.'
      return { available: false, reason }
    }
    // the empty trace leaves a session that never loads, until its idle timeout, even with --oneshot
    await attempt('gpudebug', ['--terminate', 'all'], 30_000)
    return { available: true, reason: null }
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

/**
 * Runs `program` with `args`, its input closed, as gpudebug needs, and resolves as spawnSync returns: `{ error, stdout,
 * stderr }`, `error` only when it couldn't start, or when it took over `timeout` ms, with the code ETIMEDOUT.
 */
function attempt(program, args, timeout) {
  return new Promise((resolve) => {
    const child = spawn(program, args, { stdio: 'pipe' })
    child.stdin.end()
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (text) => (stdout += text))
    child.stderr.setEncoding('utf8').on('data', (text) => (stderr += text))
    let late = false
    const timer = setTimeout(() => {
      late = true
      child.kill()
    }, timeout)
    child.on('error', (error) => {
      clearTimeout(timer)
      resolve({ error, stdout, stderr })
    })
    child.on('close', () => {
      clearTimeout(timer)
      const error = late ? Object.assign(new Error(`no answer in ${timeout / 1000} s`), { code: 'ETIMEDOUT' }) : null
      resolve({ error, stdout, stderr })
    })
  })
}

/**
 * Whether the GPU tools reach this user's processes without a password: Developer Mode on, and the user an admin or a
 * member of _developer. Otherwise the capture asks for one in a dialog on the Mac's screen, and gputoolsserviced
 * answers no one until it's dismissed.
 */
function developerMode() {
  try {
    const status = execFileSync('/usr/sbin/DevToolsSecurity', ['-status'], { encoding: 'utf8', timeout: 10_000 })
    const groups = execFileSync('id', ['-Gn'], { encoding: 'utf8' }).split(/\s+/)
    return /\benabled\b/.test(status) && (groups.includes('admin') || groups.includes('_developer'))
  } catch {
    return false
  }
}

/**
 * Captures one frame of a page into a .gputrace in a child process, capture-page.js, with Metal capture on there only,
 * and resolves once it has exited. `options` are capture-page.js's; the child may take `timeout` ms for each of
 * loading, settling and capturing.
 */
export function captureInChild(options) {
  return new Promise((resolve, reject) => {
    const child = spawn(nodeProcess.execPath, [CHILD, JSON.stringify(options)], {
      env: { ...nodeProcess.env, MTL_CAPTURE_ENABLED: '1' },
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    let said = ''
    child.stderr.setEncoding('utf8').on('data', (text) => (said += text))
    const timer = setTimeout(() => child.kill('SIGKILL'), 4 * options.timeout)
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      if (code === 0) return resolve()
      const last = said.trim().split('\n').at(-1)
      const late = `its process didn't finish in ${(4 * options.timeout) / 1000} s`
      reject(new Error(signal ? late : last || `exit ${code}`))
    })
  })
}

// The capture addon, built into `cache` once for each version of its source, and loaded once.
let loaded = null
export function addon(cache) {
  if (loaded) return loaded
  const source = readFileSync(SOURCE)
  const built = join(cache, `metal-capture-${createHash('sha256').update(source).digest('hex').slice(0, 12)}.node`)
  if (!existsSync(built)) {
    mkdirSync(cache, { recursive: true })
    const frameworks = ['Metal', 'Foundation', 'CoreFoundation'].flatMap((name) => ['-framework', name])
    const flags = ['-dynamiclib', '-fobjc-arc', '-O2', ...frameworks, '-undefined', 'dynamic_lookup']
    execFileSync('xcrun', ['clang', ...flags, '-o', built, SOURCE], { stdio: ['ignore', 'ignore', 'pipe'] })
  }
  const module = { exports: {} }
  nodeProcess.dlopen(module, built)
  loaded = module.exports
  return loaded
}

/**
 * Runs this process's main run loop every 5 ms, as a Mac app runs it: Metal capture's link to gputoolsserviced goes
 * through it, and a capture-enabled process that never runs it, as Node never does, leaves gputoolsserviced answering
 * no one, gpudebug included, until the Mac restarts. Start it before the first Metal device; returns what stops it.
 */
export function pumpRunLoop(cache) {
  const timer = setInterval(addon(cache).pumpRunLoop, 5)
  return () => clearInterval(timer)
}

/**
 * Captures one of the page's frames to the .gputrace `output`, between two pauses of the page, and leaves it running.
 * MTL_CAPTURE_ENABLED=1 must have been set before the page requested its adapter.
 */
export async function captureFrame(page, output, { cache, timeout = 120_000 }) {
  if (existsSync(output)) throw new Error(`${output} already exists`)
  const { startCapture, stopCapture } = addon(cache)
  await page.pause()
  try {
    startCapture(output)
    // Dawn makes each next command buffer as it submits the last, before the capture started: submitting nothing
    // makes the next one inside it
    for (const device of page.devices) device.queue.submit([])
    // the frame that starts next pauses the page as it ends, and the GPU's work for it with it
    let parked = null
    page.onFrame = () => {
      page.onFrame = null
      parked = page.pause()
    }
    page.resume()
    await page.waitFor(() => parked !== null, { timeout })
    await parked
  } finally {
    page.onFrame = null
    stopCapture()
    page.resume()
  }
}

/**
 * The frame in the .gputrace `trace`, replayed and profiled with gpudebug, which writes the profile into the trace: all
 * that profileFrame needs but the passes' times, read in one session, ended once read. `heatmaps` is the folder for
 * saveHeatmaps', `group` merges a pass label into its row, as summarizeTrace's passes do, and `gpudebug` is the
 * program to run. The replayer loads the frame at once and profiles it once `ready` resolves: the GPU's profiler runs
 * one session at a time, and an Instruments recording holds it until it's saved. A failed replay's error says how to
 * end a session gpudebug kept, as its notes do.
 */
export async function replayFrame(
  trace,
  { heatmaps = null, group = (label) => label, ready = null, gpudebug = 'gpudebug' } = {},
) {
  const call = (args, timeout) => run(gpudebug, args, timeout)
  let replay
  try {
    replay = await replaySession(trace, call, { group, heatmaps, ready })
  } catch (thrown) {
    const note = await endSessions(call)
    if (note && thrown instanceof Error) thrown.message += `. ${note}`
    throw thrown
  }
  const ended = await endSessions(call)
  if (ended) replay.notes.push(ended)
  return replay
}

/**
 * The replayed frame's costliest shaders, every shader, its heatmaps and resources, as `{ shaders, every, heatmaps,
 * resources, notes }`, from replayFrame's `replay`. `shaders` are its costliest, adding up to SHADER_SHARE of their GPU
 * time, at most MOST_SHADERS, from the costliest, and `every` all that took time. Each is `{ name, stage, ms, how,
 * passes, calls, registers, spilled, instructions, executed, limits }`: its pipeline's label, as three.js's or the
 * page's own, its stage, its GPU time in a frame, how it was timed and the passes it ran in (anchorTimes), its draws or
 * dispatches, its temporary registers, the bytes a thread spills and its instructions, as compiled, the instructions it
 * ran in the replay, and what kept it busy there (replayLimits), or null. Pipelines of the same name add up. `passes`
 * are summarizeTrace's, which give the shaders their time, and `group` merges a pass label into its row, as they do.
 * `heatmaps` are saveHeatmaps', and `resources` metalResources'. `notes` say what the profile left out, and how to end
 * a session gpudebug kept.
 */
export function profileFrame(replay, { passes = [], group = (label) => label } = {}) {
  const { encoders, limits, executed } = replay
  const times = anchorTimes(encoders, passes, group)
  const total = [...times.values()].reduce((sum, { ms }) => sum + ms, 0)
  const shaders = replay.shaders
    .map((shader) => {
      const time = times.get(shader.key)
      return { ...shader, ms: time?.ms ?? 0, how: time?.how, passes: time?.passes ?? [] }
    })
    .filter((shader) => shader.ms > 0)
    .sort((a, b) => b.ms - a.ms)
  for (const shader of shaders) {
    shader.limits = limits.get(shader.key) ?? null
    shader.executed = executed.get(shader.key) ?? 0
  }
  // as many of the costliest as could add up to SHADER_SHARE once same-named ones merge
  let sum = 0
  const costliest = shaders.filter((shader) => (sum += shader.ms) - shader.ms < SHADER_SHARE * total).slice(0, 40)
  const reported = mergeShaders(costliest, total)
  const every = mergeShaders(shaders, total, { share: Infinity, most: Infinity })
  let note = replay.unmeasured
  // the replay samples a few of the GPU's cores, and stops its counters short when another process shares the GPU
  const missed = limits.size > 0 ? reported.filter((shader) => !shader.limits).map((shader) => shader.name) : []
  if (missed.length > 0) {
    const one = missed.length === 1
    const names = one ? missed[0] : `${missed.slice(0, -1).join(', ')} and ${missed.at(-1)}`
    note =
      `${names} show${one ? 's' : ''} no limits: gpudebug's replays sampled none of ${one ? 'its' : 'their'} work, ` +
      'as when another process shares the GPU.'
  }
  const { heatmaps, resources } = replay
  return { shaders: reported, every, heatmaps, resources, notes: [note, ...replay.notes].filter(Boolean) }
}

/**
 * replayFrame's replay, from a session it opens and leaves to endSessions: `{ encoders, shaders, limits, executed,
 * heatmaps, resources, unmeasured, notes }`, the replayed encoders (replayedEncoders'), the shaders that ran in them,
 * each `{ node, pipeline, key, calls, name, stage, registers, spilled, instructions }`, what kept each busy and the
 * instructions it ran, by key, the heatmaps and resources, why the limits weren't read, and notes on what else the
 * replay left out.
 */
async function replaySession(trace, call, { group, heatmaps: folder, ready }) {
  const opened = await call(['-t', trace, '--timeout', '900', '-c', 'status'], STEP_MS.open)
  const id = /Session (\d+) created/.exec(opened)?.[1]
  if (!id) throw new Error(`gpudebug opened no session: ${opened.trim().split('\n')[0]}`)
  const session = (commands, timeout = STEP_MS.query) =>
    call(['-s', id, '--json', ...commands.flatMap((command) => ['-c', command])], timeout)
  // the replayer loads the trace in the background
  const loading = Date.now() + STEP_MS.open
  while (/"state"\s*:\s*"loading"/.test(await session(['status']))) {
    if (Date.now() > loading) throw new Error("gpudebug's replayer was still loading the frame")
    await new Promise((resolve) => setTimeout(resolve, LOADING_POLL_MS))
  }
  await ready
  // the GPU's clocks held high, and its passes one at a time: with the default clocks, each pass's time varies by
  // half from run to run, while held high it stays within 1%, a few % from Instruments'. A frame's first profile runs
  // cold, a pass sometimes ten times slower, so a second one is read.
  const profile = 'profile run --gpu-state high --exec serial --embed'
  for (let run = 0; run < 2; run++) {
    const ran = jsonValues(await session([profile], STEP_MS.run)).find((value) => 'success' in value)
    if (!ran?.success) throw new Error(`gpudebug's profile run failed: ${ran?.notification ?? 'no result'}`)
  }
  // a run's profile fills /performance once loaded by its index, the last one listed, as a trace profiled before keeps
  // its earlier ones; `profile load` without one says the profile is loaded and leaves /performance empty
  const plain = (commands) => call(['-s', id, ...commands.flatMap((command) => ['-c', command])], STEP_MS.query)
  const embedded = [...(await plain(['profile list'])).matchAll(/^\s*\[(\d+)\]/gm)].map(([, index]) => Number(index))
  embedded.sort((a, b) => a - b)
  await session([`profile load ${embedded.at(-1) ?? 0}`], STEP_MS.load)
  const encoders = await replayedEncoders(session, plain)
  // the shaders with replayed time, which the passes' times can make costliest
  const replayed = new Set(encoders.flatMap(({ cells }) => cells.filter((cell) => cell.ms > 0).map(keyOfCell)))
  const listed = jsonValues(await session(['go /performance/shaders', 'list --all']))
  const listing = listed.findLast((value) => value.children)
  const shaders = (listing?.children ?? [])
    .map(({ name, values }) => {
      const pipeline = values?.[1]?.value ?? ''
      return { node: name, pipeline, key: keyOfShader(name, pipeline), calls: count(values?.[3]?.value) }
    })
    .filter((shader) => replayed.has(shader.key))
  // their details in one call: a status after each info tells them apart, as an info that fails prints none
  const details = await sections(
    session,
    ['go /performance/shaders', ...shaders.map((shader) => `info ${shader.node} --all`)],
    1,
  )
  shaders.forEach((shader, i) => {
    const info = details[i].findLast((value) => !value.children) ?? {}
    Object.assign(shader, {
      name: shaderName(shader.pipeline),
      stage: String(info.Stage ?? STAGES[shader.node.replace(/\d+$/, '')] ?? ''),
      registers: count(info['Temp registers']),
      spilled: count(info['Spilled bytes']),
      instructions: count(info.Instructions),
    })
  })
  let limits = new Map()
  let executed = new Map()
  let unmeasured = null
  try {
    executed = await executedInstructions(session)
    limits = await replayLimits(session, drawnTogether(encoders))
  } catch (thrown) {
    unmeasured = `gpudebug's replay counters weren't read, so the shaders show no limits: ${thrown.message}.`
  }
  // from the last profile, before the one before it may be loaded
  let heatmaps = []
  let unsaved = null
  if (folder) {
    try {
      heatmaps = await saveHeatmaps(session, encoders, folder, group)
    } catch (thrown) {
      unsaved = `The heatmaps weren't saved: ${thrown.message}.`
    }
  }
  let resources = []
  let unread = null
  try {
    resources = await metalResources(session)
  } catch (thrown) {
    unread = `Metal's sizes of the textures and buffers weren't read: ${thrown.message}.`
  }
  if (!unmeasured) {
    try {
      // a profile's counters can stop short of its last shaders, as when another process shares the GPU: those come
      // from the profile before it
      const missing = shaders.map((shader) => shader.key).filter((key) => !limits.has(key))
      if (missing.length > 0 && embedded.length > 1) {
        await session([`profile load ${embedded.at(-2)}`], STEP_MS.load)
        const earlier = await replayLimits(session, drawnTogether(encoders))
        for (const key of missing) if (earlier.has(key)) limits.set(key, earlier.get(key))
      }
      // and what neither caught, the counters of the passes they ran in
      const left = new Set(missing.filter((key) => !limits.has(key)))
      if (left.size > 0) {
        for (const [key, measured] of await encoderLimits(session, encoders, left)) limits.set(key, measured)
      }
    } catch (thrown) {
      unmeasured = `gpudebug's replay counters weren't read, so the shaders show no limits: ${thrown.message}.`
    }
  }
  const notes = [unsaved, unread].filter(Boolean)
  return { encoders, shaders, limits, executed, heatmaps, resources, unmeasured, notes }
}

// a replayed encoder's cell's key, and a shader's from its node and pipeline: `<pipeline> <stage>`, as `@cps1 compute`
const keyOfCell = ({ pipeline, stage }) => `${pipeline} ${stage}`
const keyOfShader = (node, pipeline) => `${pipelineId(pipeline)} ${STAGES[node.replace(/\d+$/, '')]}`

/**
 * What each of `commands` after the first `skip` printed in a session, in one call, as its JSON values: a status sent
 * after each tells them apart, as a command that fails prints nothing. The skipped ones' values come with the first.
 */
async function sections(session, commands, skip = 0, timeout = STEP_MS.load) {
  const sent = [...commands.slice(0, skip), ...commands.slice(skip).flatMap((command) => [command, 'status'])]
  if (sent.length === skip) return []
  const parts = [[]]
  for (const value of jsonValues(await session(sent, timeout))) {
    if (value.replayer) parts.push([])
    else parts.at(-1).push(value)
  }
  parts.pop()
  if (parts.length !== commands.length - skip) {
    throw new Error(`gpudebug answered ${parts.length} of ${commands.length - skip} commands`)
  }
  return parts
}

/**
 * The textures and buffers the captured frame's device held, as Metal allocated them, each `{ kind, label, bytes,
 * width, height, format, shape }` as memory.js has the page's, with Metal's name for the format: its label without
 * Dawn's prefix, which a texture the capture only has views of loses. A view of a texture it has shares its memory, so
 * it's left out.
 */
async function metalResources(session) {
  const folders = ['/resources/textures', '/resources/buffers']
  const [textures, buffers] = await listAll(session, folders)
  const infos = async (folder, children) =>
    children.length === 0
      ? []
      : jsonValues(
          await session([`go ${folder}`, ...children.map(({ name }) => `info ${name} --all`)], STEP_MS.load),
        ).filter((value) => 'allocatedSize' in value)
  const resources = []
  const counted = new Set()
  for (const info of await infos(folders[0], textures)) {
    if (info.parentTexture || counted.has(info.allocationID)) continue
    counted.add(info.allocationID)
    const [width = 0, height = 1] = String(info.dimensions ?? '').split('x').map(Number)
    resources.push({
      kind: /RenderTarget|ShaderWrite/.test(info.usage ?? '') ? 'render target' : 'texture',
      label: String(info.label ?? '').replace(/^Dawn_Texture(View)?_?/, ''),
      bytes: bytesOf(info.allocatedSize),
      width,
      height,
      format: String(info.pixelFormat ?? ''),
      shape: [info.dimensions, info.pixelFormat].filter(Boolean).join(', '),
    })
  }
  for (const info of await infos(folders[1], buffers)) {
    if (counted.has(info.allocationID)) continue
    counted.add(info.allocationID)
    const label = String(info.label ?? '').replace(/^Dawn_Buffer_?/, '')
    resources.push({ kind: 'buffer', label, bytes: bytesOf(info.allocatedSize), shape: '' })
  }
  return resources.sort((a, b) => b.bytes - a.bytes)
}

// a size gpudebug printed, like `4.06 MiB` or `868 bytes`, in bytes
function bytesOf(text) {
  const [, number, unit] = /([\d.,]+)\s*([KMG]i?B|B|bytes)\b/.exec(String(text ?? '')) ?? []
  if (!number) return 0
  const value = Number(number.includes('.') ? number.replace(/,/g, '') : number.replace(',', '.'))
  return Math.round(value * 1024 ** (/^[KMG]/.test(unit) ? ' KMG'.indexOf(unit[0]) : 0))
}

/**
 * Saves the heatmaps of the replayed frame's render passes with fragment work, the longest first, at most
 * MOST_HEATMAPS: where on screen their fragment shaders spent their time, as `<folder>/<pass>/<map>.png`
 * with HEATMAPS' names. Returns `{ pass, label, folder, files, draws }` for each, from the longest: its label as the
 * Passes rows have it, through `group`, and its own label, its own folder, its maps' files by their names, and its
 * NAMED_DRAWS costliest draws as `{ color, name }`, the draw's `[r, g, b]` in the draws map and its shader's name. Each
 * draw's own map has only its pixels, in that color.
 */
async function saveHeatmaps(session, encoders, folder, group) {
  const msOf = (encoder, stage) =>
    encoder.cells.filter((cell) => !stage || cell.stage === stage).reduce((sum, cell) => sum + cell.ms, 0)
  const passes = encoders
    .filter((encoder) => encoder.name.startsWith('re') && msOf(encoder, 'fragment') > 0)
    .sort((a, b) => msOf(b, 'fragment') - msOf(a, 'fragment'))
    .slice(0, MOST_HEATMAPS)
  if (passes.length === 0) return []
  const scratch = mkdtempSync(join(tmpdir(), 'webgpu-trace-'))
  try {
    const fetched = (encoder, map) => join(scratch, `${encoder.name}-${map}`)
    await session(
      passes.flatMap((encoder) => [
        `go /performance/encoders/${encoder.name}/heatmap/fragment`,
        ...Object.keys(HEATMAPS).map((map) => `fetch ${map} --out ${fetched(encoder, map)}`),
      ]),
      STEP_MS.load,
    )
    // the draws' own maps in a call of their own, as without them only the names are lost; each from the root, so a
    // draw without a map fetches nothing
    const ownMaps = passes.flatMap((encoder) =>
      encoder.draws.slice(0, NAMED_DRAWS).flatMap(({ node }) => [
        'go /',
        `go /performance/encoders/${encoder.name}/commands/${node}/heatmap/fragment`,
        `fetch draw_mapping --out ${fetched(encoder, node)}`,
      ]),
    )
    if (ownMaps.length > 0) await session(ownMaps, STEP_MS.load).catch(() => {})
    const taken = new Set()
    const saved = []
    for (const encoder of passes) {
      const maps = Object.entries(HEATMAPS).filter(([map]) => existsSync(fetched(encoder, map)))
      if (maps.length === 0) continue
      const pass = passOf(encoder.label, group)
      const base = pass.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || encoder.name
      let name = base
      for (let n = 2; taken.has(name); n++) name = `${base}-${n}`
      taken.add(name)
      const own = join(folder, name)
      mkdirSync(own, { recursive: true })
      const files = {}
      for (const [map, file] of maps) {
        files[file] = join(own, `${file}.png`)
        copyFileSync(fetched(encoder, map), files[file])
      }
      const draws = []
      for (const { node, pipeline } of encoder.draws.slice(0, NAMED_DRAWS)) {
        // a fetch cut short can leave a file sharp can't read
        const file = fetched(encoder, node)
        const color = existsSync(file) ? await commonColor(file).catch(() => null) : null
        if (color) draws.push({ color, name: shaderName(pipeline) })
      }
      saved.push({ pass, label: passOf(encoder.label, (part) => part), folder: own, files, draws })
    }
    return saved
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

// The color most opaque pixels of the PNG `file` have, as `[r, g, b]`, or null where none is opaque. sharp loads
// here, not in the capture's child.
async function commonColor(file) {
  const { default: sharp } = await import('sharp')
  const data = await sharp(file).ensureAlpha().raw().toBuffer()
  const counts = new Map()
  for (let p = 0; p < data.length; p += 4) {
    if (!data[p + 3]) continue
    const key = (data[p] << 16) | (data[p + 1] << 8) | data[p + 2]
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  if (counts.size === 0) return null
  const [key] = [...counts].reduce((most, entry) => (entry[1] > most[1] ? entry : most))
  return [key >> 16, (key >> 8) & 255, key & 255]
}

/**
 * What kept each shader busy in the loaded profile's replay, as a Map from `<pipeline> <stage>`, like `@cps1 compute`,
 * to `{ limiters, occupancy, target, influences, shared }`: its LIMITERS as `{ name, value }` from the highest, as
 * trace.js has them for a pass, its OCCUPANCY and OCCUPANCY_TARGET, and its INFLUENCES on that target, the same way,
 * all in %. gpudebug samples the counters over the whole GPU every few µs, and times each
 * shader's intervals in the replay: a shader's values come from the samples taken as it ran alone, when there are
 * CLEAN_SAMPLES of them or all of its samples are, else from all of them, each split among the shaders running.
 * `shared` marks those, and the shaders in `together` (drawnTogether's), whose intervals miss the others running.
 */
async function replayLimits(session, together = new Set()) {
  const folder = mkdtempSync(join(tmpdir(), 'webgpu-trace-'))
  try {
    const listed = jsonValues(await session(['go /performance/timeline/shaders', 'list --all']))
    const shaders = (listed.findLast((value) => value.children)?.children ?? []).map(({ name, values }) => ({
      node: name,
      key: `${pipelineId(values?.[1]?.value)} ${STAGES[name.replace(/\d+$/, '')]}`,
    }))
    if (!shaders.length) throw new Error('its timeline lists no shaders')
    const counters = [...Object.keys(LIMITERS), OCCUPANCY, OCCUPANCY_TARGET, ...Object.keys(INFLUENCES)]
    const file = (name) => join(folder, `${name}.json`)
    await session(
      [
        'go /performance/timeline/shaders',
        ...shaders.map(({ node }) => `fetch ${node} --out ${file(`shader-${node}`)}`),
        ...counters.flatMap((name) => {
          const [group, node] = counterNode(name)
          return [`go /performance/timeline/counters/${group}`, `fetch ${node} --out ${file(`counter-${node}`)}`]
        }),
      ],
      STEP_MS.load,
    )
    const read = (name) => {
      try {
        return JSON.parse(readFileSync(file(name), 'utf8'))
      } catch {
        return null
      }
    }
    const intervals = shaders.flatMap(({ node, key }) =>
      (read(`shader-${node}`)?.intervals ?? []).map(({ begin_ns, end_ns }) => ({ key, start: begin_ns, end: end_ns })),
    )
    const byShader = new Map()
    for (const name of counters) {
      const samples = read(`counter-${counterNode(name)[1]}`)?.samples ?? []
      for (const [key, sum] of sampleSums(intervals, samples)) {
        const shader = byShader.get(key) ?? { values: new Map(), shared: false }
        const alone = sum.aloneCount >= CLEAN_SAMPLES || sum.aloneCount === sum.count
        shader.values.set(name, alone ? sum.alone / sum.aloneCount : sum.all / sum.weight)
        shader.shared ||= !alone || together.has(key)
        byShader.set(key, shader)
      }
    }
    if (!byShader.size) throw new Error('its counters cover none of the shaders')
    // the counters of `names`, by the report's name for each, from the highest
    const ranked = (values, names) =>
      Object.entries(names)
        .filter(([name]) => Number.isFinite(values.get(name)))
        .map(([name, label]) => ({ name: label, value: values.get(name) }))
        .sort((a, b) => b.value - a.value)
    const limits = new Map()
    for (const [key, { values, shared }] of byShader) {
      limits.set(key, {
        limiters: ranked(values, LIMITERS),
        occupancy: values.get(OCCUPANCY) ?? Number.NaN,
        target: values.get(OCCUPANCY_TARGET) ?? Number.NaN,
        influences: ranked(values, INFLUENCES),
        shared,
      })
    }
    return limits
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

/**
 * The render shaders of the replayed `encoders` (replayedEncoders') drawn in a pass beside other pipelines, as
 * `<pipeline> <stage>` keys. Their draws run at once on the GPU's cores, and gpudebug times shaders on a few of them,
 * so a shader's intervals there miss the others. A compute pass runs its dispatches one after another.
 */
function drawnTogether(encoders) {
  const keys = new Set()
  for (const { cells } of encoders) {
    if (new Set(cells.map((cell) => cell.pipeline)).size < 2) continue
    for (const cell of cells) if (cell.stage !== 'compute') keys.add(`${cell.pipeline} ${cell.stage}`)
  }
  return keys
}

// each stage's occupancy among an encoder's counters: its group and its counter
const STAGE_OCCUPANCY = {
  vertex: ['vertex_shader', 'vs_occupancy'],
  fragment: ['fragment_shader', 'fs_occupancy'],
  compute: ['compute_kernel', 'kernel_occupancy'],
}

/**
 * What kept the shaders `keys` busy, from the counters of the replayed `encoders` (replayedEncoders') they ran in,
 * which gpudebug sums over each encoder's whole time, as replayLimits has them: each value averaged by the shader's
 * time in each encoder, `shared` where an encoder ran other pipelines or stages too, as a render pass's vertex and
 * fragment shaders run together, and without influences.
 */
async function encoderLimits(session, encoders, keys) {
  const keyOf = (cell) => `${cell.pipeline} ${cell.stage}`
  const ran = encoders.filter((encoder) => encoder.cells.some((cell) => keys.has(keyOf(cell))))
  if (ran.length === 0) return new Map()
  const groups = ['performance_limiters', ...Object.values(STAGE_OCCUPANCY).map(([group]) => group)]
  const lists = await listAll(
    session,
    ran.flatMap(({ name }) => groups.map((group) => `/performance/encoders/${name}/counters/${group}`)),
  )
  // a counter's value, NaN where gpudebug shows none
  const valueOf = (text) => (String(text ?? '').trim() ? Number(String(text).replace('%', '').replace(',', '.')) : NaN)
  const parts = new Map()
  ran.forEach((encoder, i) => {
    const listed = lists.slice(i * groups.length, (i + 1) * groups.length).flat()
    const counters = new Map(listed.map(({ name, values }) => [name, valueOf(values?.[0]?.value)]))
    const counter = (name) => counters.get(counterNode(name)[1]) ?? Number.NaN
    const limiters = Object.entries(LIMITERS)
      .filter(([name]) => Number.isFinite(counter(name)))
      .map(([name, label]) => ({ name: label, value: counter(name) }))
      .sort((a, b) => b.value - a.value)
    const kinds = (key) => new Set(encoder.cells.map((cell) => cell[key])).size
    const shared = kinds('pipeline') > 1 || kinds('stage') > 1
    for (const cell of encoder.cells) {
      if (!keys.has(keyOf(cell)) || cell.ms <= 0) continue
      const occupancy = counters.get(STAGE_OCCUPANCY[cell.stage]?.[1]) ?? Number.NaN
      const limits = { limiters, occupancy, target: counter(OCCUPANCY_TARGET), influences: [], shared }
      parts.set(keyOf(cell), [...(parts.get(keyOf(cell)) ?? []), { ms: cell.ms, limits }])
    }
  })
  return new Map([...parts].map(([key, measured]) => [key, mergeLimits(measured)]))
}

// the groups of gpudebug's timeline counters that a limiter's name doesn't give
const GROUPS = {
  [OCCUPANCY]: 'occupancy',
  [OCCUPANCY_TARGET]: 'occupancy_manager',
  ...Object.fromEntries(Object.keys(INFLUENCES).map((name) => [name, 'occupancy_target_influences'])),
}

// a counter's group and node in gpudebug's timeline, like f32 and f32_limiter for F32 Limiter
function counterNode(name) {
  const node = name.toLowerCase().replaceAll(' ', '_')
  return [GROUPS[name] ?? node.replace(/_limiter$/, ''), node]
}

/**
 * The instructions each shader ran in the loaded profile's replay, as a Map from `<pipeline> <stage>` to their count:
 * each draw's or dispatch's, split among its stages by their cost.
 */
async function executedInstructions(session) {
  const listed = jsonValues(await session(['go /performance/commands', 'list --all']))
  const names = (listed.findLast((value) => value.children)?.children ?? []).map(({ name }) => name)
  const infos = jsonValues(
    await session(['go /performance/commands', ...names.map((name) => `info ${name} --all`)], STEP_MS.load),
  ).filter((value) => 'Instructions' in value)
  const share = (text) => Number(String(text ?? '').replace('%', '').replace(',', '.')) || 0
  const executed = new Map()
  for (const info of infos) {
    // gpudebug's info names a command's stages as its encoder's columns, like Fragment
    const stages = Object.values(STAGES).filter((stage) => `${stage[0].toUpperCase()}${stage.slice(1)}` in info)
    const shares = stages.map((stage) => share(info[`${stage[0].toUpperCase()}${stage.slice(1)}`]))
    const sum = shares.reduce((all, part) => all + part, 0)
    stages.forEach((stage, i) => {
      const key = `${pipelineId(info.Pipeline)} ${stage}`
      const part = sum > 0 ? shares[i] / sum : 1 / stages.length
      executed.set(key, (executed.get(key) ?? 0) + count(info.Instructions) * part)
    })
  }
  return executed
}

/**
 * Each shader's sums of the counter's `samples`, `{ t, v }` with t in ns, taken as it ran, by its `intervals`,
 * `{ key, start, end }` in ns, as a Map from its key to `{ alone, aloneCount, all, weight, count }`: of the samples
 * taken as it ran alone, and of all of them, each split among the shaders running.
 */
function sampleSums(intervals, samples) {
  const byStart = [...intervals].sort((a, b) => a.start - b.start)
  const sums = new Map()
  let next = 0
  let active = []
  for (const { t, v } of [...samples].sort((a, b) => a.t - b.t)) {
    if (!Number.isFinite(v)) continue
    while (next < byStart.length && byStart[next].start <= t) active.push(byStart[next++])
    active = active.filter((interval) => interval.end > t)
    const keys = new Set(active.map((interval) => interval.key))
    for (const key of keys) {
      const sum = sums.get(key) ?? { alone: 0, aloneCount: 0, all: 0, weight: 0, count: 0 }
      if (keys.size === 1) {
        sum.alone += v
        sum.aloneCount++
      }
      sum.all += v / keys.size
      sum.weight += 1 / keys.size
      sum.count++
      sums.set(key, sum)
    }
  }
  return sums
}

/**
 * The replayed frame's encoders, as `{ name, label, cells }`: gpudebug's name for the encoder, like re0, its label as
 * Metal has it, like `Dawn_ComputePassEncoder_sim pass`, and its replayed time in each stage, split among the pipelines
 * of its commands, as `{ pipeline, stage, ms }`, and its draws, from the costliest, as `{ node, pipeline }`, gpudebug's
 * name for the draw, like draw0, and its pipeline as listed. gpudebug's Cost is a share of the instructions the GPU
 * ran, which a shader of few instructions in a long loop barely registers, so it only splits an encoder's time among
 * its commands, evenly where they have none. `session` and `plain` send commands to the session, with JSON output and without.
 */
async function replayedEncoders(session, plain) {
  // the JSON listing's values come without their columns' names, which the plain listing's header has
  const plainListing = await plain(['go /performance/encoders', 'list --all'])
  const header = plainListing.split('\n').find((line) => /^Name\s/.test(line))
  const columns = (header ?? '').trim().split(/\s{2,}/).slice(1, -1).map((column) => column.toLowerCase())
  const stages = new Set(Object.values(STAGES))
  const listed = jsonValues(await session(['go /performance/encoders', 'list --all']))
  const encoders = listed.findLast((value) => value.children)?.children ?? []
  if (!encoders.length || !columns.some((column) => stages.has(column))) {
    throw new Error("gpudebug's profile has no encoder times")
  }
  const commands = await listAll(
    session,
    encoders.map(({ name }) => `/performance/encoders/${name}/commands`),
  )
  return encoders.map((encoder, i) => {
    const pipelines = commands[i].map(({ values }) => ({
      pipeline: pipelineId(values?.[1]?.value),
      cost: Number(values?.[2]?.value) || 0,
    }))
    const cost = pipelines.reduce((sum, { cost }) => sum + cost, 0)
    const cells = new Map()
    columns.forEach((stage, column) => {
      const ms = stages.has(stage) ? duration(encoder.values?.[column]?.value) : 0
      if (!ms) return
      for (const { pipeline, cost: part } of pipelines) {
        const key = `${pipeline} ${stage}`
        const cell = cells.get(key) ?? { pipeline, stage, ms: 0 }
        cell.ms += ms * (cost > 0 ? part / cost : 1 / pipelines.length)
        cells.set(key, cell)
      }
    })
    const label = String(encoder.values?.[0]?.value ?? '').replace(/^"|"$/g, '')
    const draws = commands[i]
      .filter(({ name }) => /^draw\d+$/.test(name))
      .map(({ name, values }) => ({ node: name, pipeline: String(values?.[1]?.value ?? '') }))
    return { name: encoder.name, label, cells: [...cells.values()], draws }
  })
}

// the GPU channel Instruments times each stage on
const CHANNEL_OF = {
  vertex: 'Vertex',
  object: 'Vertex',
  mesh: 'Vertex',
  fragment: 'Fragment',
  tile: 'Fragment',
  compute: 'Compute',
}
// how a shader was timed, from the most sure
const HOW = ['measured', 'split', 'replay']

/**
 * Each pipeline's GPU time in each stage, as a Map from `<pipeline> <stage>`, like `@cps1 compute`, to `{ ms, how,
 * passes }`, `passes` the labels of the passes it ran in.
 * A replayed encoder whose label names one of Instruments' `passes` (summarizeTrace's, merged by `group`) gets a part
 * of that pass's time: each of the pass's channels goes to the pipelines that ran on it, by their replayed time. `how`
 * is 'measured' for a pipeline that had a channel of a pass to itself, 'split' for one that shared it, and 'replay'
 * for one whose encoder names no pass, which keeps its replayed time.
 */
export function anchorTimes(encoders, passes, group) {
  const rows = new Map(passes.map((pass) => [pass.label, { pass, cells: [] }]))
  // a row of passes Dawn ran in one encoder, `light pass + heavy pass`, also takes each of them, where the capture
  // ran them in encoders of their own; a pass named in more than one row takes none
  const rowsOfPart = new Map()
  for (const row of rows.values()) {
    for (const part of row.pass.label.split(' + ')) rowsOfPart.set(part, [...(rowsOfPart.get(part) ?? []), row])
  }
  const rowOf = (key) => {
    if (rows.has(key)) return rows.get(key)
    const only = (part) => (rowsOfPart.get(part)?.length === 1 ? rowsOfPart.get(part)[0] : null)
    const found = new Set(key.split(' + ').map(only))
    return found.size === 1 && !found.has(null) ? [...found][0] : undefined
  }
  const times = new Map()
  const add = ({ pipeline, stage }, ms, how, pass) => {
    const key = `${pipeline} ${stage}`
    const time = times.get(key) ?? { ms: 0, how: HOW[0], passes: [] }
    time.ms += ms
    if (pass && !time.passes.includes(pass)) time.passes.push(pass)
    if (HOW.indexOf(how) > HOW.indexOf(time.how)) time.how = how
    times.set(key, time)
  }
  for (const { label, cells } of encoders) {
    const pass = passOf(label, group)
    const row = rowOf(pass)
    if (row) row.cells.push(...cells)
    else for (const cell of cells) add(cell, cell.ms, 'replay', pass)
  }
  const keyOf = ({ pipeline, stage }) => `${pipeline} ${stage}`
  const replayed = (cells) => cells.reduce((sum, cell) => sum + cell.ms, 0)
  for (const { pass, cells } of rows.values()) {
    if (!cells.length) continue
    // the pass's channels, scaled to add up to its time, as medians don't add up
    const channels = Object.entries(pass.channels ?? {})
    const sum = channels.reduce((total, [, ms]) => total + ms, 0)
    let left = sum > 0 ? 0 : pass.ms
    for (const [channel, ms] of channels) {
      const real = sum > 0 ? (ms * pass.ms) / sum : 0
      const own = cells.filter((cell) => CHANNEL_OF[cell.stage] === channel)
      if (replayed(own) <= 0) {
        left += real
        continue
      }
      const how = new Set(own.map(keyOf)).size === 1 ? 'measured' : 'split'
      for (const cell of own) add(cell, (real * cell.ms) / replayed(own), how, pass.label)
    }
    // a channel's time that no replayed pipeline ran on goes to all of the pass's, by their replayed time
    if (left > 0 && replayed(cells) > 0) {
      const how = new Set(cells.map(keyOf)).size === 1 ? 'measured' : 'split'
      for (const cell of cells) add(cell, (left * cell.ms) / replayed(cells), how, pass.label)
    }
  }
  return times
}

/**
 * The pass an encoder is, as summarizeTrace's passes name it, by its label: Dawn labels a pass's encoder
 * Dawn_<kind>PassEncoder_<label>, and runs consecutive compute passes in one, their labels joined by ' & '.
 */
function passOf(label, group) {
  const parts = label.split(' & ').map((part) => part.replace(/^Dawn_(Render|Compute)PassEncoder_?/, ''))
  return [...new Set(parts.map(group))].join(' + ')
}

/**
 * The children of each of gpudebug's nodes at `paths`, each listed whole: none for a node without any, or that isn't
 * there. go lists the node it goes to, in part, or says it has none, as a blit encoder without commands does, then list
 * lists all of it, so each path's last listing before the status after it is whole. A go that fails leaves list at the
 * root.
 */
async function listAll(session, paths, timeout = STEP_MS.load) {
  const commands = paths.flatMap((path) => ['go /', `go ${path}`, 'list --all', 'status'])
  const values = jsonValues(await session(commands, timeout))
  const lists = []
  let last = null
  for (const value of values) {
    if (value.replayer) {
      const root = last?.children?.some((child) => child.name === 'api_calls')
      lists.push(last && !root ? last.children : [])
      last = null
    } else if (value.children) last = value
  }
  if (lists.length !== paths.length) throw new Error(`gpudebug listed ${lists.length} of ${paths.length} nodes`)
  return lists
}

// a pipeline's id in gpudebug's listings, like @cps1 in `@cps1 "Dawn_ComputePipeline_spill"`
const pipelineId = (text) => /@[a-z]+\d+/.exec(String(text ?? ''))?.[0] ?? ''

// a time gpudebug printed, like `17.8278 ms` or `71.96µs`, in ms; 0 where there's none
function duration(text) {
  const [, number, unit] = /([\d.,]+)\s*(µs|us|ms|s)\b/.exec(String(text ?? '')) ?? []
  if (!number) return 0
  // a decimal comma where the locale has one, and no grouping
  const value = Number(number.includes('.') ? number.replace(/,/g, '') : number.replace(',', '.'))
  return value * { µs: 1e-3, us: 1e-3, ms: 1, s: 1e3 }[unit]
}

/**
 * Ends every gpudebug session, an earlier run's too, as the Mac replays one at a time and one left over blocks the
 * next. Resolves with null once gpudebug lists none, or with a note on how to end them. A terminated session stays
 * listed for a moment, in an error state, and `--terminate all` can leave one of several running while it says it
 * ended them all, so it's sent again until the list empties, for up to END_MS.
 */
async function endSessions(call) {
  const until = Date.now() + END_MS
  let listed
  do {
    await call(['--terminate', 'all'], STEP_MS.query).catch(() => {})
    await new Promise((resolve) => setTimeout(resolve, 500))
    listed = await call(['--list-sessions'], STEP_MS.query).catch((thrown) => thrown.message)
    if (/^No active sessions\.?$/m.test(listed)) return null
  } while (Date.now() < until)
  // the first session's row, under the list's header
  const lines = listed.trim().split('\n')
  const said = (/^ID\s/.test(lines[0]) ? lines[1] : lines[0])?.replace(/\s+/g, ' ') ?? ''
  return `gpudebug may still hold a replay session, which blocks the next profile ("${said}"): ${RECOVERY}.`
}

// how long a terminated session may stay listed
const END_MS = 10_000

// How long each of gpudebug's steps may take: a hung one fails the profile, not the run.
const STEP_MS = { open: 60_000, run: 300_000, load: 120_000, query: 30_000 }
// how often the replayer's state is asked while it loads the trace
const LOADING_POLL_MS = 250
// what frees gpudebug's replayer from a session that outlives its run
const RECOVERY = 'run `gpudebug --terminate all`, then `pkill -9 -f GPUToolsReplayService`'

/**
 * Runs gpudebug, `program`, with `args` and resolves with what it printed, or rejects after `timeout` ms. Its input is
 * a pipe, closed at once: with one left open, or /dev/null, gpudebug waits for commands there.
 */
function run(program, args, timeout) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { stdio: 'pipe' })
    child.stdin.end()
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (text) => (stdout += text))
    child.stderr.setEncoding('utf8').on('data', (text) => (stderr += text))
    const timer = setTimeout(() => child.kill(), timeout)
    const fail = (said) => reject(new Error(`gpudebug's ${args.at(-1)} failed: ${said}`))
    child.on('error', (error) => {
      clearTimeout(timer)
      fail(error.message)
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      if (code === 0) return resolve(stdout)
      const said = (stdout || stderr).trim().split('\n')[0]
      fail(signal ? `no answer in ${timeout / 1000} s` : said || `exit ${code}`)
    })
  })
}

// the stages gpudebug's shader names start with
const STAGES = { vert: 'vertex', frag: 'fragment', comp: 'compute', mesh: 'mesh', obj: 'object', tile: 'tile' }

// a whole number gpudebug printed, with its digits grouped by the locale or not
const count = (text) => Number(String(text ?? '0').replace(/\D/g, '') || 0)

/**
 * Each JSON value gpudebug printed, in order: its lists take a line each, its details several, and its errors are
 * plain text, left out.
 */
function jsonValues(text) {
  const values = []
  let depth = 0
  let start = 0
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (quoted) {
      if (char === '\\') i++
      else if (char === '"') quoted = false
    } else if (char === '"' && depth > 0) quoted = true
    else if (char === '{' || char === '[') {
      if (depth++ === 0) start = i
    } else if ((char === '}' || char === ']') && depth > 0 && --depth === 0) {
      try {
        values.push(JSON.parse(text.slice(start, i + 1)))
      } catch {}
    }
  }
  return values
}

/**
 * A shader's name from its pipeline as gpudebug lists it, `@rps24 "Dawn_RenderPipeline_<label> (2)"`: the page's
 * label, three.js's material or compute node from its own labels, or the pipeline's kind and number without one.
 */
function shaderName(pipeline) {
  const label = /"(.*)"/.exec(pipeline)?.[1] ?? ''
  const name = label
    .replace(/ \(\d+\)$/, '')
    .replace(/^Dawn_(Render|Compute)Pipeline_?/, '')
    // three.js labels its pipelines renderPipeline_<material>_<id> and computePipeline_compute_<node>
    .replace(/^renderPipeline_(.+)_\d+$/, '$1')
    .replace(/^computePipeline_compute_(.+)$/, '$1')
  if (name) return name
  const [, kind, number] = /@(rps|cps)(\d+)/.exec(pipeline) ?? []
  return kind ? `${kind === 'rps' ? 'render' : 'compute'} pipeline ${number}` : pipeline
}

/**
 * Shaders of the same name and stage as one, from the costliest, as many as add up to `share` of `total` ms: their
 * times, calls and executed instructions add up, their passes join, and their limits average by their times.
 */
function mergeShaders(shaders, total, { share = SHADER_SHARE, most = MOST_SHADERS } = {}) {
  const merged = new Map()
  for (const shader of shaders) {
    const key = `${shader.name}\0${shader.stage}`
    const other = merged.get(key)
    if (!other) merged.set(key, { ...shader, parts: [shader] })
    else {
      other.ms += shader.ms
      other.calls += shader.calls
      other.executed += shader.executed
      other.parts.push(shader)
      other.passes = [...new Set([...other.passes, ...shader.passes])]
      if (HOW.indexOf(shader.how) > HOW.indexOf(other.how)) other.how = shader.how
      for (const field of ['registers', 'spilled', 'instructions']) other[field] = Math.max(other[field], shader[field])
    }
  }
  const sorted = [...merged.values()].sort((a, b) => b.ms - a.ms)
  let sum = 0
  return sorted
    .filter((shader) => (sum += shader.ms) - shader.ms < share * total)
    .slice(0, most)
    .map(({ name, stage, ms, how, passes, calls, registers, spilled, instructions, executed, parts }) => ({
      name,
      stage,
      ms,
      how,
      passes,
      calls,
      registers,
      spilled,
      instructions,
      executed: Math.round(executed),
      limits: mergeLimits(parts),
    }))
}

// the limits of `parts`, shaders merged into one, each value weighted by its shader's time
function mergeLimits(parts) {
  const measured = parts.filter((part) => part.limits)
  if (measured.length <= 1) return measured[0]?.limits ?? null
  const mean = (valueOf) => {
    const known = measured.filter((part) => Number.isFinite(valueOf(part.limits)))
    const weight = known.reduce((sum, part) => sum + part.ms, 0)
    return weight > 0 ? known.reduce((sum, part) => sum + part.ms * valueOf(part.limits), 0) / weight : Number.NaN
  }
  // a list of `{ name, value }` the parts have, each value averaged, from the highest
  const meanOf = (list) =>
    [...new Set(measured.flatMap((part) => part.limits[list].map((item) => item.name)))]
      .map((name) => ({ name, value: mean((limits) => limits[list].find((item) => item.name === name)?.value) }))
      .sort((a, b) => b.value - a.value)
  return {
    limiters: meanOf('limiters'),
    occupancy: mean((limits) => limits.occupancy),
    target: mean((limits) => limits.target),
    influences: meanOf('influences'),
    shared: measured.some((part) => part.limits.shared),
  }
}
