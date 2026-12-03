/**
 * Serves a page's requests from disk the way the Vite dev server does: `public/` at the root, then the
 * project root. Shared by the page and its workers.
 */
import { statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { resolveObjectURL } from 'node:buffer'
import { extname, join, relative, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// The project whose pages open: the current directory, which worker threads share.
const ROOT = join(process.cwd(), sep)

// Compiled code and CDN modules, kept between runs.
export const CACHE = join(ROOT, 'node_modules/.cache/webgpu-trace')

// The origin pages see in `location`, so root-relative URLs like '/models/car.glb' resolve as under `npm run dev`.
export const ORIGIN = 'http://localhost:5173'

const MIME = {
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.html': 'text/html',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
}

const isFile = (path) => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false

/** The file behind a dev-server or `file:` URL, or null for any other origin. */
export function fileOf(url) {
  url = new URL(url)
  if (url.protocol === 'file:') return fileURLToPath(url)
  if (url.origin !== ORIGIN) return null
  const path = decodeURIComponent(url.pathname)
  const inPublic = join(ROOT, 'public', path)
  return isFile(inPublic) ? inPublic : join(ROOT, path)
}

/** The dev-server URL of a project file. */
export const urlOf = (file) => `${ORIGIN}/${relative(ROOT, file).split(sep).join('/')}`

const NODE_MODULES = join(ROOT, 'node_modules') + sep

/**
 * The URL a module loads under: the dev-server URL for the project's own files, so `import.meta.url` and whatever
 * is resolved against it read as under Vite, and `file:` for dependencies, which Node resolves and loads itself.
 */
export const moduleUrlOf = (file) =>
  file.startsWith(ROOT) && !file.startsWith(NODE_MODULES) ? urlOf(file) : pathToFileURL(file).href

const ROOT_URL = pathToFileURL(ROOT).href

/** A URL shortened to its path in the project, for reports. */
export const display = (href) => href.replace(`${ORIGIN}/`, '/').replace(ROOT_URL, '/')

/** Reads a URL a page asked for as `{ status, body, type }`, or returns null when it isn't served from disk. */
export async function readUrl(href) {
  const url = new URL(href)
  if (url.protocol === 'blob:') {
    const blob = resolveObjectURL(href)
    return blob ? { status: 200, body: Buffer.from(await blob.arrayBuffer()), type: blob.type } : { status: 404 }
  }
  if (url.protocol !== 'file:' && url.origin !== ORIGIN) return null
  const file = fileOf(url)
  if (!isFile(file)) return { status: 404 }
  return {
    status: 200,
    body: await readFile(file),
    type: MIME[extname(file).toLowerCase()] ?? 'application/octet-stream',
  }
}

// Node's clock: the page's performance.now() can be pinned to its frames.
const now = performance.now.bind(performance)
let pending = 0
let quietSince = now()

/** Counts a load as in flight until it settles, for `isNetworkIdle`. */
export function track(promise) {
  pending++
  return promise.finally(() => {
    pending--
    quietSince = now()
  })
}

/** Whether nothing has been loading for `idleMs`. */
export const isNetworkIdle = (idleMs) => pending === 0 && now() - quietSince >= idleMs

/**
 * Replaces `fetch` and `Request`: relative URLs resolve against `location`, and dev-server, `file:` and `blob:`
 * URLs are read from disk. Other origins go to the network. Failed responses are reported as 'network'.
 */
export function installFetch(report) {
  const NativeRequest = globalThis.Request
  const nativeFetch = globalThis.fetch
  const absolute = (input) => new URL(input, globalThis.location.href).href

  globalThis.Request = class Request extends NativeRequest {
    constructor(input, init) {
      super(input instanceof NativeRequest ? input : absolute(input), init)
    }
  }

  globalThis.fetch = (input, init) =>
    track(
      (async () => {
        const href = input instanceof NativeRequest ? input.url : absolute(input)
        const hit = await readUrl(href)
        const response = hit
          ? new Response(hit.body ?? null, {
              status: hit.status,
              headers: hit.type ? { 'Content-Type': hit.type } : {},
            })
          : await nativeFetch(input instanceof NativeRequest ? input : href, init)
        if (!response.ok) report('network', `HTTP ${response.status}  ${display(href)}`)
        if (hit) Object.defineProperty(response, 'url', { value: href })
        return response
      })(),
    )
}
