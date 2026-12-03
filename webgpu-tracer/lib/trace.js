/**
 * The GPU's own timing of a page's frames, from Instruments. The script records its own process with xctrace
 * (Instruments on the command line, from Xcode) while the page animates, then reads back when each of the page's
 * command buffers ran on the GPU, on each channel: vertex, fragment, compute. These are the page's own frames, as many
 * as it records.
 *
 *   const clock = startSudo() // before the run, as it may ask for a password
 *   const { summary, missing, gpu } = await traceEffects(page, toggles, {
 *     output: '/tmp/page.trace',
 *     pid: process.pid,
 *     clock,
 *     label: () => labelPasses(page, renderer), // `{ passes, dispose() }`: the page's passes as they run
 *   })
 *
 * traceEffects records each toggle's rounds, and more until its cost settles where maxRounds allows. With `clock`, it
 * gives each block of frames the GPU's clock, from powermetrics (summarizeTrace).
 *
 * Instruments keeps few of Dawn's labels (the page's render passes come out as `Render Command 0`) and none of its
 * debug groups, so frames are matched by time. Node's hrtime counts Mach continuous time on macOS, the trace gives
 * its start on that clock, and it records when each command buffer's encoders ran: the last ends a few µs before the
 * page commits it. Within a frame, the page's passes match its render and compute encoders in order. The ones left
 * over are Dawn's own, like the compute passes that resolve timestamp queries: they and the copies count toward the
 * frame, not toward a pass.
 *
 * The trace also reports the registers each pass's shaders spill to memory. traceCounters then records a few frames
 * more with the GPU's performance counters (gpu-counters.tracetemplate), for what keeps each pass busiest.
 */
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import { totalmem } from 'node:os'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { LIMITERS, OCCUPANCY } from './limiters.js'

// xctrace takes about 3 s to save each second it recorded, on an M1, so the frames are few
export const BASELINE_FRAMES = 45 // the frame as the page runs it, for its passes
const BLOCK_FRAMES = 30 // each effect on, or off, per round
export const SKIP_FRAMES = 6 // after each switch: pipelines rebuild and temporal effects settle
const WARM_FRAMES = 30 // before the effects' first block, as fast as the GPU draws them: its clock rises to its top
export const CONTENDED_MS = 1 // another process's GPU time that leaves a frame out
const SAVE_TIMEOUT = 15 * 60_000 // xctrace saving a trace
const HUNG_MS = 90_000 // xctrace saving a trace with less than a second of CPU time in this long has hung
// a Mac with less memory than this runs traceEffects' work alongside as the trace is read: xctrace takes about 8 GB to
// save 1500 frames, and 1.5 GB to read them
const SAVE_MEMORY = 16 * 2 ** 30
// the GPU's channels, which run at once: Instruments' by default, another backend's with useChannels
let CHANNELS = ['Vertex', 'Fragment', 'Compute']
export function useChannels(channels) {
  CHANNELS = [...channels]
}
const execFileAsync = promisify(execFile)
// the tables the summary reads, and what each holds
const TABLES = {
  'time-info': "the trace's start",
  'metal-gpu-intervals': 'GPU work',
  'metal-application-encoders-list': 'encoders',
  'device-thermal-state-intervals': 'thermal states',
}
// the register spills of the encoders' shaders, which a page without spills leaves empty
const SPILLS = 'graphics-compiler-spill-events'
// The columns of TABLES, as xctrace 27 exports them: `mnemonic:type`, or `mnemonic` where both are the same, the type
// being the element name of the column's cells. An export of several tables names only its first table's columns.
const COLUMNS = Object.fromEntries(
  Object.entries({
    'time-info':
      'update-time:sample-time mabs-epoch:mach-absolute-time mct-epoch:mach-continuous-time ' +
      'timebase-info:mach-timebase-info trace-start-time:time-since-epoch',
    'metal-gpu-intervals':
      'start:start-time duration channel-name:gpu-channel-name frame-number:gpu-frame-number start-latency:duration ' +
      'event-depth:metal-nesting-level event-label:formatted-label state:gpu-state connection-UUID:connection-uuid64 ' +
      'color:render-buffer-depth process gpu:metal-device-name channel-subtitle:metal-object-label ' +
      'iosurface-accesses:formatted-label bytes:size-in-bytes cmdbuffer-id:metal-command-buffer-id ' +
      'encoder-id:metal-command-buffer-id gpu-submission-id:uint64',
    'metal-application-encoders-list':
      'start:start-time duration thread process gpu:metal-device-name frame-number:gpu-frame-number ' +
      'cmdbuffer-label:metal-object-label cmdbuffer-label-indexed:metal-object-label ' +
      'encoder-label:metal-object-label encoder-label-indexed:metal-object-label event-type:metal-event-name ' +
      'cmdbuffer-id:metal-command-buffer-id encoder-id:metal-command-buffer-id',
    'device-thermal-state-intervals':
      'start:start-time duration end:start-time thermal-state track-label:string is-induced:boolean narrative',
    'graphics-compiler-spill-events':
      'timestamp:start-time cmdbuffer-id:metal-command-buffer-id encoder-id:uint64 spilled-bytes:size-in-bytes process',
    'gpu-counter-info':
      'timestamp:event-time counter-id:uint32 name:gpu-counter-name max-value:uint64 accelerator-id:uint64 ' +
      'description:string group-index:uint32 type:string ring-buffer-count:uint32 ' +
      'require-weighted-accumulation:boolean sample-interval:uint32',
    'gpu-counter-value':
      'timestamp:event-time counter-id:uint32 value:fixed-decimal accelerator-id:uint64 sample-index:uint32 ' +
      'ring-buffer-index:uint32',
  }).map(([schema, text]) => [
    schema,
    text.split(' ').map((column) => {
      const [name, type = name] = column.split(':')
      return { name, type }
    }),
  ]),
)
// the instruments that record TABLES: the parts of the Metal System Trace template the summary reads
const INSTRUMENTS = ['Metal Application', 'GPU', 'Thermal State']
// Metal Application, GPU and Metal GPU Counters with its Performance Limiters counter set and its shader profiler, on
// which the counters depend: a template, as xctrace's recording options don't reach that instrument
const COUNTERS_TEMPLATE = fileURLToPath(new URL('./gpu-counters.tracetemplate', import.meta.url))
// The GPU time the counters cover, in 4 to 10 frames: they're sampled every 25 µs or so, which makes a large export
const COUNTER_MS = 250
const COUNTER_FRAMES = [4, 10]
const CLEAN_SAMPLES = 20 // a pass's samples with no other pass running that are enough to leave out the rest
// xctrace's exit code when the recording had issues but still saved the document
const RUN_ISSUES = 2
// the page deletes the global `process` when it opens: import this module before
const nodeProcess = globalThis.process
// Student's t for a two-sided 95% interval, by degrees of freedom from 1; 1.96 past them
const GPU_SAMPLE_MS = 100 // powermetrics' sample interval: a block of frames spans about five
const CLOCK_MOVED = 0.05 // the change in the GPU's clock, as a share, that flags an effect's frames on and off
const T95 = [12.71, 4.3, 3.18, 2.78, 2.57, 2.45, 2.36, 2.31, 2.26, 2.23, 2.2, 2.18, 2.16, 2.14, 2.13, 2.12, 2.11, 2.1]

