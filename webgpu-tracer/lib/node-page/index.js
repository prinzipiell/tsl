/**
 * Opens a page of a project (files.js ROOT) in Node, with no browser and no dev server: happy-dom provides the DOM and
 * node-webgpu provides `navigator.gpu` (Dawn, the WebGPU implementation inside Chrome). The page's classic scripts
 * run in the global scope and its module scripts, inline or not, load as native ES modules through its import map
 * (hooks.js). Its requests are read from disk the way Vite serves them (files.js), its workers run on worker_threads
 * (Worker.js), its images decode with sharp (images.js) and its elements fill the window (layout.js).
 *
 *   const page = await openPage('examples/sky.html', { report: (kind, text) => console.log(kind, text) })
 *   await page.load() // module scripts ran and nothing loaded for 200 ms
 *   await page.wait(1500) // animation frames keep running meanwhile
 *   await page.pause() // no frames until page.resume()
 *   await page.waitFor(() => window.benchmark)
 *   page.modules // the module scripts' exports
 *
 * `report(kind, text)` receives the page's and its workers' uncaught exceptions ('exception'), console errors
 * ('console') and warnings ('warning'), failed requests ('network') and lost GPU devices ('crash').
 *
 * Unlike in a browser, 2D canvases draw nothing, CSS isn't loaded and nothing is laid out: every element measures as
 * big as the window, or as its inline style's pixels. A page takes over the process's globals, so open one per process.
 */
import { GlobalWindow, PropertySymbol } from 'happy-dom'
import { create, globals } from 'webgpu'
import { readFileSync, statSync } from 'node:fs'
import { format } from 'node:util'
import { runInThisContext } from 'node:vm'
import { download, inlineModules, setImportMap } from './hooks.js'
import { ORIGIN, display, fileOf, installFetch, isNetworkIdle, moduleUrlOf, readUrl, track } from './files.js'
import { ImageBitmap, createImageBitmap, decodeImage, installImageUpload, saveImage } from './images.js'
import { installLayout } from './layout.js'
import { createWorkerClass } from './Worker.js'
import { AudioContext } from './audio.js'

// Node's own implementations, kept over happy-dom's.
const NATIVE = new Set(
  `setTimeout clearTimeout setInterval clearInterval setImmediate clearImmediate queueMicrotask structuredClone
  performance console crypto WebAssembly process Buffer DOMException TextEncoder TextDecoder AbortController
  AbortSignal MessageChannel MessagePort MessageEvent BroadcastChannel atob btoa URL URLSearchParams Blob File
  FormData fetch Request Response Headers ReadableStream WritableStream TransformStream CompressionStream
  DecompressionStream WebSocket`.split(/\s+/),
)

// Chrome's, so libraries that branch on the browser take the path they take in Chrome.
const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Node's clock, for node-page's own timing: the page's performance.now() can be pinned to its frames.
const now = performance.now.bind(performance)

const NODE_WARNING = /^\(node:\d+\) \w*Warning: /

// Node's Event, which node-webgpu's events extend, before happy-dom's replaces it.
const NodeEvent = globalThis.Event

// Script types that run as classic scripts; any other non-module type is data, like a shader's source.
const CLASSIC = /^((text|application)\/(x-)?(java|ecma)script)?$/
const typeOf = (script) => script.getAttribute('type')?.trim().toLowerCase() ?? ''

