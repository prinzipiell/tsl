/**
 * The most threads a threadgroup of each of the page's compute pipelines holds, from Metal as Dawn builds them: below
 * the GPU's most, 1024, when the kernel's threads use so many registers that fewer of them fit on a core, which then
 * runs fewer at once. GPUs that allocate registers as threads run, like the M5 Pro's, keep the most for every kernel.
 *
 *   const watch = watchPipelines(cache) // before the page builds its pipelines; null where Metal can't be watched
 *   const labels = labelPasses(page, renderer) // its compute passes list the pipelines they set
 *   watch.threads(labels.passes, group) // Map from each pass row held to fewer threads to the fewest of its kernels
 *
 * Pipelines of the same label are told apart by a number, which their Metal labels end with while Dawn builds them;
 * each pipeline then gets back the page's own label.
 */
import { globals } from 'webgpu'
import { addon } from './capture.js'

const TAG = ' #webgpu-trace-'

export function watchPipelines(cache) {
  const metal = addon(cache)
  if (!metal.watchPipelines()) return null
  const numbers = new WeakMap() // pipeline → its number
  let count = 0
  const build = (original) =>
    function (descriptor) {
      const number = ++count
      const label = descriptor?.label ?? ''
      const settle = (pipeline) => {
        numbers.set(pipeline, number)
        pipeline.label = label
        return pipeline
      }
      const result = original.call(this, { ...descriptor, label: `${label}${TAG}${number}` })
      return typeof result?.then === 'function' ? result.then(settle) : settle(result)
    }
  const { prototype } = globals.GPUDevice
  for (const name of ['createComputePipeline', 'createComputePipelineAsync']) prototype[name] = build(prototype[name])

  // `passes` as labelPasses lists them, rows named by `group`
  const threads = (passes, group) => {
    const { max, pipelines } = JSON.parse(metal.pipelines())
    const byNumber = new Map()
    for (const { label, threads } of pipelines) {
      const at = label.lastIndexOf(TAG)
      if (at >= 0) byNumber.set(Number(label.slice(at + TAG.length)), threads)
    }
    const rows = new Map()
    for (const pass of passes) {
      for (const pipeline of pass.pipelines ?? []) {
        const held = byNumber.get(numbers.get(pipeline))
        if (!(held < max)) continue
        const row = group(pass.label)
        rows.set(row, Math.min(rows.get(row) ?? max, held))
      }
    }
    return rows
  }
  return { threads }
}