/** Whether xctrace can record: Xcode is installed and selected, and its license accepted. */
export function xctraceAvailable() {
  try {
    execFileSync('xcrun', ['xctrace', 'version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

/**
 * Whether powermetrics can run as root, through sudo: without a password or, for an admin at a terminal, after one
 * password prompt here, before the run. Its timestamp is then kept fresh until the process exits, so the recording can
 * start minutes later without a prompt.
 */
export function startSudo({ log = console.log } = {}) {
  if (nodeProcess.getuid() === 0) return true
  const sudo = (args, stdio = 'ignore') => spawnSync('sudo', args, { stdio }).status === 0
  let available = sudo(['-n', 'true'])
  if (
    !available &&
    nodeProcess.stdin.isTTY &&
    execFileSync('id', ['-Gn'], { encoding: 'utf8' }).split(/\s+/).includes('admin')
  ) {
    log("sudo asks for your password once: powermetrics reads the GPU's clock as root")
    available = sudo(['-v'], 'inherit')
  }
  if (available) setInterval(() => execFile('sudo', ['-n', '-v'], () => {}), 60_000).unref()
  return available
}

/**
 * The Mac's power mode, from pmset: 'low', 'high' or 'automatic', or null where pmset reports none. Low Power Mode
 * lowers the GPU's and CPU's clocks.
 */
export function powerMode() {
  try {
    // `lowpowermode 1`, or `powermode 1` where the Mac also offers High Power Mode, `powermode 2`
    const [, key, value] =
      /^\s*(lowpowermode|powermode)\s+(\d+)/m.exec(execFileSync('pmset', ['-g'], { encoding: 'utf8' })) ?? []
    if (!key) return null
    if (value === '1') return 'low'
    return key === 'powermode' && value === '2' ? 'high' : 'automatic'
  } catch {
    return null
  }
}

/**
 * Starts recording process `pid` into the trace document `output`, and with `clock` samples the GPU's clock meanwhile
 * (sampleGpu). Resolves once the recording runs, with `stop()`, which ends it and resolves once the document is written,
 * with `{ issues, gpu }`: the run issues xctrace reported, and parseGpu's samples, or null without `clock`.
 *
 * A user outside the admin group can record but not read the system log, so xctrace reports a logging error and exits
 * with RUN_ISSUES. That exit is accepted when the document exists; readTrace still needs its time-info table.
 *
 * `template` records with that template's instruments instead of INSTRUMENTS.
 */
async function startTrace(output, { pid, clock = false, template = null, timeout = 60_000 }) {
  const instruments = template
    ? ['--template', template]
    : INSTRUMENTS.flatMap((instrument) => ['--instrument', instrument])
  const command = [
    ...['xcrun', 'xctrace', 'record', ...instruments],
    ...['--attach', String(pid), '--no-prompt', '--output', output],
  ]
  const [file, ...args] = command
  const xctrace = spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'] })
  let text = ''
  const append = (data) => {
    text += data
  }
  xctrace.stdout.on('data', append)
  xctrace.stderr.on('data', append)
  const exited = new Promise((resolve) => xctrace.on('exit', resolve))
  const reason = () => text.trim().split('\n').at(-1) ?? 'no output'
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`xctrace didn't start recording: ${reason()}`)), timeout)
    const check = () => {
      if (!/Ctrl-C to stop the recording/.test(text)) return
      clearTimeout(timer)
      resolve()
    }
    xctrace.stdout.on('data', check)
    exited.then((code) => {
      clearTimeout(timer)
      reject(new Error(`xctrace exited (${code}): ${reason()}`))
    })
  })
  const sampling = clock ? sampleGpu() : null
  const kernelTrace = kernelTraceOf(xctrace)
  return {
    async stop() {
      const sampled = sampling?.stop() ?? null
      xctrace.kill('SIGINT')
      let saving = true
      // xctrace can deadlock as it saves, idle from then on: it and its helpers are killed rather than left behind
      const stuck = (async () => {
        const start = Date.now()
        let mark = { cpu: 0, at: start } // the CPU time xctrace and its helpers had used when it last grew by a second
        for (;;) {
          await new Promise((resolve) => setTimeout(resolve, 5000))
          if (!saving) return
          const tree = await processTree(xctrace.pid)
          if (!saving) return
          const cpu = tree.reduce((sum, process) => sum + process.cpu, 0)
          if (cpu >= mark.cpu + 1) mark = { cpu, at: Date.now() }
          const idle = Date.now() - mark.at >= HUNG_MS
          if (!idle && Date.now() - start < SAVE_TIMEOUT) continue
          killTree(tree)
          const again = 'run again, with no other Instruments recording or export running'
          throw new Error(
            idle
              ? `xctrace hung while saving the trace, idle for ${HUNG_MS / 1000} s: ${again}`
              : `xctrace didn't finish the trace in ${SAVE_TIMEOUT / 60_000} min: ${reason()}`,
          )
        }
      })()
      try {
        const code = await Promise.race([exited, stuck]).finally(() => (saving = false))
        const gpu = await sampled
        if (code === RUN_ISSUES && existsSync(output)) return { issues: runIssues(text), gpu }
        if (code !== 0) throw new Error(`xctrace exited (${code}): ${reason()}`)
        return { issues: [], gpu }
      } finally {
        const path = await kernelTrace
        if (path) rmSync(path, { force: true })
      }
    },
  }
}

// Process `pid` and its descendants, each `{ pid, cpu }`, with the CPU time it has used, in seconds.
async function processTree(pid) {
  const { stdout } = await execFileAsync('ps', ['-axo', 'pid=,ppid=,time=']).catch(() => ({ stdout: '' }))
  const rows = stdout
    .trim()
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
  const children = Map.groupBy(rows, ([, ppid]) => ppid)
  const tree = rows.filter(([id]) => id === String(pid))
  for (let i = 0; i < tree.length; i++) tree.push(...(children.get(tree[i][0]) ?? []))
  // `m:ss.ss`, the minutes past 59 too
  const seconds = (time = '0') => time.split(':').reduce((sum, part) => sum * 60 + Number(part), 0)
  return tree.map(([id, , time]) => ({ pid: Number(id), cpu: seconds(time) }))
}

// Kills processTree's processes.
function killTree(tree) {
  for (const { pid } of tree) {
    try {
      nodeProcess.kill(pid, 'SIGKILL')
    } catch {}
  }
}

/**
 * The raw kernel trace that `xctrace record`, the process `xctrace`, writes as it records, reads back as it saves and
 * then leaves in its temp folder, about 2.7 MB a frame: found among the open files of it and its descendants in the
 * recording's first 30 s. Null if not found.
 */