// An error's stack as the page's code sees it: without Node's frames or node-page's own.
const OWN = new URL('.', import.meta.url).href
const internal = (line) => /^\s+at\b/.test(line) && (line.includes(OWN) || /[( ]node:/.test(line))
const stackOf = (error) =>
  error instanceof Error
    ? String(error.stack ?? error)
        .split('\n')
        .filter((line) => !internal(line))
        .join('\n')
    : `Uncaught ${format(error)}`

// A canvas's 'webgpu' context, rendering into a texture the size of the canvas, which can be read back.
class GPUCanvasContext {
  texture = null
  #configuration = null

  constructor(canvas) {
    this.canvas = canvas
  }

  configure(configuration) {
    this.#configuration = configuration
    this.texture?.destroy()
    this.texture = null
  }

  unconfigure() {
    this.configure(null)
  }

  getConfiguration() {
    return this.#configuration
  }

  getCurrentTexture() {
    if (!this.#configuration) throw new DOMException('The canvas context is not configured.', 'InvalidStateError')
    const { width, height } = this.canvas
    if (this.texture?.width !== width || this.texture?.height !== height) {
      this.texture?.destroy()
      const { device, format, usage = GPUTextureUsage.RENDER_ATTACHMENT, viewFormats = [] } = this.#configuration
      this.texture = device.createTexture({
        label: 'canvas',
        size: [width, height],
        format,
        usage: usage | GPUTextureUsage.COPY_SRC,
        viewFormats,
      })
    }
    return this.texture
  }
}

// The RGBA pixels of an 8-bit RGBA or BGRA texture, or null for other formats.
async function readTexture(device, texture) {
  const { width, height, format } = texture
  if (!/^(rgba|bgra)8unorm/.test(format)) return null
  const bytesPerRow = Math.ceil((width * 4) / 256) * 256
  const buffer = device.createBuffer({
    size: bytesPerRow * height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  })
  const encoder = device.createCommandEncoder()
  encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow }, [width, height])
  device.queue.submit([encoder.finish()])
  await buffer.mapAsync(GPUMapMode.READ)
  const texels = new Uint8Array(buffer.getMappedRange())
  const data = new Uint8Array(width * height * 4)
  const [r, g, b] = format.startsWith('bgra') ? [2, 1, 0] : [0, 1, 2]
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * bytesPerRow + x * 4
      const o = (y * width + x) * 4
      data[o] = texels[i + r]
      data[o + 1] = texels[i + g]
      data[o + 2] = texels[i + b]
      data[o + 3] = 255
    }
  }
  buffer.destroy()
  return { width, height, data }
}

// What a fresh 2D context reports; any other property is a method that does nothing.
const CONTEXT_2D_STATE = {
  fillStyle: '#000000',
  strokeStyle: '#000000',
  font: '10px sans-serif',
  globalAlpha: 1,
  globalCompositeOperation: 'source-over',
  lineWidth: 1,
  lineCap: 'butt',
  lineJoin: 'miter',
  miterLimit: 10,
  lineDashOffset: 0,
  textAlign: 'start',
  textBaseline: 'alphabetic',
  direction: 'inherit',
  letterSpacing: '0px',
  filter: 'none',
  imageSmoothingEnabled: true,
  imageSmoothingQuality: 'low',
  shadowBlur: 0,
  shadowColor: 'rgba(0, 0, 0, 0)',
  shadowOffsetX: 0,
  shadowOffsetY: 0,
}

function create2DContext(canvas) {
  const imageData = (width, height) => ({
    width,
    height,
    colorSpace: 'srgb',
    data: new Uint8ClampedArray(width * height * 4),
  })
  const methods = {
    getImageData: (x, y, width, height) => imageData(width, height),
    createImageData: (width, height) =>
      typeof width === 'object' ? imageData(width.width, width.height) : imageData(width, height),
    measureText: (text) => ({
      width: String(text).length * 6,
      actualBoundingBoxLeft: 0,
      actualBoundingBoxRight: String(text).length * 6,
      actualBoundingBoxAscent: 8,
      actualBoundingBoxDescent: 2,
      fontBoundingBoxAscent: 8,
      fontBoundingBoxDescent: 2,
    }),
    createLinearGradient: () => ({ addColorStop() {} }),
    createRadialGradient: () => ({ addColorStop() {} }),
    createConicGradient: () => ({ addColorStop() {} }),
    createPattern: () => ({ setTransform() {} }),
    getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
    getLineDash: () => [],
    isPointInPath: () => false,
    isPointInStroke: () => false,
    getContextAttributes: () => ({ alpha: true, desynchronized: false, colorSpace: 'srgb', willReadFrequently: false }),
  }
  const noop = () => {}
  return new Proxy(
    { canvas, ...CONTEXT_2D_STATE, ...methods },
    {
      get: (target, key) => (key in target || typeof key === 'symbol' || key === 'then' ? target[key] : noop),
    },
  )
}

