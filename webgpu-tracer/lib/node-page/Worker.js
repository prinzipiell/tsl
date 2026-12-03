/**
 * The Web `Worker` API on worker_threads, for pages running in Node. Messages, transfer lists and
 * SharedArrayBuffers pass through worker_threads as they are; the thread side is worker-scope.js.
 */
import { Worker as NodeWorker } from 'node:worker_threads'
import { resolveObjectURL } from 'node:buffer'
import { track } from './files.js'

const SCOPE = new URL('./worker-scope.js', import.meta.url)

// Messages carrying this key are issues a worker reports, not page data.
export const ISSUE = '__nodePageIssue'

// Node's own, captured before happy-dom's DOM classes replace the globals.
const NativeEventTarget = EventTarget
const NativeEvent = Event
const NativeMessageEvent = MessageEvent

class WorkerErrorEvent extends NativeEvent {
  constructor(error) {
    super('error', { cancelable: true })
    this.error = error
    this.message = error?.message ?? String(error)
    this.filename = ''
    this.lineno = 0
    this.colno = 0
  }
}

/** A `Worker` class whose threads send uncaught errors and console errors/warnings to `report(kind, text)`. */
export function createWorkerClass(report) {
  return class Worker extends NativeEventTarget {
    onmessage = null
    onmessageerror = null
    onerror = null
    #thread = null
    #queue = []
    #terminated = false

    constructor(url, options = {}) {
      super()
      for (const type of ['message', 'messageerror', 'error']) {
        this.addEventListener(type, (event) => this[`on${type}`]?.call(this, event))
      }
      track(this.#start(new URL(String(url), globalThis.location.href).href, options))
    }

    async #start(href, { type = 'classic', name = '' }) {
      try {
        // A blob worker's code only exists in this thread, so it travels with the thread.
        const source = href.startsWith('blob:') ? await resolveObjectURL(href)?.text() : null
        if (this.#terminated) return
        const thread = new NodeWorker(SCOPE, { workerData: { href, type, name, source } })
        thread.on('message', (data) => {
          if (data?.[ISSUE]) report(...data[ISSUE])
          else this.dispatchEvent(new NativeMessageEvent('message', { data }))
        })
        thread.on('messageerror', (error) =>
          this.dispatchEvent(new NativeMessageEvent('messageerror', { data: error })),
        )
        thread.on('error', (error) => this.#fail(error))
        this.#thread = thread
        for (const [message, transfer] of this.#queue) thread.postMessage(message, transfer)
        this.#queue = []
      } catch (error) {
        this.#fail(error)
      }
    }

    #fail(error) {
      report('exception', error?.stack ?? String(error))
      this.dispatchEvent(new WorkerErrorEvent(error))
    }

    postMessage(message, options) {
      const transfer = Array.isArray(options) ? options : (options?.transfer ?? [])
      if (this.#thread) this.#thread.postMessage(message, transfer)
      else this.#queue.push([message, transfer])
    }

    terminate() {
      this.#terminated = true
      this.#queue = []
      this.#thread?.terminate()
    }
  }
}
