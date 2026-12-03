#!/usr/bin/env node
/**
 * Times a WebGPU page's own frames with Instruments: the GPU's busy time per frame, per pass and per effect.
 *
 *   webgpu-trace index.html
 *   webgpu-trace examples/physics.html --click=Start --size=2880x1580
 *   webgpu-trace examples/sky.html --toggle=Bloom/Enabled --hide=Trees
 *
 * The page is a file of the project in the current directory, which serves `/` as Vite does. It runs on node-webgpu
 * through node-page (lib/node-page): Dawn on the Metal GPU, without a browser, on a clock pinned to 1/60 s per frame,
 * its requestAnimationFrame callbacks making the frames. A three.js WebGPURenderer, from any copy of three, names the
 * passes after its scenes and render targets; other pages' passes go by their WebGPU labels. xctrace records this
 * process while the page runs 45 frames as they are, then each effect off and on, --toggle-rounds times, as fast as
 * the GPU draws them, each cost then given as its share of the frame at 60 fps: those its module scripts export as
 * `effects` (or the --toggle effects and checkboxes), and the --hide objects. Effects not settled within
 * --toggle-tolerance get 2 more rounds, in a second recording, if they would settle them. A last, short
 * recording reads the GPU's performance counters: what keeps each pass busiest. The page's fps comes from its frames
 * just before the recording, which costs CPU time. With --gpu-clock, powermetrics samples the GPU's clock meanwhile,
 * through sudo. Low Power Mode, which lowers the clocks, gets a warning.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, rmSync, statfsSync, statSync, writeFileSync } from 'node:fs'
import { enableCompileCache } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { captureInChild, profileFrame, profilingAvailable, replayFrame } from './lib/capture.js'
import { clickText, exportedEffects, findCheckbox, findObjects } from './lib/effects.js'
import { catchRenderer, labelPasses, passGroup } from './lib/passes.js'
import { clockWarning, gpuClockNote, recordingsNote } from './lib/format/notes.js'
import { previewHeatmap } from './lib/format/heatmaps.js'
import { narrowed, previewImage } from './lib/format/image.js'
import { watchMemory } from './lib/memory.js'
import { HEATMAP_INSET, formatTrace } from './lib/format/report.js'
import { formatChromeTrace } from './lib/format/chrome-trace.js'
import { formatHtml, reportData } from './lib/format/html.js'
import { acquireGpuLock } from './lib/gpu-lock.js'
import { COLUMNS, chalk, heading, item, steps } from './lib/format/style.js'
import { powerMode, startSudo, traceCounters, traceEffects, xctraceAvailable } from './lib/trace.js'
import { installTimer } from './lib/gpu-timer.js'
import { traceEffects as traceTimestamps } from './lib/trace-timestamps.js'

// The page hides the global `process`, and its performance.now() runs on the page's clock.
const nodeProcess = process
// Instruments, Metal capture and gpudebug run on macOS only: elsewhere, Windows and Linux, the passes are timed with
// WebGPU timestamp queries (lib/gpu-timer.js), and the shaders, heatmaps and GPU counters are left out
const MAC = nodeProcess.platform === 'darwin'
const WINDOWS = nodeProcess.platform === 'win32'
const now = performance.now.bind(performance)
const log = console.log
const error = (text) => log(item(chalk.red('✖'), text, { style: chalk.red }))

// each flag, with its value, its default and what it does
const FLAGS = [
  ['settle=s', '3', 'Animation before the recording, and again after --click.'],
  ['click=text', '', 'Clicks the element with that text first, to get past a start screen.'],
  [
    'toggle=name,folder/name',
    'the exported effects',
    'The effects to cost instead: exported ones or checkboxes, by name, or none.',
  ],
  ['toggle-rounds=n', '3', 'Times each effect is switched off and on, in one recording.'],
  ['hide=name,name', '', 'Also costs the visibility of the three.js objects with these names.'],
  [
    'out=file',
    MAC ? '/tmp/<page>-<date>.trace' : join(tmpdir(), '<page>-<date>'),
    MAC
      ? 'The trace document, for Instruments, and beside it the report as a page, as a .html, a Chrome trace, as a .json for DevTools, a frame for Xcode, as a .gputrace, the screenshot, as a .png, and the heatmaps of its shaders, where gpudebug profiles them.'
      : 'Where the captures go, by name: the report as a page, as a .html, a Chrome trace, as a .json for DevTools, and the screenshot, as a .png.',
  ],
  [
    'gpu-clock',
    'off',
    "Measures the GPU's clock with powermetrics, through sudo, which asks for your password once: the report then warns when the clock held the fps back. macOS only.",
  ],
  [
    'size=WxH',
    'a maximized Chrome tab, the main screen less its menu bar, Dock and 110 px of browser UI',
    'The window in CSS pixels.',
  ],
  ['pixel-ratio=n', "the screen's", "The page's devicePixelRatio."],
  ['timeout=s', '120', 'Longest wait for the page to load, or for a block of frames.'],
  [
    'toggle-tolerance=s',
    '0.0005',
    "An effect settles once its cost's 95% interval is within ± this. One that hasn't gets 2 more rounds, in a " +
      'second recording, if they would settle it.',
  ],
  ['logs', 'off', "Shows the page's console output. Its errors and warnings are listed at the end either way."],
  ['help', '', 'Shows this help, as a run without arguments does.'],
]
const USAGE = `webgpu-trace <page.html> [flags], in the page's project`
const flag = (name, fallback) => {
  const hit = nodeProcess.argv.find((arg) => arg.startsWith(`--${name}=`))
  return hit ? hit.slice(name.length + 3) : fallback
}
const fail = (text, usage = false) => {
  error(text)
  if (usage) log(item(chalk.bold('Usage'), `${USAGE} ${chalk.dim('· --help lists the flags')}`))
  nodeProcess.exit(1)
}

function help() {
  const dim = (text) => text.split(' ').map((word) => chalk.dim(word)).join(' ')
  const width = Math.max(...FLAGS.map(([name]) => `--${name}`.length)) + 2
  log()
  log(
    heading(
      'webgpu-trace',
      MAC
        ? "a WebGPU page's GPU time per frame, per pass and per effect, and what limits each pass, from Instruments"
        : "a WebGPU page's GPU time per frame, per pass and per effect, from WebGPU timestamp queries",
    ),
  )
  log()
  log(item(chalk.bold('Usage    '), USAGE))
  log()
  log(item(chalk.bold('Examples '), 'webgpu-trace index.html'))
  log(`${' '.repeat(12)}webgpu-trace examples/physics.html --click=Start`)
  log(`${' '.repeat(12)}webgpu-trace examples/sky.html --toggle=Bloom/Enabled --hide=Trees`)
  log()
  log(chalk.bold('  Flags'))
  for (const [name, fallback, text] of FLAGS) {
    const what = fallback ? `${text} ${dim(`Default: ${fallback}.`)}` : text
    log(item(chalk.cyan(`--${name}`.padEnd(width)), what, { indent: 4 }))
  }
  log()
}

// a mistyped flag stops the run rather than being ignored for minutes
const args = nodeProcess.argv.slice(2)
if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
  help()
  nodeProcess.exit(0)
}
const known = FLAGS.map(([name]) => name.split('=')[0])
const unknown = args.filter((arg) => arg.startsWith('--') && !known.includes(arg.slice(2).split('=')[0]))
const link = args.find((arg) => !arg.startsWith('--'))
if (unknown.length > 0) fail(`Unknown flag ${unknown.join(', ')}`, true)
if (!link) fail('Give the page to time', true)
// progress, with spinners on a terminal, unless the page's console output shares it
const { task, note, end } = steps({ animate: nodeProcess.stdout.isTTY && !args.includes('--logs') })

const expand = (path) => path.replace(/^~(?=$|\/)/, homedir())
const ROOT = nodeProcess.cwd()

// The page's path in ROOT, with its query. Only local files: the page's code runs as Node code, unsandboxed.
if (/^[a-z][a-z\d+.-]*:\/\//i.test(link)) fail(`${link}: give the page's file path in the project, like index.html`)
const QUERY = link.includes('?') ? link.slice(link.indexOf('?')) : ''
const PAGE_FILE = relative(ROOT, resolve(ROOT, expand(link.slice(0, link.length - QUERY.length))))
  .split(sep)
  .join('/')
const PAGE = PAGE_FILE + QUERY
// Vite serves public/ at the root
const isFile = (path) => statSync(join(ROOT, path), { throwIfNoEntry: false })?.isFile() ?? false
if (PAGE_FILE.startsWith('..') || ![PAGE_FILE, join('public', PAGE_FILE)].some(isFile)) {
  fail(`${link}: no such page in ${ROOT}: run it from the page's project`)
}

// By default the page renders like a tab of a maximized Chrome window: the main screen less its menu bar and Dock,
// less 110 px of tabs, toolbar and bookmarks, at the screen's pixel ratio. macOS reports the screen through AppKit.
const CHROME_UI_HEIGHT = 110
function tabOnScreen() {
  try {
    const script =
      'ObjC.import("AppKit"); const screen = $.NSScreen.mainScreen; const { size } = screen.visibleFrame; ' +
      'JSON.stringify([size.width, size.height, screen.backingScaleFactor])'
    const [width, height, pixelRatio] = JSON.parse(
      execFileSync('osascript', ['-l', 'JavaScript', '-e', script], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }),
    )
    return { size: `${Math.floor(width)}x${Math.floor(height) - CHROME_UI_HEIGHT}`, pixelRatio }
  } catch {
    return { size: '1440x790', pixelRatio: 1 }
  }
}
// On Windows, the primary screen's work area less the taskbar, from .NET through PowerShell, and its scale from the
// display's pixels over the logical ones that a process unaware of DPI, like PowerShell here, sees.
function tabOnWindows() {
  try {
    const script =
      'Add-Type -AssemblyName System.Windows.Forms; $s = [System.Windows.Forms.Screen]::PrimaryScreen; ' +
      '$v = Get-CimInstance Win32_VideoController | Where-Object { $_.CurrentHorizontalResolution } | ' +
      'Select-Object -First 1; ' +
      'ConvertTo-Json @($s.WorkingArea.Width, $s.WorkingArea.Height, $s.Bounds.Width, $v.CurrentHorizontalResolution)'
    const [width, height, logical, physical] = JSON.parse(
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 20_000,
      }),
    )
    const pixelRatio = physical && logical ? Math.round((physical / logical) * 100) / 100 : 1
    return { size: `${Math.floor(width)}x${Math.floor(height) - CHROME_UI_HEIGHT}`, pixelRatio }
  } catch {
    return { size: '1440x790', pixelRatio: 1 }
  }
}
const tab = MAC ? tabOnScreen() : WINDOWS ? tabOnWindows() : { size: '1440x790', pixelRatio: 1 }
const [WIDTH, HEIGHT] = flag('size', tab.size).split('x').map(Number)
const PIXEL_RATIO = Number(flag('pixel-ratio', tab.pixelRatio))
// durations are flagged in seconds and kept in ms, rounded clear of float noise
const ms = (name, fallback) => Number((Number(flag(name, fallback)) * 1000).toPrecision(12))
const SETTLE_MS = ms('settle', 3)
// the fewest frames a settle runs, so slow pages still give the fps enough frames
const SETTLE_FRAMES = 30
const TIMEOUT_MS = ms('timeout', 120)
const CLICK = flag('click', null)
const names = (list) =>
  list
    ?.split(',')
    .map((name) => name.trim())
    .filter((name) => name && name !== 'none')
// the exported effects and checkboxes to cost, by name; null costs every exported effect
const TOGGLES = names(flag('toggle', null))
// the three.js objects to hide, by name
const HIDES = names(flag('hide', ''))
// rounds of each effect: TOGGLE_ROUNDS in one recording, then 2 more in a second recording for each effect whose
// cost's 95% interval isn't within ±TOGGLE_TOLERANCE_MS and that 2 more would settle
const TOGGLE_ROUNDS = Number(flag('toggle-rounds', 3))
const MAX_ROUNDS = TOGGLE_ROUNDS + 2
const TOGGLE_TOLERANCE_MS = ms('toggle-tolerance', 0.0005)
// the CPU prepares the next frame while the GPU draws this one, as Chrome does
const FRAMES_IN_FLIGHT = 2
// the page's time advances 1/60 s per frame, so its animation does the same work in every frame
const CLOCK = 'pinned'
const stamp = new Date().toISOString().slice(0, 19).replaceAll(':', '-')
const defaultOut = MAC
  ? `/tmp/${basename(PAGE_FILE, '.html')}-${stamp}.trace`
  : join(tmpdir(), `${basename(PAGE_FILE, '.html')}-${stamp}`)
const OUT = resolve(expand(flag('out', defaultOut)))
// the canvas as the recording starts, beside the trace
const SHOT = OUT.replace(/(\.trace)?$/, '.png')
const valid =
  [WIDTH, HEIGHT, PIXEL_RATIO, TIMEOUT_MS, TOGGLE_ROUNDS, TOGGLE_TOLERANCE_MS].every((value) => value > 0) &&
  SETTLE_MS >= 0
if (!valid) fail("A flag has a value it can't take", true)
if (existsSync(OUT)) fail(`${OUT} already exists`)
// the folder the captures go to, made if it's new
try {
  mkdirSync(dirname(OUT), { recursive: true })
} catch {}

// xctrace saves the trace beside --out and reads it back in the temp folder, and when the disk fills its errors don't
// say so: the least space free on either disk during the run, sampled, names the cause of a failure.
const LOW_SPACE = 2 ** 30
const lowest = { free: Infinity, dir: '' }
const sampleSpace = () => {
  for (const dir of [dirname(OUT), tmpdir()]) {
    try {
      const { bavail, bsize } = statfsSync(dir)
      if (bavail * bsize < lowest.free) Object.assign(lowest, { free: bavail * bsize, dir })
    } catch {}
  }
}
sampleSpace()
setInterval(sampleSpace, 500).unref()
const bytes = (count) =>
  count < 2 ** 30 ? `${(count / 2 ** 20).toFixed(0)} MB` : `${(count / 2 ** 30).toFixed(1)} GB`

if (MAC && !xctraceAvailable()) {
  fail(
    "xctrace can't record here. Install Xcode, select it with `sudo xcode-select -s /Applications/Xcode.app` and " +
      'accept its license with `sudo xcodebuild -license accept`.',
  )
}
log()
// asked for now, as a password prompt minutes into the run would stall it
const GPU_CLOCK = args.includes('--gpu-clock')
if (GPU_CLOCK && !MAC) fail('--gpu-clock samples the GPU with powermetrics, which runs on macOS only')
const SUDO = GPU_CLOCK && startSudo({ log: note })
const GPUTRACE = OUT.replace(/(\.trace)?$/, '.gputrace')
const HEATMAPS = OUT.replace(/(\.trace)?$/, '.heatmaps')
// the recordings' GPU work, for Chrome DevTools' Performance panel
const CHROME_TRACE = OUT.replace(/(\.trace)?$/, '.json')
// the report as a page, which works offline: its screenshot and heatmaps inlined
const HTML = OUT.replace(/(\.trace)?$/, '.html')
if (existsSync(GPUTRACE)) fail(`${GPUTRACE} already exists`)
if (existsSync(CHROME_TRACE)) fail(`${CHROME_TRACE} already exists`)
if (existsSync(HEATMAPS)) fail(`${HEATMAPS} already exists`)
if (existsSync(HTML)) fail(`${HTML} already exists`)
// Metal capture stays out of the timed run: the frame is captured in a process of its own
delete nodeProcess.env.MTL_CAPTURE_ENABLED

// another run of webgpu-trace, or a GPU job that takes the same lock, runs before or after this one, not during it
const LOCK = await acquireGpuLock({ onWait: (what) => task(`Waiting for the GPU, ${what}`) })
if (LOCK.waited > 0) {
  const waited = LOCK.waited < 120 ? `${LOCK.waited} s` : `${Math.round(LOCK.waited / 60)} min`
  note(`Got the GPU after ${waited}`)
}
if (!LOCK.held) note(`Running without the GPU lock: ${LOCK.reason}`)
// a frame captured for Xcode, which gpudebug profiles where it can: where it can't, the notes say why. Checked under
// the lock, as the check ends every gpudebug session. gpudebug may take a while to answer, so the page loads meanwhile.
const PROFILING = (MAC ? profilingAvailable() : Promise.resolve({ available: false, reason: null })).catch((thrown) => ({
  available: false,
  reason: `The shaders weren't profiled: gpudebug couldn't be checked, ${thrown.message}.`,
}))

// The GPU's statistics from ioreg: its load as a percentage, and how many times since the Mac started it split a
// render pass and recovered from a hang or fault. A pass splits when its geometry overflows the tiler's parameter
// buffer: the GPU writes what it has drawn so far to memory and reads it back to go on. ioreg reports the load since
// anyone last read it, so the first read can describe the previous run.
function readGpu() {
  if (!MAC) return { busy: Number.NaN, splits: Number.NaN, recoveries: Number.NaN }
  try {
    const text = execFileSync('ioreg', ['-r', '-d', '1', '-w', '0', '-c', 'IOAccelerator'], { encoding: 'utf8' })
    const number = (name) => Number(text.match(new RegExp(`"${name}"=(\\d+)`))?.[1] ?? Number.NaN)
    return {
      busy: number('Device Utilization %'),
      splits: number('SplitSceneCount'),
      recoveries: number('recoveryCount'),
    }
  } catch {
    return { busy: Number.NaN, splits: Number.NaN, recoveries: Number.NaN }
  }
}
// Another GPU client shares the GPU, and Instruments leaves out the frames it shared: read twice, keep the second.
if (MAC) {
  readGpu()
  await new Promise((resolve) => setTimeout(resolve, 150))
}
const START = readGpu()
const { busy } = START
// Low Power Mode lowers the GPU's and CPU's clocks
const POWER = MAC ? powerMode() : null

// the page's console output stays out of the report, unless --logs; its errors and warnings are listed at the end
if (!args.includes('--logs')) {
  for (const method of ['log', 'info', 'debug', 'table', 'dir', 'group', 'groupCollapsed', 'groupEnd']) {
    console[method] = () => {}
  }
}
const issues = []
// whether the page threw once the recording began: a frame cut short can leave it drawing something else from then on
let recording = false
let thrown = false
const report = (kind, message) => {
  if (recording && (kind === 'exception' || kind === 'crash')) thrown = true
  const text = String(message ?? '').trim()
  if (text && !issues.some((issue) => issue.text === text)) issues.push({ kind, text })
}

// labels reach Metal, and Dawn's timestamps aren't rounded to 65.5 µs
const GPU_FLAGS = [
  'enable-dawn-features=use_user_defined_labels_in_backend,disable_symbol_renaming',
  'disable-dawn-features=timestamp_quantization',
]
// node-page opens the project's pages, and with its module hooks loads their modules from it
const nodePage = (file) => new URL(`./lib/node-page/${file}`, import.meta.url).href
const { CACHE } = await import(nodePage('files.js'))
enableCompileCache(join(CACHE, 'compile'))
const { openPage } = await import(nodePage('index.js'))

// the textures and buffers the page creates, and their sizes
const MEMORY = watchMemory()
// the compute pipelines the page builds, for the threads their kernels' registers allow a threadgroup, where the GPU
// limits them: null elsewhere
let WATCH = null
if (MAC) {
  try {
    WATCH = (await import('./lib/registers.js')).watchPipelines(CACHE)
  } catch {}
}
// elsewhere, the page's passes get timestamp queries: installed before the page requests its adapter
const TIMER = MAC ? null : installTimer()
// every recording's passes, with the pipelines they run
const recorded = []
const label = () => {
  const labels = labelPasses(page, caught.renderer)
  if (WATCH) recorded.push(labels.passes)
  return labels
}

// The page's three.js WebGPURenderer, if any: it names the passes, and its scenes have the --hide objects;
// post-processing's quads aren't scenes.
const scenes = new Set()
const caught = catchRenderer((scene) => {
  if (scene?.isObject3D && !scene.isQuadMesh) scenes.add(scene)
})

const page = await openPage(PAGE, {
  width: WIDTH,
  height: HEIGHT,
  pixelRatio: PIXEL_RATIO,
  clock: CLOCK,
  framesInFlight: FRAMES_IN_FLIGHT,
  report,
  gpuFlags: GPU_FLAGS,
})

// `ms` as people read it: 0.5 s, 90 s, 12 min, 1 h 57 min
const duration = (ms) => {
  if (ms < 120_000) return `${Number((ms / 1000).toPrecision(2))} s`
  const minutes = Math.round(ms / 60_000)
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`
}

// Lets the page animate for `ms`, and at least SETTLE_FRAMES frames. Returns its frames a second over the second
// half, as a browser counts them, or NaN with too few frames.
const animate = async (ms) => {
  task(`Animating the page for ${duration(ms)}`)
  const frames = page.frames
  const starts = []
  page.onFrame = () => starts.push(now())
  await page.wait(ms)
  const deadline = now() + TIMEOUT_MS
  while (page.frames - frames < SETTLE_FRAMES && now() < deadline) await page.wait(16)
  page.onFrame = null
  const late = starts.filter((start) => start >= (starts[0] + starts.at(-1)) / 2)
  return late.length > 1 ? (1000 * (late.length - 1)) / (late.at(-1) - late[0]) : Number.NaN
}

let trace = null
let chromeTrace = null
// the HTML report's link
let html = null
// the frame captured for Xcode
let gputrace = null
// the heatmaps of the profiled shaders
let maps = null
const sizeOf = (dir) =>
  readdirSync(dir, { recursive: true }).reduce((sum, file) => {
    const stats = statSync(join(dir, file))
    return stats.isFile() ? sum + stats.size : sum
  }, 0)

// The disk's lowest free space in the run, and what the traces beside --out take, this run's among them.
function lowSpaceNote() {
  const folder = dirname(OUT)
  let traces = 0
  try {
    for (const name of readdirSync(folder)) {
      if (!name.endsWith('.trace')) continue
      try {
        traces += sizeOf(join(folder, name))
      } catch {}
    }
  } catch {}
  const old = traces > 0 ? ` The traces in ${folder} take ${bytes(traces)}.` : ''
  return (
    `The disk ran low: only ${bytes(lowest.free)} was free on the disk with ${lowest.dir} at one point, and ` +
    `xctrace's errors don't say when it runs out of room to save or read a trace.${old}`
  )
}

let failed = false
// the screenshot, or why it failed, and its preview for the report's header
let shot = null
let frame = null
const SHOT_WIDTH = 0.75 // the share of a wide terminal's width the page's screenshot takes
// the room an image takes in the terminal: its width beside the report's indent, and a screen with a few lines more
const screenFit = () => {
  const { columns, rows } = nodeProcess.stdout
  return { width: (columns || COLUMNS) - 4, height: rows ? rows - 5 : Number.POSITIVE_INFINITY }
}
// the report's title: the page, its size and its pixel ratio, the renderer's where the page has one
const titleOf = () => {
  const { renderer } = caught
  const ratio = renderer ? `renderer pixelRatio ${renderer.getPixelRatio()}` : `devicePixelRatio ${PIXEL_RATIO}`
  return heading(PAGE, `${WIDTH}×${HEIGHT}, ${ratio}`, chalk.bold.cyan)
}
try {
  task(`Loading ${chalk.bold(PAGE)} at ${WIDTH}×${HEIGHT}, devicePixelRatio ${PIXEL_RATIO}`)
  await page.load({ timeout: TIMEOUT_MS })
  let fps = await animate(SETTLE_MS)
  // the frames each settle ended at, which the frame's capture runs the page to
  const settled = [page.frames]
  if (page.frames === 0) throw new Error('the page requested no animation frames: nothing to time')
  if (!caught.renderer) note('No three.js WebGPURenderer: passes go by their WebGPU labels')
  if (CLICK) {
    task(`Clicking "${CLICK}"`)
    clickText(CLICK)
    fps = await animate(SETTLE_MS)
    settled.push(page.frames)
  }
  if (HIDES.length > 0 && !caught.renderer)
    throw new Error('--hide hides three.js objects, and the page has no WebGPURenderer')
  const exported = exportedEffects(page.modules)
  const toggles = [
    ...(TOGGLES?.map((name) => exported.find((effect) => effect.name === name) ?? findCheckbox(name)) ?? exported),
    ...HIDES.map((name) => findObjects(name, scenes)),
  ]
  const twice = toggles.find((toggle, i) => toggles.findIndex((other) => other.name === toggle.name) !== i)
  if (twice) throw new Error(`two effects are named "${twice.name}"`)
  if (toggles.length > 0) note(`Effects: ${toggles.map((toggle) => chalk.magenta(toggle.name)).join(', ')}`)
  else if (TOGGLES) note('Effects: none')
  else note("No effects: export `effects` from the page's module script, or --toggle its checkboxes by label")
  let saved = false
  try {
    saved = await page.screenshot(SHOT)
    if (saved) shot = chalk.cyan(SHOT)
  } catch (thrown) {
    shot = chalk.yellow(`failed: ${thrown.message}`)
  }
  // in half blocks, which need colors
  if (saved && chalk.level > 0) {
    try {
      frame = await previewImage(SHOT, narrowed(screenFit(), SHOT_WIDTH))
    } catch (thrown) {
      note(`The frame wasn't previewed: ${thrown.message}`)
    }
  }
  const profiling = await PROFILING
  // a frame of the page as it starts, its passes labelled, captured in a process of its own, for Xcode, and replayed by
  // gpudebug where it can: they need the GPU but not the page, so they run as the first recording saves and is read
  let frameWork = null
  let frameStep = null // what they still do
  let waiting = false
  const step = (text) => {
    frameStep = text
    if (waiting && text) task(text)
  }
  const alongside = !MAC ? undefined : {
    start(saved) {
      frameWork = (async () => {
        let captured = false
        try {
          step('Capturing a frame')
          await captureInChild({
            page: PAGE,
            output: GPUTRACE,
            width: WIDTH,
            height: HEIGHT,
            pixelRatio: PIXEL_RATIO,
            clock: CLOCK,
            framesInFlight: FRAMES_IN_FLIGHT,
            gpuFlags: GPU_FLAGS,
            frames: settled,
            click: CLICK,
            timeout: TIMEOUT_MS,
          })
          captured = true
          if (!profiling.available) return { captured, replay: null, error: null }
          step('Profiling its shaders with gpudebug')
          const replay = await replayFrame(GPUTRACE, { heatmaps: HEATMAPS, group: passGroup, ready: saved })
          if (replay.heatmaps.length > 0) {
            const count = replay.heatmaps.reduce((sum, heatmap) => sum + Object.keys(heatmap.files).length, 0)
            const passes = `${replay.heatmaps.length} render pass${replay.heatmaps.length === 1 ? '' : 'es'}`
            maps = `${chalk.cyan(HEATMAPS)} ${chalk.dim(`${count} images of ${passes}`)}`
          }
          return { captured, replay, error: null }
        } catch (thrown) {
          if (thrown?.constructor !== Error) throw thrown
          return { captured, replay: null, error: thrown }
        } finally {
          step(null)
          // a capture cut short leaves a trace Xcode can't open; gpudebug writes its profile into a whole one
          if (!captured) rmSync(GPUTRACE, { recursive: true, force: true })
          else gputrace = `${chalk.cyan(GPUTRACE)} ${chalk.dim(`${bytes(sizeOf(GPUTRACE))}, to open in Xcode`)}`
        }
      })()
      // wait() hands on its failure: until then, a rejection here would end the process before the report
      frameWork.catch(() => {})
    },
    wait() {
      waiting = true
      if (frameStep) task(frameStep)
      return frameWork
    },
  }
  if (TIMER && TIMER.supported === false) {
    throw new Error(
      `${TIMER.gpus.join(', ') || 'The GPU'} offers no timestamp queries, which time the passes here: update its driver, or run on another GPU.`,
    )
  }
  task(MAC ? 'Recording with Instruments' : 'Recording with timestamp queries', { still: true })
  if (!MAC) frameWork = Promise.resolve({ captured: false, replay: null, error: null })

  recording = true
  const record = MAC ? traceEffects : traceTimestamps
  const { summary, missing, gpu, work } = await record(page, toggles, {
    timer: TIMER,
    alongside,
    output: OUT,
    pid: nodeProcess.pid,
    clock: SUDO,
    label,
    group: passGroup,
    minRounds: TOGGLE_ROUNDS,
    maxRounds: MAX_ROUNDS,
    tolerance: TOGGLE_TOLERANCE_MS,
    timeout: TIMEOUT_MS,
    log: task,
    lowSpace: () => {
      sampleSpace()
      return lowest.free < LOW_SPACE
    },
  })
  const notes = []
  try {
    writeFileSync(CHROME_TRACE, JSON.stringify(formatChromeTrace(work, { page: PAGE })))
    const size = `${bytes(statSync(CHROME_TRACE).size)}, to open in Chrome DevTools`
    chromeTrace = `${chalk.cyan(CHROME_TRACE)} ${chalk.dim(size)}`
  } catch (thrown) {
    if (thrown?.constructor !== Error) throw thrown
    notes.push(`The Chrome trace wasn't saved: ${thrown.message}`)
  }
  const warnings = []
  // what keeps each pass busiest, from a short recording of its own: the counters make a large trace
  let limits = null
  if (MAC) try {
    task('Recording the GPU counters', { still: true })
    limits = await traceCounters(page, {
      output: OUT.replace(/(\.trace)?$/, '-counters.trace'),
      pid: nodeProcess.pid,
      label,
      group: passGroup,
      frameMs: summary.frameMs,
      timeout: TIMEOUT_MS,
      log: task,
    })
    if (limits.size === 0) {
      notes.push(
        limits.shared > 0
          ? "No limits: the GPU counters cover the whole GPU, and another process's work ran through all the " +
              "page's passes."
          : "Instruments recorded no GPU counters for the page's passes.",
      )
    }
  } catch (thrown) {
    if (thrown?.constructor !== Error) throw thrown
    notes.push(`The GPU counters weren't recorded: ${thrown.message}`)
  }
  // the frame captured and replayed as the first recording saved, its shaders timed by the passes they ran in
  let shaders = null
  // every shader, for the page, where the report lists the costliest
  let every = null
  let heatmaps = null
  let resources = null
  const { captured, replay, error: unprofiled } = await frameWork
  if (unprofiled) {
    const what = captured ? "The shaders weren't profiled" : "The frame wasn't captured"
    notes.push(`${what}: ${unprofiled.message}`)
  }
  if (replay) {
    const profile = profileFrame(replay, { passes: summary.passes, group: passGroup })
    shaders = profile.shaders
    every = profile.every
    heatmaps = profile.heatmaps
    resources = profile.resources
    notes.push(...profile.notes)
    // the longest pass's maps in half blocks, which need colors, fitting the terminal's width, less their inset, and
    // screen
    if (heatmaps.length > 0 && chalk.level > 0) {
      try {
        const fit = screenFit()
        const preview = await previewHeatmap(heatmaps[0], { ...fit, width: fit.width - HEATMAP_INSET })
        heatmaps[0] = { ...heatmaps[0], preview }
      } catch (thrown) {
        notes.push(`The heatmaps weren't previewed: ${thrown.message}`)
      }
    }
  }
  if (profiling.reason) notes.push(profiling.reason)
  if (TIMER?.overrode) {
    notes.push(
      "The page times its passes itself, as three.js' trackTimestamp does: the recordings timed them instead, so " +
        'its own GPU timings read zero meanwhile.',
    )
  }
  if (!MAC) {
    notes.push(
      'Timed with WebGPU timestamp queries: render passes aren\'t split into vertex and fragment work, and other ' +
        "processes' GPU work isn't seen. The shaders, heatmaps and GPU limits need Instruments, on macOS.",
    )
  }
  // each kernel built again for a full threadgroup, after the recordings, as it takes the CPU a while
  let threads = null
  if (WATCH) {
    task("Reading the registers of the page's kernels")
    try {
      threads = WATCH.threads(recorded.flat(), passGroup)
    } catch (thrown) {
      notes.push(`The kernels' registers weren't read: ${thrown.message}`)
    }
  }
  if (GPU_CLOCK) notes.push(gpuClockNote(gpu))
  // a GPU that sets the pace below its top clock, held back by heat or power, draws fewer frames a second than it can
  const { baselineMhz, baselineBusy } = summary
  const clockBound = baselineBusy > 0.9 && fps < 57 && baselineMhz < 0.9 * gpu?.maxFrequency
  if (clockBound) {
    warnings.push(
      `The GPU set the pace at ${baselineMhz.toFixed(0)} of its ${gpu.maxFrequency.toFixed(0)} MHz, held back by heat or power: let the Mac cool and run again.`,
    )
  }
  const clock = clockWarning(summary)
  if (clock) warnings.push(clock)
  if (busy > 10) {
    warnings.push(`Another GPU client kept the GPU ${busy}% busy at the start: frames it shared are left out.`)
  }
  // the counters cover the whole GPU, other processes' work too
  const END = readGpu()
  const splits = END.splits - START.splits
  const recoveries = END.recoveries - START.recoveries
  if (splits > 0) {
    warnings.push(
      `The GPU split render passes ${splits} ${splits === 1 ? 'time' : 'times'}: their geometry overflowed its tile buffer, so it wrote them to memory and read them back. Fewer triangles or draws in a pass avoid it.`,
    )
  }
  if (recoveries > 0) {
    warnings.push(
      `The GPU recovered from ${recoveries === 1 ? 'a hang or fault' : `${recoveries} hangs or faults`} during the run: run again, as its times may be off.`,
    )
  }
  if (POWER === 'low') {
    warnings.push('Low Power Mode is on: the GPU and CPU run at lower clocks, so every time reads high.')
  }
  if (summary.passFrames < summary.baselineFrames) {
    notes.push(
      `The passes come from ${summary.passFrames} of ${summary.baselineFrames} frames: the rest didn't line up with the trace.`,
    )
  }
  if (summary.contended > 0) {
    const who = summary.contenders.slice(0, 2).map(([process]) => process.replace(/\s*\(\d+\)$/, ''))
    const text = `${summary.contended} of ${summary.frames} frames are left out: ${who.join(' and ')} used the GPU during them.`
    if (summary.contended > 0.2 * summary.frames) warnings.push(text)
    else notes.push(text)
  }
  warnings.push(...missing)
  if (thrown) {
    warnings.push("The page threw during the recording, as listed below: the times after it may not be the page's.")
  }
  const hot = summary.thermal.filter((thermal) => thermal && thermal !== 'Nominal')
  if (hot.length > 0)
    warnings.push(`The Mac's thermal state reached ${hot.at(-1)} during the trace: the GPU may have slowed.`)
  // the frames a second the GPU time allows, at most one frame interval apart
  const gpuFps = Math.min(60, 1000 / summary.frameMs)
  if (summary.fps < 0.95 * gpuFps) {
    notes.push(`The CPU held the page back: its GPU time allows ${gpuFps.toFixed(0)} fps.`)
  }
  const recordings = recordingsNote(summary)
  if (recordings) notes.push(recordings)
  const title = titleOf()
  const memory = MEMORY.live()
  const report = { title, frame, fps, clockBound, limits, threads, shaders, heatmaps, memory, resources, notes, warnings }
  const first = summary.recordings > 1 ? `, the first of ${summary.recordings} recordings` : ''
  const traceSize = MAC ? `${(sizeOf(OUT) / 2 ** 20).toFixed(0)} MB${first}` : ''
  // the page's data, its heatmaps at full size, before the report prints, as they take a few seconds
  let pageData = null
  try {
    task('Writing the report as a page')
    const { renderer } = caught
    const files = [
      MAC && { name: 'Trace', path: OUT, about: `${traceSize}, to open in Instruments` },
      chromeTrace && { name: 'Chrome trace', path: CHROME_TRACE, about: 'to open in Chrome DevTools' },
      gputrace && { name: 'GPU trace', path: GPUTRACE, about: 'to open in Xcode' },
      maps && { name: 'Heatmaps', path: HEATMAPS, about: "its shaders' heatmaps, as gpudebug saved them" },
      saved && { name: 'Screenshot', path: SHOT, about: 'the canvas as the recording started' },
    ].filter(Boolean)
    const run = {
      page: PAGE,
      width: WIDTH,
      height: HEIGHT,
      ratio: renderer ? `renderer pixelRatio ${renderer.getPixelRatio()}` : `devicePixelRatio ${PIXEL_RATIO}`,
      command: ['webgpu-trace', ...args].join(' '),
      gpu: TIMER?.gpus.join(', ') || null,
      files,
    }
    const all = { ...report, shaders: every ?? shaders, work, shot: saved ? SHOT : null, issues }
    pageData = await reportData(summary, all, run)
  } catch (thrown) {
    notes.push(`The report wasn't written as a page: ${thrown.message}`)
  }
  end()
  log(formatTrace(summary, report))
  if (MAC) trace = `${chalk.cyan(OUT)} ${chalk.dim(`${traceSize}, to open in Instruments`)}`
  if (pageData) {
    try {
      writeFileSync(HTML, formatHtml(pageData))
      html = chalk.cyan.underline(pathToFileURL(HTML).href)
    } catch (thrown) {
      log(item(chalk.yellow('▲'), `The report wasn't written as a page: ${thrown.message}`, { style: chalk.yellow }))
    }
  }
} catch (thrown) {
  // the run's own errors are messages; others are bugs, with their stack
  const [message, ...rest] = (thrown?.constructor === Error ? thrown.message : (thrown.stack ?? String(thrown))).split(
    '\n',
  )
  end(chalk.red('✖'))
  log()
  error(message)
  for (const line of rest) log(chalk.dim(`    ${line.trim()}`))
  sampleSpace()
  if (recording && lowest.free < LOW_SPACE) log(item(chalk.yellow('▲'), lowSpaceNote(), { style: chalk.yellow }))
  failed = true
}
// the page's errors and warnings
if (issues.length > 0) {
  const tint = {
    exception: chalk.red,
    crash: chalk.red,
    console: chalk.red,
    warning: chalk.yellow,
    network: chalk.yellow,
  }
  log(`\n${heading('From the page', 'its errors and warnings, as a browser would log them')}`)
  for (const { kind, text } of issues) {
    const [first, ...rest] = text.split('\n')
    log(item((tint[kind] ?? chalk.dim)(kind.padEnd(9)), first, { indent: 4 }))
    for (const line of rest) log(chalk.dim(`${' '.repeat(14)}${line.trim()}`))
  }
}
if (trace || chromeTrace || shot || gputrace || maps) log()
if (trace) log(item(chalk.bold('Trace'), trace))
if (chromeTrace) log(item(chalk.bold('Chrome trace'), chromeTrace))
if (gputrace) log(item(chalk.bold('GPU trace'), gputrace))
if (maps) log(item(chalk.bold('Heatmaps'), maps))
if (shot) log(item(chalk.bold('Screenshot'), shot))
// the report as a page last, set apart: the one file to open
if (html) log(`\n  ${chalk.bold('Open the report in a browser')}\n${item(chalk.green.bold('➜'), html)}`)
log()
page.close()
nodeProcess.exit(failed ? 1 : 0)
