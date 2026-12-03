/**
 * The recordings' GPU work in Chrome's trace event format, which the Performance panel of Chrome DevTools opens, as
 * Perfetto does: the page's frames inside the blocks the effects ran in, each GPU channel's intervals named after
 * their passes, and other processes' GPU work.
 *
 *   writeFileSync('/tmp/page.json', JSON.stringify(formatChromeTrace(work, { page: 'index.html' })))
 */

// the processes, in order: DevTools names a trace's tracks after their process and thread
const PAGE = 1
const GPU = 2
const OTHERS = 3
const CHANNELS = ['Vertex', 'Fragment', 'Render', 'Compute']
const CATEGORY = 'webgpu-trace'

/**
 * traceEffects' `work` as `{ traceEvents }`, complete events in µs. DevTools nests the events of a track by time,
 * so intervals that overlap on one, as a channel's can, go on tracks of their own, numbered after the first.
 */
export function formatChromeTrace(work, { page = 'Page' } = {}) {
  const events = []
  const meta = []
  let tid = 0
  const track = (pid, name) => {
    tid++
    meta.push({ name: 'thread_name', ph: 'M', ts: 0, pid, tid, args: { name } })
    meta.push({ name: 'thread_sort_index', ph: 'M', ts: 0, pid, tid, args: { sort_index: tid } })
    return tid
  }
  const complete = (pid, tid, { name, start, end, args }) =>
    events.push({ name, cat: CATEGORY, ph: 'X', ts: start / 1000, dur: (end - start) / 1000, pid, tid, args })

  // blocks and frames nest by construction: a block spans its frames, each until the next starts
  const frames = track(PAGE, 'Frames')
  const lanes = new Map() // `${pid}\0${name}` → { pid, name, items }
  const add = (pid, name, item) => {
    const key = `${pid}\0${name}`
    if (!lanes.has(key)) lanes.set(key, { pid, name, items: [] })
    lanes.get(key).items.push(item)
  }
  let first = 0
  for (const recording of work) {
    recording.frames.forEach((frame, i) => {
      if (frame.block !== recording.frames[i - 1]?.block) {
        let last = i
        while (recording.frames[last + 1]?.block === frame.block) last++
        const { name, on, round, warm } = frame.block
        const block =
          name === null
            ? { name: warm ? 'Uncapped, as the GPU clocks up' : 'As the page runs' }
            : { name: `${name} ${on ? 'on' : 'off'}`, args: { round: round + 1 } }
        complete(PAGE, frames, { ...block, start: frame.start, end: recording.frames[last].end })
      }
      complete(PAGE, frames, { name: 'Frame', start: frame.start, end: frame.end, args: { frame: first + i + 1 } })
    })
    for (const { channel, pass, frame, start, end } of recording.intervals) {
      add(GPU, channel, { name: pass, start, end, args: { frame: first + frame + 1 } })
    }
    for (const { process, start, end } of recording.others) add(OTHERS, process, { name: process, start, end })
    first += recording.frames.length
  }
  const rank = ({ pid, name }) => pid * 100 + (CHANNELS.includes(name) ? CHANNELS.indexOf(name) : CHANNELS.length)
  for (const { pid, name, items } of [...lanes.values()].sort((a, b) => rank(a) - rank(b))) {
    items.sort((a, b) => a.start - b.start)
    const ends = []
    const tids = []
    for (const item of items) {
      let lane = ends.findIndex((end) => end <= item.start)
      if (lane < 0) {
        lane = ends.push(0) - 1
        tids.push(track(pid, lane === 0 ? name : `${name} ${lane + 1}`))
      }
      ends[lane] = item.end
      complete(pid, tids[lane], item)
    }
  }
  const processes = [
    [PAGE, page],
    [GPU, 'GPU'],
    [OTHERS, 'Other processes on the GPU'],
  ]
  for (const [pid, name] of processes) {
    meta.unshift({ name: 'process_name', ph: 'M', ts: 0, pid, tid: 0, args: { name } })
    meta.unshift({ name: 'process_sort_index', ph: 'M', ts: 0, pid, tid: 0, args: { sort_index: pid } })
  }
  return { traceEvents: [...meta, ...events] }
}