async function kernelTraceOf(xctrace) {
  // lsof fails when one of the processes has gone, and still lists the others' files
  const run = (file, args) => execFileAsync(file, args).then(({ stdout }) => stdout, (error) => error.stdout ?? '')
  const deadline = Date.now() + 30_000
  while (xctrace.exitCode === null && xctrace.signalCode === null && Date.now() < deadline) {
    const pids = (await processTree(xctrace.pid)).map((process) => process.pid)
    if (pids.length === 0) break
    const files = (await run('lsof', ['-Fn', '-p', pids.join(',')])).split('\n')
    const path = files.find((line) => line.startsWith('n') && line.endsWith('.ktrace'))
    if (path) return path.slice(1)
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  return null
}

/**
 * Samples the GPU's clock, active residency and power with powermetrics, which runs only as root: through sudo (see
 * startSudo). Returns `stop()`, which ends the sampling and resolves with parseGpu's samples.
 */
function sampleGpu() {
  // -b 1: line-buffered, so each sample arrives as it ends, and the samples before the interrupt all arrive
  const command = ['powermetrics', '--samplers', 'gpu_power', '-i', String(GPU_SAMPLE_MS), '-b', '1']
  const [file, ...args] = nodeProcess.getuid() === 0 ? command : ['sudo', '-n', ...command]
  const powermetrics = spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'] })
  let text = ''
  const ends = [] // each sample's end on Node's hrtime: when its header arrived
  let next = 0
  powermetrics.stdout.on('data', (data) => {
    const time = nodeProcess.hrtime.bigint()
    text += data
    for (let at = text.indexOf(SAMPLE_HEADER, next); at >= 0; at = text.indexOf(SAMPLE_HEADER, next)) {
      ends.push(time)
      next = at + SAMPLE_HEADER.length
    }
  })
  powermetrics.stderr.on('data', (data) => {
    text += data
  })
  const exited = new Promise((resolve) => {
    powermetrics.on('exit', resolve)
    powermetrics.on('error', resolve)
  })
  return {
    async stop() {
      powermetrics.kill('SIGINT')
      const late = new Promise((resolve) => setTimeout(() => resolve('late'), 5000).unref())
      if ((await Promise.race([exited, late])) === 'late') powermetrics.kill('SIGTERM')
      return parseGpu(text, ends)
    },
  }
}

const SAMPLE_HEADER = '*** Sampled system activity'

/**
 * powermetrics' text samples as `{ samples }`, each `{ start, end, frequency, residency, power, clocks }`: its span on
 * Node's hrtime (from `ends`, when each arrived), the GPU's clock while active (MHz), its active share (%), its power
 * (mW) and the clocks it offers (MHz). `{ error }` when there are none. On Apple silicon a sample reads:
 *
 *   *** Sampled system activity (Sat Nov  7 18:30:00 2026 +0100) (100.12ms elapsed) ***
 *   GPU HW active frequency: 389 MHz
 *   GPU HW active residency:  12.34% (389 MHz:  12% 486 MHz:   0% … 1296 MHz:   0%)
 *   GPU Power: 33 mW
 */
function parseGpu(text, ends) {
  const value = (pattern, sample) => Number(pattern.exec(sample)?.[1] ?? Number.NaN)
  const samples = text
    .split(SAMPLE_HEADER)
    .slice(1)
    .map((sample, i) => {
      const elapsed = value(/^[^\n]*\(([\d.]+)\s*ms elapsed\)/, sample) || GPU_SAMPLE_MS
      return {
        start: ends[i] - BigInt(Math.round(elapsed * 1e6)),
        end: ends[i],
        frequency: value(/GPU (?:HW )?active frequency:\s*([\d.]+)\s*MHz/i, sample),
        residency: value(/GPU (?:HW )?active residency:\s*([\d.]+)\s*%/i, sample),
        power: value(/GPU Power:\s*([\d.]+)\s*mW/i, sample),
        clocks: [
          ...(/GPU (?:HW )?active residency:[^(\n]*\(([^)\n]*)\)/i.exec(sample)?.[1] ?? '').matchAll(/([\d.]+)\s*MHz/g),
        ].map((match) => Number(match[1])),
      }
    })
    .filter((sample) => Number.isFinite(sample.residency))
  if (samples.length > 0) return { samples }
  const line =
    text
      .trim()
      .split('\n')
      .find((line) => line.trim()) ?? 'no output'
  return { error: `powermetrics printed no GPU samples: ${line.trim()}` }
}

/**
 * The GPU over parseGpu's samples, `{ samples, seconds, residency, frequency, maxFrequency, power }`: the share of
 * the time it was active (%), its clock while active (MHz), its highest clock (MHz) and its power (mW).
 */
function summarizeGpu(samples) {
  const elapsed = (sample) => Number(sample.end - sample.start) / 1e6
  const weighted = (key, weightOf) => {
    const kept = samples.filter((sample) => Number.isFinite(sample[key]) && weightOf(sample) > 0)
    const weight = kept.reduce((sum, sample) => sum + weightOf(sample), 0)
    return weight > 0 ? kept.reduce((sum, sample) => sum + sample[key] * weightOf(sample), 0) / weight : Number.NaN
  }
  return {
    samples: samples.length,
    seconds: samples.reduce((sum, sample) => sum + elapsed(sample), 0) / 1000,
    residency: weighted('residency', elapsed),
    // the clock while active: each sample weighs as much as its active time
    frequency: weighted('frequency', (sample) => elapsed(sample) * sample.residency),
    maxFrequency: Math.max(0, ...samples.flatMap((sample) => sample.clocks)) || Number.NaN,
    power: weighted('power', elapsed),
  }
}

// The GPU's clock while active from `start` to `end` on Node's hrtime: the samples' clocks, each weighted by its
// active time inside the span. NaN without samples there.
function clockOver(samples, start, end) {
  let weight = 0
  let sum = 0
  for (const sample of samples) {
    if (!Number.isFinite(sample.frequency) || !(sample.residency > 0)) continue
    const overlap = Number((sample.end < end ? sample.end : end) - (sample.start > start ? sample.start : start))
    if (overlap <= 0) continue
    weight += overlap * sample.residency
    sum += overlap * sample.residency * sample.frequency
  }
  return weight > 0 ? sum / weight : Number.NaN
}

// xctrace's run issues, listed as `* [Error] Data stream: …`
const runIssues = (text) =>
  text
    .split('\n')
    .map((line) => /^\s*\* \[\w+\]\s*(.+)$/.exec(line)?.[1].trim())
    .filter(Boolean)

/**
 * A line for each table the summary reads that the trace left empty, with the cause where known: why its export
 * failed, or else a disk that ran low, which xctrace doesn't report, and what xctrace reported. The numbers that table
 * feeds are missing from the budget.
 */
function missingTables(trace, issues = [], lowSpace = false) {
  const log = issues.some((issue) => /logging/i.test(issue))
  const causes = [
    lowSpace && 'the disk ran low on space as xctrace saved it',
    log
      ? "xctrace couldn't read the system log, which takes a user in the admin group"
      : issues.length > 0 && `xctrace reported ${issues.join('; ')}`,
  ].filter(Boolean)
  const cause = causes.length > 0 ? `: ${causes.join(', and ')}` : ''
  return trace.empty.map((schema) =>
    trace.failures.has(schema)
      ? `xctrace couldn't export the ${TABLES[schema]} (${schema}): ${trace.failures.get(schema)}.`
      : `Instruments recorded no ${TABLES[schema]} (${schema})${cause}.`,
  )
}

/**
 * A log of the page's frames as they start, each with its start on Node's clock, which the trace converts, the block
 * it belongs to (`log.block`, or none while null), its index in the block and its first pass in `labels.passes`.
 * `stop()` ends it.
 */
export function logFrames(page, labels) {
  const log = { frames: [], blocks: [], block: null }
  page.onFrame = () => {
    if (log.block === null) return
    const previous = log.frames.at(-1)
    const index = previous?.block === log.block ? previous.index + 1 : 0
    const time = nodeProcess.hrtime.bigint()
    log.frames.push({ time, block: log.block, index, pass: labels.passes.length })
  }
  log.stop = () => {
    page.onFrame = null
  }
  return log
}

/**
 * Runs the page's frames while the trace records: `baselineFrames` as they are, then each toggle off and on in turn,
 * `rounds` times, numbered from `firstRound`. `log.block` names the block each frame belongs to. The toggles' frames
 * run as fast as the GPU draws them, after WARM_FRAMES: at 60 fps the GPU's clock falls in each switch's pipeline
 * rebuild and takes longer than a block to rise again, while at its top it holds still.
 */
export async function recordFrames(
  page,
  toggles,
  log,
  { rounds = 3, firstRound = 0, baselineFrames = BASELINE_FRAMES, timeout = 120_000 } = {},
) {
  const run = async (block, count) => {
    log.blocks.push(block)
    log.block = log.blocks.length - 1
    const target = log.frames.length + count
    await page.waitFor(() => log.frames.length >= target, { timeout })
  }
  if (baselineFrames > 0) await run({ name: null }, baselineFrames)
  const paced = page.frameInterval
  if (toggles.length > 0) page.frameInterval = 0
  try {
    if (toggles.length > 0) await run({ name: null, warm: true }, WARM_FRAMES)
    for (const toggle of toggles) {
      for (let round = firstRound; round < firstRound + rounds; round++) {
        // which state comes first alternates, so a steady drift cancels out
        const order = round % 2 === 0 ? [!toggle.on, toggle.on] : [toggle.on, !toggle.on]
        for (const enabled of order) {
          toggle.set(enabled)
          await run({ name: toggle.name, on: enabled, initial: toggle.on, round }, BLOCK_FRAMES)
        }
      }
      toggle.set(toggle.on)
    }
  } finally {
    page.frameInterval = paced
  }
  log.block = null
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
const decode = (text) =>
  text.replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (match, code) => {
    if (code[0] !== '#') return ENTITIES[code] ?? match
    return String.fromCodePoint(
      code[1].toLowerCase() === 'x' ? Number.parseInt(code.slice(2), 16) : Number(code.slice(1)),
    )
  })

// Why an `xctrace export` failed: what it printed and its exit code, the signal that stopped it, or Node's error.
function exportFailure(error) {
  if (error.signal) return `xctrace was stopped by ${error.signal}`
  if (typeof error.code !== 'number') return error.message
  const lines = String(error.stderr || error.stdout || '').split('\n').map((line) => line.trim())
  return `${lines.filter(Boolean).join('; ') || 'no output'} (exit ${error.code})`
}

/**
 * Reads the XML of an `xctrace export` as it arrives, `write(text)` a piece at a time; `end()` returns its tables by
 * schema, as rows of `{ column: { fmt, text } | null }`, and the count of tables it couldn't name. The export writes a
 * repeated value once, with an `id`, and refers back to it with `ref`, across its tables; a `sentinel` is an empty
 * cell. It names only its first table's schema and columns: each other table is the one of COLUMNS whose types its
 * cells match. Tables of the same schema add up. `stream[schema](row)` takes each row of a named table of that schema
 * instead, for a table too large to keep.
 */
function tableReader({ stream = {} } = {}) {
  const tables = new Map()
  const values = new Map()
  let unknown = 0
  let stale = false // the named table's columns differ from COLUMNS: an xctrace that COLUMNS doesn't describe
  let table = null // the table being read: `{ schema, columns, rows, candidates }`
  let mnemonic = null // the column name being read
  let row = null
  let types = null // the element names of the row's cells
  const open = [] // the elements open inside the row
  let rest = '' // the text from the last `<` on, which may be a tag cut in two
  const start = () => {
    end()
    table = { schema: null, columns: null, rows: [], candidates: Object.keys(COLUMNS) }
  }
  const end = () => {
    if (!table) return
    if (table.schema in COLUMNS) {
      stale ||= table.columns.join() !== COLUMNS[table.schema].map((column) => column.name).join()
    }
    if (!table.schema && !stale && table.candidates.length === 1) identify(table.candidates[0])
    if (table.schema) {
      const rows = table.rows.map((cells) => rowOf(table.columns, cells))
      tables.set(table.schema, [...(tables.get(table.schema) ?? []), ...rows])
    } else if (table.rows.length > 0) unknown++
    table = null
  }
  // names the table being read `schema`, as COLUMNS has it, and passes the rows read so far on, if `stream` takes it
  const identify = (schema) => {
    table.schema = schema
    table.columns = COLUMNS[schema].map((column) => column.name)
    if (!(schema in stream)) return
    for (const cells of table.rows) stream[schema](rowOf(table.columns, cells))
    table.rows = []
  }
  const rowOf = (columns, cells) => Object.fromEntries(columns.map((column, i) => [column, cells[i] ?? null]))
  const matches = (schema) =>
    COLUMNS[schema].length === types.length &&
    COLUMNS[schema].every((column, i) => types[i] === 'sentinel' || types[i] === column.type)
  // a copy of a value, as a substring of 13 characters or more keeps the whole piece of XML it came from in memory
  const own = (text) => (text.length < 13 ? text : ` ${text}`.slice(1))
  const finish = (element) => {
    const { attrs } = element
    let value = attrs.ref
      ? values.get(attrs.ref)
      : { fmt: own(attrs.fmt ?? ''), text: own(decode(element.text.trim())) }
    if (attrs.id) values.set(attrs.id, value)
    if (element.name === 'sentinel') value = null
    if (!element.cell) return
    row.push(value ?? null)
    types.push(element.name)
  }
  const attributesOf = (text) => {
    const attrs = {}
    for (const [, key, value] of text.matchAll(/([\w-]+)="([^"]*)"/g)) attrs[key] = decode(value)
    return attrs
  }
  const read = (xml) => {
    for (const [, closing, name, attributes, empty, text] of xml.matchAll(/<(\/?)([\w-]+)([^>]*?)(\/?)>|([^<]+)/g)) {
      if (text !== undefined) {
        if (open.length > 0) open.at(-1).text += text
        else if (mnemonic !== null) mnemonic += text
      } else if (name === 'row') {
        if (closing) {
          if (!table.schema) table.candidates = table.candidates.filter(matches)
          // a table too large to keep is streamed as soon as its cells tell which it is
          const [only, ...others] = table.candidates
          if (!table.schema && !stale && others.length === 0 && only in stream) identify(only)
          if (table.schema in stream) stream[table.schema](rowOf(table.columns, row))
          else table.rows.push(row)
        } else if (!table) start()
        row = closing ? null : []
        types = closing ? null : []
      } else if (row && closing) {
        finish(open.pop())
      } else if (row) {
        const element = { name, attrs: attributesOf(attributes), text: '', cell: open.length === 0 }
        if (empty) finish(element)
        else open.push(element)
      } else if (name === 'node') {
        if (closing) end()
        else start()
      } else if (name === 'schema' && !closing) {
        if (!table) start()
        table.schema = attributesOf(attributes).name
        table.columns = []
      } else if (name === 'mnemonic') {
        if (closing) table.columns.push(mnemonic.trim())
        mnemonic = closing ? null : ''
      }
    }
  }
  return {
    write(text) {
      rest += text
      const cut = rest.lastIndexOf('<')
      if (cut <= 0) return
      read(rest.slice(0, cut))
      rest = rest.slice(cut)
    },
    end() {
      read(rest)
      rest = ''
      end()
      return { tables, unknown }
    },
  }
}

/**
 * Exports the tables `schemas` of the trace at `path` in one `xctrace export`, which loads the whole trace, and reads
 * its XML as it arrives: `{ tables, unknown, failure }`, tableReader's tables and count of tables it couldn't name, and
 * why the export failed, if it did. A table the trace lacks is left out, but the export fails if it lacks them all.
 * `stream` passes rows on as tableReader's does.
 */
async function exportTables(path, schemas, { stream } = {}) {
  const xpath = schemas.map((schema) => `/trace-toc/run[@number="1"]/data/table[@schema="${schema}"]`).join(' | ')
  const xctrace = spawn('xcrun', ['xctrace', 'export', '--input', path, '--xpath', xpath], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const reader = tableReader({ stream })
  let errors = ''
  xctrace.stderr.setEncoding('utf8').on('data', (text) => {
    errors += text
  })
  try {
    const failure = await new Promise((resolve, reject) => {
      xctrace.stdout.setEncoding('utf8').on('data', (text) => {
        try {
          reader.write(text)
        } catch (error) {
          reject(error)
        }
      })
      xctrace.on('error', (error) => resolve(exportFailure(error)))
      xctrace.on('close', (code, signal) =>
        resolve(code === 0 ? null : exportFailure({ code, signal, stderr: errors })),
      )
    })
    return { ...reader.end(), failure }
  } finally {
    if (xctrace.exitCode === null && xctrace.signalCode === null) xctrace.kill()
  }
}

const number = (cell) => Number(cell?.text || 0)
const pidOf = (cell) => Number(/\((\d+)\)\s*$/.exec(cell?.fmt ?? '')?.[1] ?? Number.NaN)

/**
 * Reads the trace: its start on Mach's clocks, the GPU intervals of process `pid` with their command buffer and
 * encoder, its command buffers' commit times, its encoders in order, the bytes of registers their shaders spill, other
 * processes' GPU intervals, the Mac's thermal states, and the tables that came back empty. Times are ns from the
 * trace's start. The tables `extra` come back as rows, in `tables`, except those `stream` takes, as exportTables'.
 */
async function readTrace(path, { pid, extra = [], stream = {} }) {
  // Each export loads the whole trace, so one export reads every table. Should it fail, or hold a table whose cells
  // match none of COLUMNS, as when xctrace changes a schema, the tables it lacks are read one export each; a missing
  // time-info too, for xctrace's reason. A streamed table that a failed export had begun isn't read again, as its
  // rows have gone out.
  const schemas = [...Object.keys(TABLES), SPILLS, ...extra]
  const begun = new Set()
  const streams = Object.fromEntries(
    Object.entries(stream).map(([schema, take]) => [
      schema,
      (row) => {
        begun.add(schema)
        take(row)
      },
    ]),
  )
  const { tables, unknown, failure } = await exportTables(path, schemas, { stream: streams })
  if (failure) tables.clear()
  const failures = new Map() // why each failed export failed
  for (const schema of schemas) {
    if (tables.has(schema) || !(failure || unknown > 0 || schema === 'time-info')) continue
    if (begun.has(schema)) {
      failures.set(schema, failure)
      continue
    }
    const alone = await exportTables(path, [schema], { stream: streams })
    tables.set(schema, alone.failure ? [] : (alone.tables.get(schema) ?? []))
    if (alone.failure) failures.set(schema, alone.failure)
  }
  const table = (schema) => tables.get(schema) ?? []
  const [time] = table('time-info')
  if (!time) {
    const reason = failures.get('time-info') ?? 'it holds no rows'
    throw new Error(`xctrace couldn't export the time-info table of ${path}: ${reason}`)
  }
  const [numer, denom] = (time['timebase-info']?.fmt ?? '1/1').split('/').map(BigInt)
  const intervals = []
  const others = []
  for (const row of table('metal-gpu-intervals')) {
    const start = number(row.start)
    const interval = { start, end: start + number(row.duration), channel: row['channel-name']?.fmt ?? '' }
    if (pidOf(row.process) === pid) {
      intervals.push({ ...interval, commandBuffer: row['cmdbuffer-id']?.fmt, encoder: row['encoder-id']?.fmt })
    } else {
      others.push({ ...interval, process: row.process?.fmt || 'the system' })
    }
  }
  // a command buffer's commit as its last encoder ends, a few µs before: the page encodes and commits it in one submit
  const encoders = []
  const ends = new Map()
  for (const row of table('metal-application-encoders-list')) {
    if (pidOf(row.process) !== pid) continue
    const label = row['encoder-label']?.fmt ?? ''
    const commandBuffer = row['cmdbuffer-id']?.fmt
    encoders.push({ encoder: row['encoder-id']?.fmt, commandBuffer, label })
    const end = number(row.start) + number(row.duration)
    if (!(ends.get(commandBuffer) >= end)) ends.set(commandBuffer, end)
  }
  const commits = [...ends].map(([commandBuffer, time]) => ({ time, commandBuffer })).sort((a, b) => a.time - b.time)
  // a shader's spill, per thread, for each encoder that ran it: the encoder's ID in decimal, the other tables' in hex
  const spills = []
  for (const row of table(SPILLS)) {
    const id = row['encoder-id']?.text
    if (pidOf(row.process) !== pid || !/^\d+$/.test(id ?? '')) continue
    const encoder = `0x${BigInt(id).toString(16)}`
    spills.push({ encoder, commandBuffer: row['cmdbuffer-id']?.fmt, bytes: number(row['spilled-bytes']) })
  }
  const thermal = table('device-thermal-state-intervals').map((row) => row['thermal-state']?.fmt ?? '')
  return {
    // the trace's start on Mach's two clocks, in ns: continuous time counts sleep, absolute time doesn't
    epochs: [time['mct-epoch'], time['mabs-epoch']].map((cell) => (BigInt(cell?.text || 0) * numer) / denom),
    intervals,
    others,
    commits,
    encoders,
    spills,
    thermal,
    empty: Object.keys(TABLES).filter((schema) => table(schema).length === 0),
    failures,
    tables: new Map(extra.map((schema) => [schema, table(schema)])),
  }
}

// The time `intervals` keep the GPU busy, and each key's share of it: where intervals overlap, they split the time.
function busyTime(intervals) {
  const edges = intervals.flatMap((interval, i) => [
    [interval.start, 1, i],
    [interval.end, -1, i],
  ])
  edges.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const active = new Set()
  const shares = new Map()
  let busy = 0
  let last = 0
  for (const [time, step, i] of edges) {
    if (active.size > 0 && time > last) {
      const span = time - last
      busy += span
      for (const j of active) shares.set(intervals[j].key, (shares.get(intervals[j].key) ?? 0) + span / active.size)
    }
    if (step > 0) active.add(i)
    else active.delete(i)
    last = time
  }
  return { busy, shares }
}

// Dawn's own encoders: its copies, and the passes it makes itself, which carry no label of the page's
const kindOf = (label) => (/Blit/.test(label) ? 'copy' : /Compute/.test(label) ? 'compute' : 'render')

const median = (values) => {
  if (values.length === 0) return Number.NaN
  const sorted = [...values].sort((a, b) => a - b)
  const mid = sorted.length >> 1
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length

const t95 = (n) => T95[n - 2] ?? 1.96

// The half-width of a 95% confidence interval for the mean of `values`: Infinity below two of them.
function interval95(values) {
  const n = values.length
  if (n < 2) return Infinity
  const average = mean(values)
  const sd = Math.sqrt(values.reduce((sum, value) => sum + (value - average) ** 2, 0) / (n - 1))
  return (t95(n) * sd) / Math.sqrt(n)
}

// What an effect's 95% interval over its `rounds` narrows to with `more` rounds as spread out: 0 without one yet.
export const intervalAfter = ({ interval, rounds }, more) =>
  Number.isFinite(interval) ? interval * (t95(rounds + more) / t95(rounds)) * Math.sqrt(rounds / (rounds + more)) : 0

/**
 * One recording's GPU work by frame and pass: the page's GPU intervals, each with its frame and pass, the frames'
 * starts on the trace's clock (ns) and their typical gap, which passes each frame matched, and the most bytes a thread
 * of each pass's shaders spills. `log.frames` holds each frame's start (hrtime ns), block and index of its first pass
 * in `passes`, the passes as labelled; `group` merges a pass label into its row, as the budget's do.
 */
function passIntervals(trace, log, passes, group) {
  if (log.frames.length === 0) throw new Error('the page ran no frames while the trace recorded')
  // the trace's start on Node's clock: the epoch that puts the frames inside the recording
  const recorded = trace.commits.at(-1)?.time ?? 0
  const epoch = trace.epochs.find((candidate) => {
    const first = Number(log.frames[0].time - candidate)
    return first >= 0 && first <= recorded
  })
  if (epoch === undefined) throw new Error("the frames' times don't fall inside the trace")
  const starts = log.frames.map((frame) => Number(frame.time - epoch))
  // the last frame lasts as long as a typical one
  const gap = median(starts.slice(1).map((start, i) => start - starts[i])) || 1e9 / 60
  const frameOf = (time) => {
    let low = 0
    let high = starts.length - 1
    if (time < starts[0]) return -1
    while (low < high) {
      const mid = (low + high + 1) >> 1
      if (starts[mid] <= time) low = mid
      else high = mid - 1
    }
    return low
  }
  // command buffers, and their encoders in order, by frame
  const frameOfBuffer = new Map(trace.commits.map(({ time, commandBuffer }) => [commandBuffer, frameOf(time)]))
  const encodersOf = new Map()
  for (const encoder of trace.encoders) {
    const frame = frameOfBuffer.get(encoder.commandBuffer)
    if (frame === undefined || frame < 0) continue
    if (!encodersOf.has(frame)) encodersOf.set(frame, [])
    encodersOf.get(frame).push(encoder)
  }
  // the page's passes, in order, match each frame's render and compute encoders: the ones left over are Dawn's
  const matched = log.frames.map((frame, index) => {
    const framePasses = passes.slice(frame.pass, log.frames[index + 1]?.pass ?? passes.length)
    const labelOf = new Map()
    let next = 0
    for (const { encoder, label } of encodersOf.get(index) ?? []) {
      const kind = kindOf(label)
      if (kind === 'copy' || kind !== framePasses[next]?.kind) continue
      // Dawn runs consecutive compute passes in one encoder, labelled with their labels joined by ' & '
      const count = Math.max(1, label.match(/Dawn_ComputePassEncoder/g)?.length ?? 0)
      const merged = framePasses.slice(next, next + count).filter((pass) => pass.kind === kind)
      next += merged.length
      labelOf.set(encoder, [...new Set(merged.map((pass) => group(pass.label)))].join(' + '))
    }
    return { labelOf, all: next === framePasses.length }
  })
  const intervals = []
  for (const interval of trace.intervals) {
    const frame = frameOfBuffer.get(interval.commandBuffer)
    if (frame === undefined || frame < 0) continue
    const pass = matched[frame].labelOf.get(interval.encoder) ?? "copies and Dawn's own passes"
    intervals.push({ ...interval, frame, pass })
  }
  const spills = new Map()
  for (const { encoder, commandBuffer, bytes } of trace.spills) {
    const pass = matched[frameOfBuffer.get(commandBuffer)]?.labelOf.get(encoder)
    if (pass !== undefined) spills.set(pass, Math.max(spills.get(pass) ?? 0, bytes))
  }
  return { starts, gap, matched, intervals, spills }
}

/**
 * One recording's frames, `{ frames, spills }`: each logged frame's GPU time, channels, passes, each pass's time on
 * each channel and other processes' GPU time, with its span on Node's hrtime (`time` to `end`) and on the trace's clock
 * (`start` to `stop`, ns), and passIntervals' spills.
 */
function measureFrames(trace, log, passes, group) {
  const ns = 1e6
  const { starts, gap, matched, intervals, spills } = passIntervals(trace, log, passes, group)
  // Each frame's share of the GPU's time, by pass, and by channel and pass: work that runs at once splits its time,
  // passes', channels' and the next frame's alike, so the passes and the channels add up to the frame, and the frames
  // to the time the GPU was busy.
  const sharesOf = (keyOf) => {
    const byFrame = log.frames.map(() => new Map())
    for (const [key, time] of busyTime(intervals.map((interval) => ({ ...interval, key: keyOf(interval) }))).shares) {
      const [frame, ...rest] = key.split('\0')
      byFrame[frame].set(rest.join('\0'), time / ns)
    }
    return byFrame
  }
  const passShares = sharesOf((interval) => `${interval.frame}\0${interval.pass}`)
  const channelShares = sharesOf((interval) => `${interval.frame}\0${interval.channel}\0${interval.pass}`)

  const frames = log.frames.map((frame, index) => {
    const end = index + 1 < starts.length ? starts[index + 1] : Infinity
    const shares = passShares[index]
    const channels = Object.fromEntries(CHANNELS.map((channel) => [channel, 0]))
    const channelPasses = Object.fromEntries(CHANNELS.map((channel) => [channel, new Map()]))
    for (const [key, time] of channelShares[index]) {
      const [channel, pass] = key.split('\0')
      if (!(channel in channels)) continue
      channels[channel] += time
      channelPasses[channel].set(pass, time)
    }
    // other processes' GPU time while this frame ran
    const clipped = trace.others
      .filter((other) => other.end > starts[index] && other.start < end)
      .map((other) => ({
        start: Math.max(other.start, starts[index]),
        end: Math.min(other.end, end),
        key: other.process,
      }))
    const others = busyTime(clipped)
    const stop = Number.isFinite(end) ? end : starts[index] + gap
    return {
      block: frame.block,
      index: frame.index,
      busy: [...shares.values()].reduce((sum, time) => sum + time, 0),
      channels,
      passes: matched[index].all ? shares : null,
      channelPasses: matched[index].all ? channelPasses : null,
      others: others.busy / ns,
      otherShares: others.shares,
      time: frame.time,
      end: frame.time + BigInt(Math.round(stop - starts[index])),
      start: starts[index],
      stop,
    }
  })
  return { frames, spills }
}

/**
 * The page's frames over one recording or more, `chunks` of `{ trace, log, passes }`: the first recording's baseline
 * frame and passes, and each toggle's rounds over all of them. A round costs a toggle as its frames' median with it on
 * minus with it off, a share of their median with every toggle as the page starts, in ms of the baseline's frame: the
 * toggles' frames run at the GPU's top clock, the baseline's at 60 fps, and the share is taken to hold at both. An
 * effect settles once the 95% interval of its rounds' costs is within ±`tolerance` ms.
 *
 * With the GPU's clock sampled, each block of frames also gets its clock: a round whose frames on and off ran at
 * different clocks mixes the clock's change into its cost.
 */
export function summarizeTrace(chunks, { group = (label) => label, tolerance = 0.1 } = {}) {
  const ns = 1e6
  const kept = (frame) => frame.index >= SKIP_FRAMES && frame.others < CONTENDED_MS
  const recordings = chunks.map((chunk) => ({
    ...chunk,
    ...measureFrames(chunk.trace, chunk.log, chunk.passes, group),
    samples: chunk.gpu?.samples ?? [],
  }))
  // the most bytes a thread of each pass's shaders spills, in any recording
  const spills = new Map()
  for (const recording of recordings) {
    for (const [pass, bytes] of recording.spills) spills.set(pass, Math.max(spills.get(pass) ?? 0, bytes))
  }
  // a block's kept frames, their median GPU time, and the GPU's clock over them, NaN without samples
  const blockOf = (recording, index) => {
    const frames = recording.frames.filter((frame) => frame.block === index && kept(frame))
    if (frames.length === 0) return null
    const [first, last] = [frames[0], frames.at(-1)]
    return {
      frames,
      ms: median(frames.map((frame) => frame.busy)),
      mhz: clockOver(recording.samples, first.time, last.end),
    }
  }

  const [head] = recordings
  const baselineBlock = blockOf(head, 0)
  const baseline = baselineBlock?.frames ?? []
  // the share of the baseline's span the GPU spent on the page's work: near 1 when the GPU sets the pace
  const [from, to] = [baseline[0]?.start, baseline.at(-1)?.stop]
  const baselineBusy =
    baseline.length > 0
      ? busyTime(
          head.trace.intervals
            .filter((interval) => interval.end > from && interval.start < to)
            .map((interval) => ({ start: Math.max(interval.start, from), end: Math.min(interval.end, to), key: 0 })),
        ).busy /
        (to - from)
      : Number.NaN
  const frameMs = median(baseline.map((frame) => frame.busy))
  const withPasses = baseline.filter((frame) => frame.passes)
  const keys = [...new Set(withPasses.flatMap((frame) => [...frame.passes.keys()]))]
  const passMs = (passesOf, key) => median(withPasses.map((frame) => passesOf(frame).get(key) ?? 0))
  const passRows = keys
    .map((key) => ({
      label: key,
      ms: passMs((frame) => frame.passes, key),
      channels: Object.fromEntries(
        CHANNELS.map((channel) => [channel, passMs((frame) => frame.channelPasses[channel], key)]),
      ),
      spill: spills.get(key) ?? 0,
    }))
    .sort((a, b) => b.ms - a.ms)

  // each toggle's rounds, over all the recordings
  const roundsOf = new Map()
  for (const recording of recordings) {
    const blocks = recording.log.blocks
      .map((block, index) => ({ ...block, index }))
      .filter((block) => block.name !== null)
    for (const [name, named] of Map.groupBy(blocks, (block) => block.name)) {
      if (!roundsOf.has(name)) roundsOf.set(name, [])
      for (const round of new Set(named.map((block) => block.round))) {
        const blocks = named.filter((block) => block.round === round)
        const on = blockOf(recording, blocks.find((block) => block.on)?.index)
        const off = blockOf(recording, blocks.find((block) => !block.on)?.index)
        if (!on || !off) continue
        const start = blocks[0].initial ? on : off
        roundsOf.get(name).push({ ms: ((on.ms - off.ms) / start.ms) * frameMs, on, off })
      }
    }
  }

  const effects = [...roundsOf].map(([name, rounds]) => {
    const interval = interval95(rounds.map((round) => round.ms))
    return {
      name,
      ms: median(rounds.map((round) => round.ms)),
      // each round's cost
      costs: rounds.map((round) => round.ms),
      rounds: rounds.length,
      interval,
      settled: interval <= tolerance,
      // the rounds whose frames on and off ran at different clocks
      clockMoved: rounds.filter(({ on, off }) => Math.abs(on.mhz - off.mhz) > CLOCK_MOVED * off.mhz).length,
    }
  })

  const frames = recordings.flatMap((recording) => recording.frames)
  // the channels' medians, scaled to add up to the median frame, as medians don't add up
  const channelMs = CHANNELS.map((channel) => median(baseline.map((frame) => frame.channels[channel])))
  const channelSum = channelMs.reduce((sum, value) => sum + value, 0)
  const scale = channelSum > 0 ? frameMs / channelSum : 0
  const contenders = new Map()
  for (const frame of frames) {
    for (const [process, time] of frame.otherShares) contenders.set(process, (contenders.get(process) ?? 0) + time / ns)
  }
  return {
    frames: frames.length,
    recordings: recordings.length,
    rounds: Math.max(0, ...effects.map((effect) => effect.rounds)),
    contended: frames.filter((frame) => frame.others >= CONTENDED_MS).length,
    contenders: [...contenders].sort((a, b) => b[1] - a[1]),
    frameMs,
    // the page's frames a second, from the time between its frames' starts
    fps: 1e9 / median(baseline.map((frame) => frame.stop - frame.start)),
    channels: Object.fromEntries(CHANNELS.map((channel, i) => [channel, channelMs[i] * scale])),
    // the GPU's clock over the baseline, which the fps comes from, NaN without samples
    baselineMhz: baselineBlock?.mhz ?? Number.NaN,
    baselineBusy,
    passes: passRows,
    passFrames: withPasses.length,
    baselineFrames: baseline.length,
    blockFrames: BLOCK_FRAMES - SKIP_FRAMES,
    tolerance,
    effects,
    thermal: recordings.flatMap((recording) => recording.trace.thermal),
  }
}

/**
 * Records the page's frames with Instruments in whole rounds, and summarizes them (summarizeTrace). The first
 * recording, `output`, holds a baseline and `minRounds` rounds of each toggle off and on; each next one two rounds
 * more of each toggle that hasn't settled within ±`tolerance` ms and that two rounds as spread out would settle, until
 * `maxRounds`. A recording can't be read until it is saved, hence one per step; the later ones are deleted once read.
 * The page pauses while each is saved and read.
 * `label()` starts labelling the page's passes, as `{ passes, dispose() }`. `lowSpace()` tells whether the disk ran
 * low: xctrace then saves a trace short of its tables without an error.
 *
 * With `clock`, powermetrics samples the GPU's clock as it records (see startSudo).
 *
 * `alongside` is work that needs the GPU but not the page, as `{ start(saved), wait() }`: start() begins it once, as
 * the first recording saves, or as it's read on a Mac with less than SAVE_MEMORY, with `saved`, which resolves once
 * xctrace has saved it, as Instruments holds the GPU's profiler until then. wait() resolves once the work is done, and
 * is awaited before the page runs again, a failed run's too.
 *
 * Returns `{ summary, missing, gpu, work }`: the lines for tables a recording left empty, the GPU's clock over all
 * of them (summarizeGpu's summary, `{ error }`, or null without `clock`), and their GPU work (workOf).
 */
export async function traceEffects(page, toggles, options) {
  const { output, pid, clock = false, label, group, timeout = 120_000, log = () => {} } = options
  const { lowSpace = () => false, minRounds = 3, maxRounds = minRounds, tolerance = 0.1, alongside } = options
  let started = false
  const begin = (saving) => {
    if (!alongside || started) return
    started = true
    alongside.start(saving.then(() => {}, () => {}))
  }
  const atSave = totalmem() >= SAVE_MEMORY
  const chunks = []
  const missing = []
  let pending = toggles
  let round = 0
  try {
    for (;;) {
      const first = chunks.length === 0
      const rounds = first ? Math.min(minRounds, maxRounds) : Math.min(2, maxRounds - round)
      const path = first ? output : output.replace(/(\.trace)?$/, `-${chunks.length + 1}.trace`)
      page.resume()
      const recording = await startTrace(path, { pid, clock })
      const labels = label()
      const frameLog = logFrames(page, labels)
      let stopped
      let recorded = false
      try {
        const baselineFrames = first ? BASELINE_FRAMES : 0
        await recordFrames(page, pending, frameLog, { rounds, firstRound: round, baselineFrames, timeout })
        recorded = true
      } finally {
        stopped = await stopRecording(page, recording, frameLog, labels, log, recorded && atSave ? begin : null)
      }
      begin(Promise.resolve())
      log('Reading the trace')
      let trace
      try {
        trace = await readTrace(path, { pid })
      } catch (error) {
        if (error.constructor !== Error) throw error
        throw new Error([error.message, ...stopped.issues.map((issue) => `xctrace reported ${issue}`)].join('\n  '))
      }
      for (const line of missingTables(trace, stopped.issues, lowSpace())) {
        if (!missing.includes(line)) missing.push(line)
      }
      if (!first) rmSync(path, { recursive: true, force: true })
      chunks.push({ trace, log: frameLog, passes: labels.passes, gpu: stopped.gpu })
      round += rounds
      let summary
      try {
        summary = summarizeTrace(chunks, { group, tolerance })
      } catch (error) {
        throw new Error([error.message, ...missing].join('\n  '))
      }
      const more = Math.min(2, maxRounds - round)
      // the toggles more rounds can settle, if their rounds stay as spread out
      pending = toggles.filter((toggle) => {
        const effect = summary.effects.find((other) => other.name === toggle.name)
        return !effect || (!effect.settled && intervalAfter(effect, more) <= tolerance)
      })
      if (started) await alongside.wait()
      if (pending.length === 0 || more <= 0) {
        page.resume()
        return { summary, missing, gpu: gpuOver(chunks), work: workOf(chunks, group) }
      }
      const names = pending.map((toggle) => toggle.name).join(', ')
      log(`Recording ${more} more rounds of ${names}`, { still: true })
    }
  } catch (error) {
    if (started) await alongside.wait()
    throw error
  }
}

// Ends a recording's frame log and labels, pauses the page and stops the recording: startTrace's `stop()` result.
// `onSave(saving)` runs as xctrace starts saving, with that result.
async function stopRecording(page, recording, frameLog, labels, log, onSave = null) {
  frameLog.stop()
  labels.dispose()
  log('Saving the trace')
  // the page's frames would only compete with xctrace for the CPU, the GPU and memory as it saves and reads
  await Promise.race([page.pause(), new Promise((resolve) => setTimeout(resolve, 2000))])
  // stop() stops the recording before it first waits
  const stopping = recording.stop()
  onSave?.(stopping)
  return stopping
}

/**
 * Records COUNTER_MS of the page's GPU time, at `frameMs` a frame, with the GPU's performance counters into the trace
 * `output`, deleted once read, and returns what keeps each pass busiest (limitsOf), by pass label. Takes traceEffects'
 * options.
 */
export async function traceCounters(page, options) {
  const { output, pid, label, group = (text) => text, frameMs = 0, timeout = 120_000, log = () => {} } = options
  if (existsSync(output)) throw new Error(`${output} already exists`)
  const [fewest, most] = COUNTER_FRAMES
  const frames = Math.min(most, Math.max(fewest, Math.ceil(COUNTER_MS / frameMs) || most))
  page.resume()
  try {
    const recording = await startTrace(output, { pid, template: COUNTERS_TEMPLATE })
    const labels = label()
    const frameLog = logFrames(page, labels)
    try {
      await recordFrames(page, [], frameLog, { baselineFrames: frames, timeout })
    } finally {
      await stopRecording(page, recording, frameLog, labels, log)
    }
    log('Reading the counters')
    // the counters' samples, kept as numbers: a few frames make hundreds of thousands
    const samples = { time: [], id: [], value: [] }
    const stream = {
      'gpu-counter-value': (row) => {
        samples.time.push(number(row.timestamp))
        samples.id.push(number(row['counter-id']))
        samples.value.push(number(row.value))
      },
    }
    const extra = ['gpu-counter-info', 'gpu-counter-value']
    const trace = await readTrace(output, { pid, extra, stream })
    const failure = trace.failures.get('gpu-counter-value')
    if (failure) throw new Error(`xctrace couldn't export the counters: ${failure}`)
    const names = new Map()
    for (const row of trace.tables.get('gpu-counter-info')) {
      if (row.name?.fmt) names.set(number(row['counter-id']), row.name.fmt)
    }
    const { intervals } = passIntervals(trace, frameLog, labels.passes, group)
    return limitsOf(intervals, trace.others, samples, names)
  } finally {
    rmSync(output, { recursive: true, force: true })
    page.resume()
  }
}

/**
 * What keeps each pass busiest, from the counters' `samples` (`{ time, id, value }`, arrays) and their `names` by ID: a
 * Map from each pass label in `intervals` (passIntervals') to `{ limiters, occupancy }`, its LIMITERS as `{ name,
 * value }` from the highest, and OCCUPANCY, in %. The counters cover the whole GPU, so a sample counts toward the
 * passes running as it was taken, none while another process's work ran, and a pass's value comes from its samples
 * with no other pass running, when there are CLEAN_SAMPLES of them. The Map's `shared` counts the samples of the
 * page's passes left out as another process's work ran too.
 */
function limitsOf(intervals, others, samples, names) {
  const wanted = new Map([...names].filter(([, name]) => name in LIMITERS || name === OCCUPANCY))
  const order = samples.time.map((_, i) => i).filter((i) => wanted.has(samples.id[i]))
  order.sort((a, b) => samples.time[a] - samples.time[b])
  const byStart = [...intervals, ...others.map((other) => ({ ...other, pass: null }))].sort((a, b) => a.start - b.start)
  // per pass and counter: the sum and count of its samples alone, and of all its samples, each a share
  const sums = new Map()
  let shared = 0
  let next = 0
  let active = []
  for (let i = 0; i < order.length; ) {
    const time = samples.time[order[i]]
    let j = i
    while (j < order.length && samples.time[order[j]] === time) j++
    while (next < byStart.length && byStart[next].start <= time) active.push(byStart[next++])
    active = active.filter((interval) => interval.end >= time)
    const passes = new Set(active.map((interval) => interval.pass))
    if (passes.has(null) && passes.size > 1) shared++
    if (passes.size > 0 && !passes.has(null)) {
      for (const pass of passes) {
        if (!sums.has(pass)) sums.set(pass, new Map())
        const counters = sums.get(pass)
        for (let k = i; k < j; k++) {
          const id = samples.id[order[k]]
          const value = samples.value[order[k]]
          const sum = counters.get(id) ?? { alone: 0, aloneCount: 0, all: 0, weight: 0 }
          if (passes.size === 1) {
            sum.alone += value
            sum.aloneCount++
          }
          sum.all += value / passes.size
          sum.weight += 1 / passes.size
          counters.set(id, sum)
        }
      }
    }
    i = j
  }
  const limits = new Map()
  for (const [pass, counters] of sums) {
    const values = new Map()
    for (const [id, sum] of counters) {
      const value = sum.aloneCount >= CLEAN_SAMPLES ? sum.alone / sum.aloneCount : sum.all / sum.weight
      values.set(wanted.get(id), value)
    }
    const limiters = Object.entries(LIMITERS)
      .filter(([name]) => Number.isFinite(values.get(name)))
      .map(([name, label]) => ({ name: label, value: values.get(name) }))
      .sort((a, b) => b.value - a.value)
    limits.set(pass, { limiters, occupancy: values.get(OCCUPANCY) ?? Number.NaN })
  }
  return Object.assign(limits, { shared })
}

/**
 * Each recording's GPU work, for format/chrome-trace.js, in ns from the first recording's start: its frames, each until
 * the next starts, with their block in `log.blocks`, the page's GPU intervals with their channel, frame and pass, and
 * other processes' GPU intervals with their process.
 */
export function workOf(chunks, group = (label) => label) {
  let origin = null
  return chunks.map(({ trace, log, passes }) => {
    const { starts, gap, intervals } = passIntervals(trace, log, passes, group)
    // the trace's start on Node's clock, as passIntervals matched it, which every recording shares
    const epoch = log.frames[0].time - BigInt(starts[0])
    origin ??= epoch
    const offset = Number(epoch - origin)
    const shift = (interval) => ({ ...interval, start: offset + interval.start, end: offset + interval.end })
    const frames = log.frames.map((frame, i) => ({
      block: log.blocks[frame.block],
      start: offset + starts[i],
      end: offset + (starts[i + 1] ?? starts[i] + gap),
    }))
    return { frames, intervals: intervals.map(shift), others: trace.others.map(shift) }
  })
}

// The GPU's clock over all the recordings: summarizeGpu's summary, the first `{ error }`, or null without powermetrics.
function gpuOver(chunks) {
  const gpus = chunks.map((chunk) => chunk.gpu).filter(Boolean)
  if (gpus.length === 0) return null
  const samples = gpus.flatMap((gpu) => gpu.samples ?? [])
  return samples.length > 0 ? summarizeGpu(samples) : gpus.find((gpu) => gpu.error)
}
