/**
 * A layout for pages that size their canvas from the DOM, as nothing is laid out: every element fills the window,
 * unless its inline style sets its size in pixels, as three.js's `setSize` does. ResizeObserver reports that size
 * once for each element observed, and IntersectionObserver reports each element fully in view, as in a maximized tab.
 *
 *   installLayout(window, { pixelRatio: 2, afterFrame: (callback) => queue.push(callback) })
 */

const pixels = (value) => (/^\s*\d+(\.\d+)?px\s*$/.test(value ?? '') ? Number.parseFloat(value) : null)

/** The element's size in CSS pixels: its inline style's, else the window's. */
const sizeOf = (element) => ({
  width: pixels(element.style?.width) ?? globalThis.innerWidth,
  height: pixels(element.style?.height) ?? globalThis.innerHeight,
})

// The prototype in `object`'s chain that defines `name`.
function ownerOf(object, name) {
  for (let prototype = object; prototype; prototype = Object.getPrototypeOf(prototype)) {
    if (Object.hasOwn(prototype, name)) return prototype
  }
  return null
}

/**
 * Gives the elements of happy-dom's `window` their size and installs the observers as globals. `afterFrame(callback)`
 * runs the callback once the next animation frame's callbacks have run, when a browser delivers observations.
 */
export function installLayout(window, { pixelRatio, afterFrame }) {
  const { DOMRect, DOMRectReadOnly = DOMRect } = window
  const element = window.document.createElement('div')
  const getter = (name, get) => {
    const owner = ownerOf(element, name)
    if (owner) Object.defineProperty(owner, name, { get, configurable: true, enumerable: true })
  }
  for (const [name, side] of [
    ['clientWidth', 'width'],
    ['offsetWidth', 'width'],
    ['scrollWidth', 'width'],
    ['clientHeight', 'height'],
    ['offsetHeight', 'height'],
    ['scrollHeight', 'height'],
  ]) {
    getter(name, function () {
      return sizeOf(this)[side]
    })
  }
  const rectOf = (target) => {
    const { width, height } = sizeOf(target)
    return new DOMRect(0, 0, width, height)
  }
  const elementPrototype = ownerOf(element, 'getBoundingClientRect')
  elementPrototype.getBoundingClientRect = function () {
    return rectOf(this)
  }
  elementPrototype.getClientRects = function () {
    const rects = [rectOf(this)]
    return Object.assign(rects, { item: (index) => rects[index] ?? null })
  }

  // Observers deliver their pending targets in one call, after the next frame's callbacks.
  const observer = (entryOf) =>
    class {
      #callback
      #observed = new Set()
      #pending = new Set()

      constructor(callback) {
        this.#callback = callback
      }

      observe(target) {
        if (this.#observed.has(target)) return
        this.#observed.add(target)
        if (this.#pending.size === 0) afterFrame(() => this.#deliver())
        this.#pending.add(target)
      }

      unobserve(target) {
        this.#observed.delete(target)
        this.#pending.delete(target)
      }

      disconnect() {
        this.#observed.clear()
        this.#pending.clear()
      }

      takeRecords() {
        const entries = [...this.#pending].map(entryOf)
        this.#pending.clear()
        return entries
      }

      #deliver() {
        const entries = this.takeRecords()
        if (entries.length > 0) this.#callback(entries, this)
      }
    }

  globalThis.ResizeObserver = observer((target) => {
    const { width, height } = sizeOf(target)
    const box = [{ inlineSize: width, blockSize: height }]
    const devicePixels = [{ inlineSize: Math.round(width * pixelRatio), blockSize: Math.round(height * pixelRatio) }]
    return {
      target,
      contentRect: new DOMRectReadOnly(0, 0, width, height),
      contentBoxSize: box,
      borderBoxSize: box,
      devicePixelContentBoxSize: devicePixels,
    }
  })

  const IntersectionObserver = observer((target) => {
    const rect = rectOf(target)
    return {
      target,
      time: performance.now(),
      isIntersecting: true,
      intersectionRatio: 1,
      boundingClientRect: rect,
      intersectionRect: rect,
      rootBounds: new DOMRectReadOnly(0, 0, globalThis.innerWidth, globalThis.innerHeight),
    }
  })
  globalThis.IntersectionObserver = class extends IntersectionObserver {
    constructor(callback, { root = null, rootMargin = '0px', threshold = 0 } = {}) {
      super(callback)
      Object.assign(this, { root, rootMargin, thresholds: [threshold].flat() })
    }
  }
}