// `document.fonts` for pages that load web fonts before drawing text into a canvas.
class FontFace {
  constructor(family, source, descriptors = {}) {
    Object.assign(this, { style: 'normal', weight: 'normal', display: 'auto', ...descriptors, family, source })
    this.status = 'loaded'
    this.loaded = Promise.resolve(this)
  }

  load() {
    return this.loaded
  }
}

const fontSet = {
  status: 'loaded',
  ready: Promise.resolve(),
  add() {},
  delete: () => false,
  clear() {},
  has: () => false,
  check: () => true,
  load: async () => [],
  forEach() {},
  addEventListener() {},
  removeEventListener() {},
  [Symbol.iterator]: function* () {},
}

/**
 * Opens `path` (relative to the project root, query string allowed) and starts its animation frames.
 * `width` and `height` are the window's in CSS pixels, `pixelRatio` its devicePixelRatio. `frameInterval` is the least
 * time between frames in ms (0 = as fast as the GPU finishes them). `gpuFlags` go to node-webgpu's `create()`, like
 * Chrome's command-line Dawn toggles, such as 'disable-dawn-features=timestamp_quantization'.
 * `clock: 'pinned'` gives the page a clock that advances exactly one frame interval (or 1/60 s) per frame, in its
 * animation frame timestamps and its performance.now(): a page that steps a simulation by elapsed time then does the
 * same work in every frame, however long the GPU takes. Workers keep the real clock. `framesInFlight` frames' GPU work
 * may still run when the next frame starts: 1 waits for each frame's, 2 lets the CPU prepare the next frame while the
 * GPU draws this one, as Chrome does.
 */
