/**
 * The GPU's own timing of a page's passes from WebGPU timestamp queries, where Instruments can't record: on Windows
 * (Dawn on D3D12, or Vulkan) and on Linux (Dawn on Vulkan). It stands in for what trace.js reads from xctrace, and
 * gives a recording in the same shape as trace.js' readTrace, so the same summary, report and Chrome trace follow.
 *
 *   const timer = installTimer() // before the page requests its adapter
 *   timer.start()                // the page's passes from now on are timed
 *   const trace = await timer.stop() // readTrace's shape: commits, encoders, intervals, epochs
 *
 * Every render and compute pass the page begins while the timer runs gets `timestampWrites` into a query set of the
 * timer's own, unless the page times that pass itself. Each command buffer's queries are resolved and read back in a
 * command buffer of the timer's, submitted right after the page's, so the page's own command buffers stay as they are.
 *
 * The timestamps run on the GPU's clock. They're put on Node's hrtime with the offset that puts every command buffer's
 * first pass at or after the moment it was submitted, the tightest such offset: the passes keep their exact durations
 * and gaps, and their frames come from when the page submitted them, as with Instruments.
 *
 * Render passes run on one channel, `Render`: timestamps can't split them into vertex and fragment work.
 */
import { globals } from 'webgpu'

const nodeProcess = globalThis.process
const CHUNK_PASSES = 64 // passes per query set: an encoder with more takes another
export const CHANNELS = ['Render', 'Compute']

