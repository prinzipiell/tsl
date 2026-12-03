/**
 * Captures one frame of a project's page to a .gputrace, in a process of its own, for capture.js captureInChild: Metal
 * capture stays on for as long as a process with it runs, so the run that times the page never turns it on. It runs
 * its main run loop throughout, opens the page as webgpu-trace does, runs it to the frames that run's settles ended at,
 * clicking what it's told to after the first, and captures the next frame with the passes labelled, its frames paced
 * as the run's are. Run with MTL_CAPTURE_ENABLED=1 and its options as JSON, in the project:
 *
 *   node capture-page.js '{"page":"index.html","output":"/tmp/page.gputrace","frames":[180],"width":1440,…}'
 */
import { captureFrame, pumpRunLoop } from './capture.js'
import { clickText } from './effects.js'
import { catchRenderer, labelPasses } from './passes.js'

// the page deletes the global `process` when it opens
const nodeProcess = process
const options = JSON.parse(nodeProcess.argv[2])
const { page: url, output, frames, click, timeout } = options
for (const method of ['log', 'info', 'debug', 'warn', 'error', 'table', 'dir', 'group', 'groupCollapsed', 'groupEnd']) {
  console[method] = () => {}
}
const caught = catchRenderer()
const { CACHE } = await import('./node-page/files.js')
// from before the page's Metal device, which links this process to gputoolsserviced
const stopPumping = pumpRunLoop(CACHE)
const { openPage } = await import('./node-page/index.js')
const page = await openPage(url, {
  width: options.width,
  height: options.height,
  pixelRatio: options.pixelRatio,
  clock: options.clock,
  framesInFlight: options.framesInFlight,
  report: () => {},
  gpuFlags: options.gpuFlags,
})
try {
  await page.load({ timeout })
  for (const [i, frame] of frames.entries()) {
    if (i > 0) clickText(click)
    await page.waitFor(() => page.frames >= frame, { timeout })
  }
  const labels = labelPasses(page, caught.renderer)
  try {
    await captureFrame(page, output, { cache: CACHE, timeout })
  } finally {
    labels.dispose()
  }
} catch (error) {
  nodeProcess.stderr.write(`${error?.message ?? error}\n`)
  nodeProcess.exitCode = 1
} finally {
  stopPumping()
  page.close()
  nodeProcess.exit()
}