export async function openPage(
  path,
  {
    width = 1280,
    height = 720,
    pixelRatio = 1,
    frameInterval = 1000 / 60,
    clock = 'real',
    report = () => {},
    gpuFlags = [],
    framesInFlight = 1,
  } = {},
) {
  const url = new URL(path, `${ORIGIN}/`)

  /* ── Errors ── */

  const nodeError = console.error.bind(console)
  console.error = (...args) => {
    const text = format(...args)
    // Node's own process warnings aren't the page's.
    if (NODE_WARNING.test(text)) return nodeError(text)
    // happy-dom's echo of a failed <img> load, already reported as 'network'.
    if (/^GET \S+ \d{3} \(.*\)\.$/.test(text)) return
    report('console', text)
  }
  console.warn = (...args) => report('warning', format(...args))
  console.assert = (condition, ...args) => condition || report('console', format('Assertion failed:', ...args))
  process.on('uncaughtException', (error) => report('exception', stackOf(error)))
  process.on('unhandledRejection', (error) => report('exception', stackOf(error)))

  /* ── WebGPU ── */

  Object.assign(globalThis, globals)
  installImageUpload(GPUQueue)
  const devices = new Set()
  const { requestDevice } = GPUAdapter.prototype
  GPUAdapter.prototype.requestDevice = async function (...args) {
    const device = await requestDevice.apply(this, args)
    devices.add(device)
    // Chrome logs uncaptured WebGPU errors as console warnings (and three.js logs them again, as errors).
    device.addEventListener('uncapturederror', (event) => report('warning', event.error.message))
    device.lost.then((info) => {
      devices.delete(device)
      if (info.reason !== 'destroyed') report('crash', `WebGPU device lost: ${info.message}`)
    })
    return device
  }
  const gpu = create(gpuFlags)

  /* ── DOM ── */

  const contexts = new WeakMap()
  const gpuContexts = new Set()
  const canvasAdapter = {
    getContext({ canvas }, type) {
      if (!contexts.has(canvas)) {
        if (type === 'webgpu') {
          contexts.set(canvas, new GPUCanvasContext(canvas))
          gpuContexts.add(contexts.get(canvas))
        } else if (type === '2d') {
          contexts.set(canvas, create2DContext(canvas))
        } else {
          return null
        }
      }
      const context = contexts.get(canvas)
      return (type === 'webgpu') === context instanceof GPUCanvasContext ? context : null
    },
    toDataURL: () => 'data:,',
    toBlob: (caller, callback) => callback(new Blob([], { type: 'image/png' })),
  }

  // happy-dom's own requests: <img> loads and XMLHttpRequest.
  const serve = async (request, window) => {
    const hit = await track(readUrl(request.url))
    if (!hit) return
    if (hit.status !== 200) {
      report('network', `HTTP ${hit.status}  ${display(request.url)}`)
    } else if (hit.type?.startsWith('image/') && !(await track(decodeImage(request.url, hit.body)))) {
      return new window.Response(null, { status: 415, statusText: 'Undecodable image' })
    }
    return new window.Response(hit.body ?? null, {
      status: hit.status,
      headers: hit.type ? { 'Content-Type': hit.type } : {},
    })
  }

  const window = new GlobalWindow({
    url: url.href,
    width,
    height,
    console,
    settings: {
      enableJavaScriptEvaluation: false,
      disableJavaScriptEvaluation: true,
      disableJavaScriptFileLoading: true,
      disableCSSFileLoading: true,
      handleDisabledFileLoadingAsSuccess: true,
      disableIframePageLoading: true,
      enableImageFileLoading: true,
      navigator: { userAgent: USER_AGENT },
      canvasAdapter,
      fetch: { interceptor: { beforeAsyncRequest: ({ request, window }) => serve(request, window) } },
    },
  })
  // holds happy-dom's `load` back until the page's scripts have run and its loads have settled
  const readyState = window[PropertySymbol.readyStateManager]
  const loading = readyState.startTask()
  const loadEvent = new Promise((resolve) => window.addEventListener('load', resolve, { once: true }))

  // node-webgpu dispatches a device's events, built on Node's Event, through an EventTarget it makes from the global
  // one, happy-dom's, which takes only its own events: it gets a copy, as a throw there would abort the process.
  const { dispatchEvent } = window.EventTarget.prototype
  window.EventTarget.prototype.dispatchEvent = function (event) {
    if (!(event instanceof NodeEvent)) return dispatchEvent.call(this, event)
    const copy = new window.Event(event.type, { bubbles: event.bubbles, cancelable: event.cancelable })
    for (const key of Object.keys(event)) if (!(key in copy)) copy[key] = event[key]
    return dispatchEvent.call(this, copy)
  }

  for (const key of Reflect.ownKeys(window)) {
    if (key === 'constructor' || NATIVE.has(key)) continue
    const current = Object.getOwnPropertyDescriptor(globalThis, key)
    if (current?.configurable === false) continue
    const descriptor = Object.getOwnPropertyDescriptor(window, key)
    if ('value' in descriptor && descriptor.value === current?.value) continue
    if (descriptor.value === window) descriptor.value = globalThis
    Object.defineProperty(globalThis, key, { ...descriptor, configurable: true })
  }
  window.document[PropertySymbol.defaultView] = globalThis

  let frameCallbacks = []
  let afterFrame = [] // callbacks for once the next frame's have run, like observers'
  const cancelled = new Set()
  let lastFrameId = 0
  const define = (key, value) =>
    Object.defineProperty(globalThis, key, { value, writable: true, configurable: true, enumerable: true })
  define('window', globalThis)
  define('self', globalThis)
  define('crossOriginIsolated', true)
  define('devicePixelRatio', pixelRatio)
  define('requestAnimationFrame', (callback) => {
    frameCallbacks.push({ id: ++lastFrameId, callback })
    return lastFrameId
  })
  define('cancelAnimationFrame', (id) => cancelled.add(id))
  define('createImageBitmap', createImageBitmap)
  define('ImageBitmap', ImageBitmap)
  define('FontFace', FontFace)
  define('AudioContext', AudioContext)
  define('Worker', createWorkerClass(report))
  define('GPUCanvasContext', GPUCanvasContext)
  installLayout(window, { pixelRatio, afterFrame: (callback) => afterFrame.push(callback) })
  Object.defineProperty(document, 'fonts', { value: fontSet, configurable: true })
  Object.defineProperty(navigator, 'gpu', { value: gpu, configurable: true })
  installFetch(report)

  /* ── Frames ── */

  // The pinned clock: real time passes while a frame's callbacks run and stands still from their end to the next
  // frame, which starts one step later. The GPU work and the waits between frames take no time on it.
  const pinned = clock === 'pinned'
  const step = frameInterval || 1000 / 60
  let frameTime = now() // the page's time when the current frame began
  let runningSince = null // the real time the current frame's callbacks began, or null between frames
  let stoppedAt = frameTime // the page's time between frames
  const pageNow = () => (runningSince === null ? stoppedAt : frameTime + now() - runningSince)
  if (pinned) Object.defineProperty(performance, 'now', { value: pageNow, writable: true, configurable: true })

  let frames = 0
  let open = true
  let frameHook = null
  const gpuIdle = () => Promise.all([...devices].map((device) => device.queue.onSubmittedWorkDone().catch(() => {})))
  const drawing = [] // the frames' GPU work, oldest first
  let hold = null // while paused: `{ done, parked, released, release }`
  const run = async () => {
    let due = now() // when the current frame was due to start
    while (open) {
      if (hold) {
        const held = hold
        await Promise.all(drawing.splice(0))
        held.parked()
        await held.released
        due = now()
        continue
      }
      const start = now()
      if (pinned) {
        // callbacks that ran past the step push the next frame back, as a dropped frame does
        frameTime = Math.max(frameTime + step, stoppedAt)
        runningSince = start
      }
      const callbacks = frameCallbacks
      frameCallbacks = []
      if (callbacks.length > 0) frameHook?.()
      for (const { id, callback } of callbacks) {
        if (cancelled.has(id)) continue
        try {
          callback(pinned ? frameTime : start)
        } catch (error) {
          report('exception', stackOf(error))
        }
      }
      const after = afterFrame
      afterFrame = []
      for (const callback of after) {
        try {
          callback()
        } catch (error) {
          report('exception', stackOf(error))
        }
      }
      if (pinned) {
        stoppedAt = pageNow()
        runningSince = null
      }
      cancelled.clear()
      if (callbacks.length > 0) frames++
      drawing.push(gpuIdle())
      while (drawing.length >= framesInFlight) await drawing.shift()
      // one interval after this frame was due, so the timers' delays don't add up, or now when running late
      due = Math.max(due + frameInterval, now())
      await sleep(Math.max(0, due - now()))
    }
  }

  /* ── Page ── */

  document.write(readFileSync(fileOf(url), 'utf8'))
  // As in a browser, the page's code finds no `process`: libraries that sniff it (Emscripten builds, for one)
  // would take their Node code path otherwise.
  delete globalThis.process
  const scripts = [...document.querySelectorAll('script')]
  for (const script of scripts.filter((script) => typeOf(script) === 'importmap')) {
    try {
      setImportMap(JSON.parse(script.textContent), url.href)
    } catch (error) {
      report('exception', stackOf(error))
    }
  }

  // Classic scripts run first, in order, in the global scope; `nomodule` ones are for browsers without modules.
  for (const script of scripts) {
    if (!CLASSIC.test(typeOf(script)) || script.hasAttribute('nomodule')) continue
    const src = script.getAttribute('src')
    const scriptUrl = src && new URL(src, location.href)
    const file = scriptUrl && fileOf(scriptUrl)
    if (file && !statSync(file, { throwIfNoEntry: false })?.isFile()) {
      report('network', `HTTP 404  ${display(scriptUrl.href)}`)
      continue
    }
    try {
      const source = !scriptUrl ? script.textContent : file ? readFileSync(file, 'utf8') : download(scriptUrl.href)
      runInThisContext(source, { filename: scriptUrl ? display(scriptUrl.href) : `${display(url.href)} (inline)` })
    } catch (error) {
      report('exception', stackOf(error))
    }
  }

  // Module scripts follow, as deferred scripts do; inline ones load under Vite's URLs for them.
  let modules = []
  let inline = 0
  const evaluated = Promise.all(
    scripts
      .filter((script) => typeOf(script) === 'module')
      .map((script) => {
        const src = script.getAttribute('src')
        let moduleUrl = `${url.origin}${url.pathname}?html-proxy&index=${inline}.js`
        if (src) {
          const scriptUrl = new URL(src, location.href)
          const file = fileOf(scriptUrl)
          moduleUrl = file ? moduleUrlOf(file) : scriptUrl.href
        } else {
          inlineModules.set(moduleUrl, script.textContent)
          inline++
        }
        return import(moduleUrl).catch((error) => report('exception', stackOf(error)))
      }),
  ).then((namespaces) => (modules = namespaces.filter(Boolean)))

  // DOMContentLoaded once the scripts have run, then `load` once their loads settle
  const IDLE_MS = 200
  const loaded = evaluated
    .then(async () => {
      document.dispatchEvent(new window.Event('DOMContentLoaded', { bubbles: true }))
      while (!isNetworkIdle(IDLE_MS)) await sleep(50)
      readyState.endTask(loading)
    })
    .then(() => loadEvent)
  run()

  const withTimeout = async (promise, ms, message) => {
    let timer
    const timeout = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms)
    })
    try {
      return await Promise.race([promise, timeout])
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    /** Animation frames run so far. */
    get frames() {
      return frames
    },

    /** The least time between frames in ms, as openPage's option: 0 runs them as fast as the GPU finishes them. */
    get frameInterval() {
      return frameInterval
    },
    set frameInterval(ms) {
      frameInterval = ms
    },

    /** The GPU devices the page has requested and not lost. */
    get devices() {
      return [...devices]
    },

    /** A function called as each animation frame starts, before the page's callbacks, or null. */
    set onFrame(callback) {
      frameHook = callback
    },

    /** The exports of the page's module scripts that have run, in the page's order. */
    get modules() {
      return modules
    },

    /**
     * Resolves once the module scripts have finished running, the page's `load` event has fired and nothing has
     * loaded for `idle` ms.
     */
    async load({ timeout = 120_000, idle = IDLE_MS } = {}) {
      const deadline = now() + timeout
      const settle = async () => {
        while (!isNetworkIdle(idle)) {
          if (now() > deadline) throw new Error(`Still loading after ${timeout / 1000} s`)
          await sleep(50)
        }
      }
      await withTimeout(evaluated, timeout, `Module scripts still running after ${timeout / 1000} s`)
      await settle()
      await withTimeout(loaded, Math.max(0, deadline - now()), `Still loading after ${timeout / 1000} s`)
      await settle()
    },

    /** Resolves once `predicate()` returns true, checked between frames. */
    async waitFor(predicate, { timeout = 60_000 } = {}) {
      const deadline = now() + timeout
      while (!predicate()) {
        if (now() > deadline) throw new Error(`Timed out after ${timeout / 1000} s waiting for ${predicate}`)
        await sleep(Math.min(16, frameInterval))
      }
    },

    wait: sleep,

    /** The RGBA pixels of the last frame of the page's WebGPU canvas, or null if it hasn't rendered one. */
    async readPixels() {
      for (const context of gpuContexts) {
        const device = context.getConfiguration()?.device
        if (context.texture && device) return readTexture(device, context.texture)
      }
      return null
    },

    /** Saves the last frame of the page's WebGPU canvas as an image file. Returns false if it hasn't rendered one. */
    async screenshot(file) {
      const pixels = await this.readPixels()
      if (pixels) await saveImage(pixels, file)
      return Boolean(pixels)
    },

    /** Stops the animation frames between two frames; resolves once the GPU has finished theirs. */
    pause() {
      if (!hold) {
        hold = {}
        hold.released = new Promise((resolve) => (hold.release = resolve))
        hold.done = new Promise((resolve) => (hold.parked = resolve))
      }
      return hold.done
    },

    /** Runs the animation frames again after pause(). */
    resume() {
      const held = hold
      hold = null
      held?.parked()
      held?.release()
    },

    close() {
      this.resume()
      open = false
      if (pinned) delete performance.now
    },
  }
}