export function installTimer() {
  const { GPUAdapter, GPUDevice, GPUCommandEncoder, GPUQueue } = globals
  const devices = new WeakMap() // device → its state
  const queues = new WeakMap() // queue → its device's state
  const encoderDevice = new WeakMap() // command encoder → its device's state
  const encoderRecord = new WeakMap() // command encoder → its passes
  const bufferRecord = new WeakMap() // command buffer → its encoder's passes
  const adapters = []
  let session = null // the recording, while the timer runs
  let encoders = 0
  let commandBuffers = 0
  let overrode = false // whether the timer took over the page's own timestampWrites
  let supported = null // whether the page's device could time its passes, null before it has one

  const { requestDevice } = GPUAdapter.prototype
  GPUAdapter.prototype.requestDevice = async function (descriptor = {}) {
    const can = this.features?.has?.('timestamp-query') ?? false
    const required = [...(descriptor?.requiredFeatures ?? [])]
    if (can && !required.includes('timestamp-query')) required.push('timestamp-query')
    const device = await requestDevice.call(this, { ...descriptor, requiredFeatures: required })
    const state = { device, pool: [], timed: can && device.features.has('timestamp-query'), gpu: adapterName(this) }
    supported = supported || state.timed
    adapters.push(state.gpu)
    devices.set(device, state)
    queues.set(device.queue, state)
    return device
  }

  const { createCommandEncoder } = GPUDevice.prototype
  GPUDevice.prototype.createCommandEncoder = function (...args) {
    const encoder = createCommandEncoder.apply(this, args)
    const state = devices.get(this)
    if (state) encoderDevice.set(encoder, state)
    return encoder
  }

  // a query set, its resolve buffer and its readback buffer, from the device's pool
  const takeChunk = (state) => {
    const free = state.pool.pop()
    if (free) {
      free.used = 0
      return free
    }
    const { device } = state
    const count = CHUNK_PASSES * 2
    return {
      used: 0,
      querySet: device.createQuerySet({ type: 'timestamp', count, label: 'webgpu-trace timestamps' }),
      resolve: device.createBuffer({
        size: count * 8,
        usage: globals.GPUBufferUsage.QUERY_RESOLVE | globals.GPUBufferUsage.COPY_SRC,
        label: 'webgpu-trace resolve',
      }),
      read: device.createBuffer({
        size: count * 8,
        usage: globals.GPUBufferUsage.MAP_READ | globals.GPUBufferUsage.COPY_DST,
        label: 'webgpu-trace readback',
      }),
    }
  }

  for (const [name, kind] of [
    ['beginRenderPass', 'render'],
    ['beginComputePass', 'compute'],
  ]) {
    const original = GPUCommandEncoder.prototype[name]
    GPUCommandEncoder.prototype[name] = function (descriptor = {}) {
      if (!session) return original.call(this, descriptor)
      const state = encoderDevice.get(this)
      if (!encoderRecord.has(this)) encoderRecord.set(this, { state, passes: [], chunks: [] })
      const record = encoderRecord.get(this)
      const pass = { encoder: ++encoders, kind, chunk: null, index: -1 }
      record.passes.push(pass)
      // a device without timestamps leaves the pass untimed, but it still counts in order
      if (!state?.timed) return original.call(this, descriptor)
      // a pass the page times itself, as three.js does with trackTimestamp, is timed into the timer's queries instead:
      // a pass takes one set of timestampWrites, and the page then reads zeros for it while the timer runs
      if (descriptor?.timestampWrites) overrode = true
      let chunk = record.chunks.at(-1)
      if (!chunk || chunk.used >= CHUNK_PASSES * 2) {
        chunk = takeChunk(state)
        record.chunks.push(chunk)
      }
      pass.chunk = chunk
      pass.index = chunk.used
      chunk.used += 2
      const timestampWrites = {
        querySet: chunk.querySet,
        beginningOfPassWriteIndex: pass.index,
        endOfPassWriteIndex: pass.index + 1,
      }
      return original.call(this, { ...descriptor, timestampWrites })
    }
  }

  const { finish } = GPUCommandEncoder.prototype
  GPUCommandEncoder.prototype.finish = function (...args) {
    const buffer = finish.apply(this, args)
    const record = encoderRecord.get(this)
    if (record) bufferRecord.set(buffer, record)
    return buffer
  }

  const { submit } = GPUQueue.prototype
  GPUQueue.prototype.submit = function (buffers) {
    const time = nodeProcess.hrtime.bigint()
    const result = submit.call(this, buffers)
    const state = queues.get(this)
    const records = [...(buffers ?? [])].map((buffer) => bufferRecord.get(buffer))
    // command buffers without passes still count: Dawn's own and the page's copies run in them
    const own = session
    if (!state) return result
    const chunks = []
    for (const record of records) {
      if (!own) {
        // encoded while recording, submitted after it: the chunks go back unread
        if (record) state.pool.push(...record.chunks)
        continue
      }
      const commandBuffer = ++commandBuffers
      own.commits.push({ time: Number(time - own.epoch), commandBuffer, state })
      for (const pass of record?.passes ?? []) {
        own.encoders.push({ encoder: pass.encoder, commandBuffer, label: pass.kind === 'compute' ? 'Compute' : 'Render' })
      }
      if (record?.chunks.length) chunks.push({ commandBuffer, record })
    }
    if (chunks.length === 0) return result
    const encoder = createCommandEncoder.call(state.device, { label: 'webgpu-trace resolve' })
    for (const { record } of chunks) {
      for (const chunk of record.chunks) {
        encoder.resolveQuerySet(chunk.querySet, 0, chunk.used, chunk.resolve, 0)
        encoder.copyBufferToBuffer(chunk.resolve, 0, chunk.read, 0, chunk.used * 8)
      }
    }
    submit.call(this, [finish.call(encoder)])
    for (const { commandBuffer, record } of chunks) {
      const reads = record.chunks.map(async (chunk) => {
        await chunk.read.mapAsync(globals.GPUMapMode.READ, 0, chunk.used * 8)
        const stamps = new BigUint64Array(chunk.read.getMappedRange(0, chunk.used * 8).slice(0))
        chunk.read.unmap()
        state.pool.push(chunk)
        return { chunk, stamps }
      })
      own.pending.push(
        Promise.all(reads).then((read) => {
          const stampsOf = new Map(read.map(({ chunk, stamps }) => [chunk, stamps]))
          for (const pass of record.passes) {
            if (!pass.chunk) continue
            const stamps = stampsOf.get(pass.chunk)
            const begin = stamps[pass.index]
            const end = stamps[pass.index + 1]
            // a driver may write 0, or wrap, for a pass it couldn't time
            if (begin === 0n || end < begin) continue
            own.raw.push({ commandBuffer, encoder: pass.encoder, kind: pass.kind, begin, end, state })
          }
        }),
      )
    }
    return result
  }

  return {
    /** Whether the page's device times its passes: null before it has one. */
    get supported() {
      return supported
    },
    /** Whether the timer took over passes the page timed itself, as three.js' trackTimestamp does. */
    get overrode() {
      return overrode
    },
    /** The GPUs the page's devices run on, as Dawn names them. */
    get gpus() {
      return [...new Set(adapters.filter(Boolean))]
    },
    /** Starts timing the page's passes. */
    start() {
      if (session) throw new Error('the timer already runs')
      session = { epoch: nodeProcess.hrtime.bigint(), commits: [], encoders: [], raw: [], pending: [] }
    },
    /**
     * Stops timing, waits for the last timestamps and resolves with the recording, as trace.js' readTrace gives one:
     * times in ns from its start.
     */
    async stop() {
      const own = session
      session = null
      if (!own) throw new Error("the timer doesn't run")
      await Promise.all(own.pending)
      // the offset from each device's GPU clock to the recording's: every command buffer's first pass at or after its
      // submit
      const firsts = new Map() // commandBuffer → its earliest begin
      for (const stamp of own.raw) {
        const first = firsts.get(stamp.commandBuffer)
        if (first === undefined || stamp.begin < first) firsts.set(stamp.commandBuffer, stamp.begin)
      }
      const offsets = new Map() // state → offset as a bigint, recording ns minus GPU ns
      for (const { time, commandBuffer, state } of own.commits) {
        const first = firsts.get(commandBuffer)
        if (first === undefined) continue
        const offset = BigInt(time) - first
        if (!offsets.has(state) || offset > offsets.get(state)) offsets.set(state, offset)
      }
      const intervals = own.raw
        .map(({ commandBuffer, encoder, kind, begin, end, state }) => ({
          commandBuffer,
          encoder,
          channel: kind === 'compute' ? 'Compute' : 'Render',
          start: Number(begin + offsets.get(state)),
          end: Number(end + offsets.get(state)),
        }))
        .sort((a, b) => a.start - b.start)
      return {
        epochs: [own.epoch],
        commits: own.commits.map(({ time, commandBuffer }) => ({ time, commandBuffer })),
        encoders: own.encoders,
        intervals,
        spills: [],
        others: [],
        thermal: [],
        tables: new Map(),
        failures: new Map(),
      }
    },
  }
}

// The adapter's GPU as people name it, like `NVIDIA GeForce RTX 4070 (D3D12)`, or null.
function adapterName(adapter) {
  const info = adapter.info ?? {}
  const name = info.description || [info.vendor, info.architecture].filter(Boolean).join(' ')
  const backend = info.backend || ''
  if (!name) return null
  return backend && !name.includes(backend) ? `${name} (${backend})` : name
}
