/**
 * The report's notes and warnings, from a trace's summary (trace.js summarizeTrace) and the GPU's clock
 * (summarizeGpu).
 */

/** The report's line on the GPU's clock: summarizeGpu's summary, `{ error }`, or null where sudo isn't available. */
export function gpuClockNote(gpu) {
  if (!gpu) return "GPU clock not measured: powermetrics runs only as root, and sudo isn't available here."
  if (gpu.error) return `GPU clock not measured: ${gpu.error}`
  const parts = [`busy ${gpu.residency.toFixed(0)}% of the time`]
  if (Number.isFinite(gpu.frequency)) {
    const of = Number.isFinite(gpu.maxFrequency) ? ` of up to ${gpu.maxFrequency.toFixed(0)}` : ''
    parts.push(`at ${gpu.frequency.toFixed(0)}${of} MHz`)
  }
  if (Number.isFinite(gpu.power)) parts.push(`drawing ${(gpu.power / 1000).toFixed(1)} W`)
  return `The GPU was ${parts.join(', ')}.`
}

/** The report's line on effects that didn't settle and on recordings past the first, or null for neither. */
export function recordingsNote(summary) {
  const unsettled = summary.effects.filter((effect) => !effect.settled).map((effect) => effect.name)
  if (summary.recordings < 2) {
    if (unsettled.length === 0) return null
    const varied = `${unsettled.join(', ')} varied by more than ±${summary.tolerance} ms`
    return `${varied}, too much for 2 more rounds to settle.`
  }
  const recorded = `Recorded ${summary.recordings} times`
  if (unsettled.length === 0) return `${recorded}, until every effect was within ±${summary.tolerance} ms.`
  return `${recorded}: ${unsettled.join(', ')} still varied by more than ±${summary.tolerance} ms.`
}

/** The report's warning on effects whose frames off and on ran at different GPU clocks, or null. */
export function clockWarning(summary) {
  const moved = summary.effects.filter((effect) => effect.clockMoved > 0)
  if (moved.length === 0) return null
  const { length } = summary.effects
  const which = moved.length === length ? 'every effect' : `${moved.length} of ${length} effects`
  return `The GPU's clock changed while ${which} switched, which skews their costs.`
}
