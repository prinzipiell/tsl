/**
 * trace.js' traceEffects where Instruments can't record, on Windows and Linux: the page's passes timed with WebGPU
 * timestamp queries (gpu-timer.js), in the same rounds, and summarized and laid out for the Chrome trace by the same
 * code, trace.js' summarizeTrace and workOf.
 *
 *   const timer = installTimer() // before the page requests its adapter
 *   const { summary, missing, gpu, work } = await traceEffects(page, toggles, { timer, label, group: passGroup })
 *
 * Nothing is saved to disk: a recording is read as soon as it ends, so the page pauses only for its last timestamps.
 */
import { CHANNELS } from './gpu-timer.js'
import {
  BASELINE_FRAMES,
  intervalAfter,
  logFrames,
  recordFrames,
  summarizeTrace,
  useChannels,
  workOf,
} from './trace.js'

/**
 * Records the page's frames in whole rounds and summarizes them, as trace.js' traceEffects: a baseline and `minRounds`
 * rounds of each toggle off and on, then two rounds more of each toggle that hasn't settled within ±`tolerance` ms and
 * that two rounds as spread out would settle, until `maxRounds`. Returns `{ summary, missing, gpu, work }`, `gpu` null:
 * the GPU's clock isn't sampled here.
 */
export async function traceEffects(page, toggles, options) {
  const { timer, label, group, timeout = 120_000, log = () => {} } = options
  const { minRounds = 3, maxRounds = minRounds, tolerance = 0.1 } = options
  useChannels(CHANNELS)
  const chunks = []
  let pending = toggles
  let round = 0
  for (;;) {
    const first = chunks.length === 0
    const rounds = first ? Math.min(minRounds, maxRounds) : Math.min(2, maxRounds - round)
    page.resume()
    timer.start()
    const labels = label()
    const frameLog = logFrames(page, labels)
    let trace
    try {
      const baselineFrames = first ? BASELINE_FRAMES : 0
      await recordFrames(page, pending, frameLog, { rounds, firstRound: round, baselineFrames, timeout })
    } finally {
      frameLog.stop()
      labels.dispose()
      log('Reading the timestamps')
      await Promise.race([page.pause(), new Promise((resolve) => setTimeout(resolve, 2000))])
      trace = await timer.stop()
    }
    if (trace.intervals.length === 0) {
      throw new Error("the GPU returned no timestamps for the page's passes: its driver may not support timestamp queries")
    }
    chunks.push({ trace, log: frameLog, passes: labels.passes, gpu: null })
    round += rounds
    const summary = summarizeTrace(chunks, { group, tolerance })
    const more = Math.min(2, maxRounds - round)
    pending = toggles.filter((toggle) => {
      const effect = summary.effects.find((other) => other.name === toggle.name)
      return !effect || (!effect.settled && intervalAfter(effect, more) <= tolerance)
    })
    if (pending.length === 0 || more <= 0) {
      page.resume()
      return { summary, missing: [], gpu: null, work: workOf(chunks, group) }
    }
    log(`Recording ${more} more rounds of ${pending.map((toggle) => toggle.name).join(', ')}`, { still: true })
  }
}
