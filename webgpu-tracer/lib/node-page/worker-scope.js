/**
 * The inside of a Worker.js thread: a WorkerGlobalScope (self, postMessage, onmessage, importScripts, location,
 * fetch, nested Workers), then the worker's script. Node's `process` is hidden from that script, so libraries that
 * sniff it (Emscripten builds, for one) take the code path they take in a browser worker.
 */
import { parentPort, workerData } from 'node:worker_threads'
import { enableCompileCache } from 'node:module'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { format } from 'node:util'
import vm from 'node:vm'
import './hooks.js'
import { CACHE, fileOf, installFetch, moduleUrlOf, urlOf } from './files.js'
import { ISSUE, createWorkerClass } from './Worker.js'

const { href, type, name, source } = workerData

// As in webgpu-trace.js, for the modules the worker imports.
enableCompileCache(join(CACHE, 'compile'))
const nodeProcess = process

const report = (kind, text) => parentPort.postMessage({ [ISSUE]: [kind, text] })
const reportError = (error) => report('exception', error?.stack ?? String(error))

const nodeError = console.error.bind(console)
console.error = (...args) => {
  const text = format(...args)
  // Node's own process warnings aren't the worker's.
  if (/^\(node:\d+\) \w*Warning: /.test(text)) return nodeError(text)
  report('console', text)
}
console.warn = (...args) => report('warning', format(...args))
nodeProcess.on('uncaughtException', reportError)
nodeProcess.on('unhandledRejection', reportError)

// A script from the project has its dev-server URL as `location`, as under Vite.
const file = /^(blob|data):/.test(href) ? null : fileOf(href)
const location = new URL(file ? urlOf(file) : href)

// Node's global object isn't an EventTarget; its listeners live on this one.
const events = new EventTarget()

Object.assign(globalThis, {
  self: globalThis,
  name,
  location,
  crossOriginIsolated: true,
  isSecureContext: true,
  WorkerGlobalScope: class WorkerGlobalScope {},
  DedicatedWorkerGlobalScope: class DedicatedWorkerGlobalScope {},
  Worker: createWorkerClass(report),
  onmessage: null,
  onmessageerror: null,
  onerror: null,
  addEventListener: events.addEventListener.bind(events),
  removeEventListener: events.removeEventListener.bind(events),
  dispatchEvent: events.dispatchEvent.bind(events),
  postMessage: (message, options) =>
    parentPort.postMessage(message, Array.isArray(options) ? options : (options?.transfer ?? [])),
  close: () => nodeProcess.exit(0),
})

// Module workers have it too, it just throws; Emscripten builds check for it to tell they're in a worker.
globalThis.importScripts = (...urls) => {
  if (type === 'module') throw new TypeError('Module scripts don’t support importScripts().')
  for (const url of urls) {
    const scriptHref = new URL(url, location.href).href
    const scriptFile = fileOf(scriptHref)
    if (!scriptFile) throw new DOMException(`importScripts can only load project files: ${url}`, 'NetworkError')
    vm.runInThisContext(readFileSync(scriptFile, 'utf8'), { filename: scriptHref })
  }
}

installFetch(report)

parentPort.on('message', (data) => {
  const event = new MessageEvent('message', { data })
  try {
    globalThis.onmessage?.call(globalThis, event)
  } catch (error) {
    reportError(error)
  }
  events.dispatchEvent(event)
})

delete globalThis.process

try {
  if (type === 'module') {
    await import(file ? moduleUrlOf(file) : `data:text/javascript,${encodeURIComponent(source ?? '')}`)
  } else {
    vm.runInThisContext(source ?? readFileSync(file, 'utf8'), { filename: href })
  }
} catch (error) {
  reportError(error)
}
