/**
 * The passes a page runs, in order, as `{ kind, label }`, to match them in the trace: a three.js renderer's named after
 * its scenes and render targets, any other page's by their own WebGPU labels. Compute passes also have `pipelines`, the
 * set of pipelines they run.
 *
 *   const labels = labelPasses(page, renderer) // labels.passes grows as the page renders
 *   labels.dispose()
 */

// Wraps methods, `target[name] = make(original)`, until `dispose()`.
function wrapper() {
  const restores = []
  const wrap = (target, name, make) => {
    const original = target?.[name]
    if (typeof original !== 'function') return
    const own = Object.prototype.hasOwnProperty.call(target, name)
    target[name] = make(original)
    restores.push(() => {
      if (own) target[name] = original
      else delete target[name]
    })
  }
  const dispose = () => {
    for (const restore of restores.reverse()) restore()
  }
  return { wrap, dispose }
}

// Gives `pass` the pipelines its compute pass `encoder` sets, through its prototype's setPipeline, wrapped by `wrap`
// once for each prototype.
function pipelinesOf(wrap) {
  const passOf = new WeakMap() // compute pass encoder → its pass
  const wrapped = new WeakSet()
  return (encoder, pass) => {
    pass.pipelines = new Set()
    passOf.set(encoder, pass)
    const prototype = Object.getPrototypeOf(encoder)
    if (!prototype || wrapped.has(prototype)) return
    wrapped.add(prototype)
    wrap(
      prototype,
      'setPipeline',
      (original) =>
        function (pipeline) {
          passOf.get(this)?.pipelines.add(pipeline)
          return original.call(this, pipeline)
        },
    )
  }
}

/**
 * Catches the first three.js WebGPURenderer the page makes, from whatever copy of three it loads, bundled or not: its
 * constructor sets `this.isWebGPURenderer = true`, which a setter on Object.prototype catches once. `onScene(scene)`
 * sees each scene it renders. Returns `{ renderer }`, null until the page makes one: set it up before the page loads.
 */
export function catchRenderer(onScene = () => {}) {
  const caught = { renderer: null }
  Object.defineProperty(Object.prototype, 'isWebGPURenderer', {
    configurable: true,
    set(value) {
      delete Object.prototype.isWebGPURenderer
      this.isWebGPURenderer = value
      if (value !== true) return
      caught.renderer = this
      const { render } = this
      this.render = function (scene, ...rest) {
        onScene(scene)
        return render.call(this, scene, ...rest)
      }
    },
  })
  return caught
}

/** The passes `renderer` (three.js), or else the page, runs; `dispose()` removes the wrappers. */
export const labelPasses = (page, renderer) => (renderer ? threePasses(renderer) : webgpuPasses(page))

// Each pass as its descriptor labels it, else by its kind and number among the frame's unlabelled ones of that kind.
function webgpuPasses(page) {
  const { wrap, dispose } = wrapper()
  const watch = pipelinesOf(wrap)
  const passes = []
  let frame = null
  let counts = {}
  for (const [name, kind] of [
    ['beginRenderPass', 'render'],
    ['beginComputePass', 'compute'],
  ]) {
    wrap(
      GPUCommandEncoder.prototype,
      name,
      (original) =>
        function (descriptor) {
          if (page.frames !== frame) [frame, counts] = [page.frames, { render: 0, compute: 0 }]
          const pass = { kind, label: descriptor?.label || `${kind} pass ${++counts[kind]}` }
          passes.push(pass)
          // the encoder carries the pass's label, so a captured frame's encoders name their passes too
          const encoder = original.call(this, descriptor?.label ? descriptor : { ...descriptor, label: pass.label })
          if (kind === 'compute' && encoder) watch(encoder, pass)
          return encoder
        },
    )
  }
  return { passes, dispose }
}

function threePasses(renderer) {
  const { backend, inspector } = renderer
  const { wrap, dispose } = wrapper()
  const watch = pipelinesOf(wrap)
  const passes = []
  const passOf = new Map() // render context or compute group → its pass
  const sceneStack = []
  let passLabel = null
  let current = null // the pass three is beginning

  // three renders shadow maps inside the scene's pass: the inspector's calls nest the same way
  wrap(
    inspector,
    'beginRender',
    (original) =>
      function (...args) {
        sceneStack.push(sceneLabel(args[1], args[3]))
        return original.apply(this, args)
      },
  )
  wrap(
    inspector,
    'finishRender',
    (original) =>
      function (...args) {
        sceneStack.pop()
        return original.apply(this, args)
      },
  )
  const startPass = (kind, label, key) => {
    current = { kind, label }
    passOf.set(key, current)
    passLabel = label
  }
  for (const name of ['finishRender', 'finishCompute']) {
    wrap(
      backend,
      name,
      (original) =>
        function (...args) {
          if (passOf.has(args[0])) passes.push(passOf.get(args[0]))
          passOf.delete(args[0])
          return original.apply(this, args)
        },
    )
  }
  wrap(
    backend,
    'beginRender',
    (original) =>
      function (...args) {
        startPass('render', sceneStack.at(-1) ?? 'render', args[0])
        try {
          return original.apply(this, args)
        } finally {
          passLabel = null
          current = null
        }
      },
  )
  wrap(
    backend,
    'beginCompute',
    (original) =>
      function (...args) {
        const computeGroup = args[0]
        const count = Array.isArray(computeGroup) ? computeGroup.length : 1
        startPass('compute', count > 1 ? `compute (${count} kernels)` : kernelLabel(computeGroup), computeGroup)
        try {
          return original.apply(this, args)
        } finally {
          passLabel = null
          current = null
        }
      },
  )
  // the pass encoders carry the labels
  const encoderPrototype = Object.getPrototypeOf(backend.device.createCommandEncoder())
  for (const name of ['beginRenderPass', 'beginComputePass']) {
    wrap(
      encoderPrototype,
      name,
      (original) =>
        function (descriptor) {
          const encoder = original.call(this, passLabel ? { ...descriptor, label: passLabel } : descriptor)
          if (name === 'beginComputePass' && current?.kind === 'compute' && encoder) watch(encoder, current)
          return encoder
        },
    )
  }
  return { passes, dispose }
}

function sceneLabel(scene, renderTarget) {
  const source = scene?.isQuadMesh
    ? scene.material?.name || scene.material?.type || 'quad'
    : scene?.name || scene?.type || 'scene'
  const target = renderTarget
    ? renderTarget.texture?.name || renderTarget.depthTexture?.name || `${renderTarget.width}×${renderTarget.height}`
    : 'canvas'
  return `${source} → ${target}`
}

function kernelLabel(computeNode) {
  if (Array.isArray(computeNode)) return kernelLabel(computeNode[0])
  return computeNode?.name || `kernel #${computeNode?.id} (${computeNode?.count} threads)`
}

// Passes into one effect's render targets share a row: `Bloom_mip1 → Bloom.mip1` counts as `Bloom`. A compute group's
// dispatch count can change from frame to frame (a sim's substeps), so `compute (85 kernels)` counts as `compute`.
const COMPUTE_GROUP = /^compute \(\d+ kernels\)$/
export function passGroup(label) {
  if (COMPUTE_GROUP.test(label)) return 'compute'
  const target = label.split(' → ')[1]
  return target?.includes('.') ? target.split('.')[0] : label
}
