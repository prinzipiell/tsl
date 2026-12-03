/**
 * Images for pages in Node. dawn.node takes no DOM image sources, so `<img>` loads, `createImageBitmap` and
 * `GPUQueue.copyExternalImageToTexture` work on RGBA pixels decoded here with sharp. Canvases have no pixels in
 * Node (their 2D context draws nothing), so they upload as transparent black.
 */
import { createRequire } from 'node:module'

const PIXELS = Symbol('pixels')

// `<img>` pixels by URL, decoded while happy-dom fetches the file, so they're ready by the time `load` fires.
const decodedImages = new Map()

const require = createRequire(import.meta.url)
const nodeProcess = process
let sharpModule = null

// sharp reads `process` as it loads, and pages run with it hidden (index.js), so it's put back for the one
// synchronous require.
function loadSharp() {
  if (sharpModule) return sharpModule
  const hidden = !('process' in globalThis)
  if (hidden) globalThis.process = nodeProcess
  try {
    sharpModule = require('sharp')
  } finally {
    if (hidden) delete globalThis.process
  }
  return sharpModule
}

// `input` is an encoded file (Buffer) or `{ width, height, data }` RGBA pixels.
async function toPixels(input, { crop = null, resize = null, flipY = false } = {}) {
  const sharp = loadSharp()
  let image = Buffer.isBuffer(input)
    ? sharp(input, { failOn: 'none' }).rotate()
    : sharp(Buffer.from(input.data.buffer, input.data.byteOffset, input.data.byteLength), {
        raw: { width: input.width, height: input.height, channels: 4 },
      })
  if (crop) image = image.extract(crop)
  if (resize) image = image.resize(resize.width, resize.height, { fit: 'fill' })
  if (flipY) image = image.flip()
  const { data, info } = await image
    .toColorspace('srgb')
    .ensureAlpha()
    .raw({ depth: 'uchar' })
    .toBuffer({ resolveWithObject: true })
  return { width: info.width, height: info.height, data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) }
}

const blank = (width = 0, height = 0) => ({ width, height, data: new Uint8Array(width * height * 4) })

function premultiply(data) {
  for (let i = 0; i < data.length; i += 4) {
    const a = data[i + 3] / 255
    data[i] = Math.round(data[i] * a)
    data[i + 1] = Math.round(data[i + 1] * a)
    data[i + 2] = Math.round(data[i + 2] * a)
  }
}

function pixelsOf(source) {
  if (!source) return null
  if (source[PIXELS]) return source[PIXELS]
  // ImageData
  if (source.data?.length > 0 && source.data.length === source.width * source.height * 4) {
    return {
      width: source.width,
      height: source.height,
      data: new Uint8Array(source.data.buffer, source.data.byteOffset, source.data.byteLength),
    }
  }
  if (typeof source.src === 'string') return decodedImages.get(source.src) ?? null
  return null
}

/** Saves `{ width, height, data }` RGBA pixels as an image file, of the type its extension names. */
export async function saveImage({ width, height, data }, file) {
  const raw = Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  await loadSharp()(raw, { raw: { width, height, channels: 4 } }).toFile(file)
}

/** Decodes an `<img>` file as happy-dom fetches it. Returns false if it isn't a decodable image. */
export async function decodeImage(href, body) {
  try {
    decodedImages.set(href, await toPixels(body))
    return true
  } catch {
    return false
  }
}

export class ImageBitmap {
  constructor(pixels) {
    this[PIXELS] = pixels
  }

  get width() {
    return this[PIXELS]?.width ?? 0
  }

  get height() {
    return this[PIXELS]?.height ?? 0
  }

  close() {
    this[PIXELS] = null
  }
}

export async function createImageBitmap(source, ...rest) {
  const cropped = typeof rest[0] === 'number'
  const options = (cropped ? rest[4] : rest[0]) ?? {}
  const crop = cropped ? { left: rest[0], top: rest[1], width: rest[2], height: rest[3] } : null
  const resize =
    options.resizeWidth || options.resizeHeight ? { width: options.resizeWidth, height: options.resizeHeight } : null
  const flipY = options.imageOrientation === 'flipY'

  let pixels
  try {
    const input =
      source instanceof Blob
        ? Buffer.from(await source.arrayBuffer())
        : (pixelsOf(source) ?? blank(source?.width, source?.height))
    pixels =
      Buffer.isBuffer(input) || crop || resize || flipY
        ? await toPixels(input, { crop, resize, flipY })
        : { width: input.width, height: input.height, data: input.data.slice() }
  } catch (error) {
    throw new DOMException(`The source image could not be decoded: ${error.message}`, 'InvalidStateError')
  }
  if (options.premultiplyAlpha === 'premultiply') {
    premultiply(pixels.data)
    pixels.premultiplied = true
  }
  return new ImageBitmap(pixels)
}

// Texel layout per destination format: array type and which RGBA channel goes in each component.
const FORMATS = {
  rgba8unorm: [Uint8Array, [0, 1, 2, 3]],
  'rgba8unorm-srgb': [Uint8Array, [0, 1, 2, 3]],
  bgra8unorm: [Uint8Array, [2, 1, 0, 3]],
  'bgra8unorm-srgb': [Uint8Array, [2, 1, 0, 3]],
  rg8unorm: [Uint8Array, [0, 1]],
  r8unorm: [Uint8Array, [0]],
  rgba16float: [Uint16Array, [0, 1, 2, 3]],
  rg16float: [Uint16Array, [0, 1]],
  r16float: [Uint16Array, [0]],
  rgba32float: [Float32Array, [0, 1, 2, 3]],
  rg32float: [Float32Array, [0, 1]],
  r32float: [Float32Array, [0]],
}

// Half-float bit patterns of v / 255, the only values an 8-bit channel can take.
const HALF = Uint16Array.from({ length: 256 }, (_, v) => {
  const f32 = new Float32Array([v / 255])
  const bits = new Uint32Array(f32.buffer)[0]
  const exponent = ((bits >>> 23) & 0xff) - 112
  return exponent <= 0 ? 0 : (exponent << 10) | ((bits & 0x7fffff) >>> 13)
})

const encode = (ArrayType, value) =>
  ArrayType === Uint8Array ? value : ArrayType === Uint16Array ? HALF[value] : value / 255

/** Makes `copyExternalImageToTexture` write the pixels of the Node image sources above with `writeTexture`. */
export function installImageUpload(GPUQueue) {
  GPUQueue.prototype.copyExternalImageToTexture = function (source, destination, copySize) {
    const width = copySize.width ?? copySize[0]
    const height = copySize.height ?? copySize[1] ?? 1
    const layout = FORMATS[destination.texture.format]
    if (!layout || width * height === 0) return
    const [ArrayType, channels] = layout
    const image = source.source
    const pixels = pixelsOf(image) ?? blank(image?.width ?? width, image?.height ?? height)
    const x0 = source.origin?.x ?? source.origin?.[0] ?? 0
    const y0 = source.origin?.y ?? source.origin?.[1] ?? 0
    const multiply = destination.premultipliedAlpha === true && !pixels.premultiplied
    const sourceRow = (y) => (source.flipY ? pixels.height - 1 - (y0 + y) : y0 + y)

    let texels
    if (ArrayType === Uint8Array && channels.join() === '0,1,2,3' && !multiply && x0 >= 0 && y0 >= 0) {
      // The pixels are already the texels: upload them as they are, or copy the rows over.
      if (!source.flipY && x0 === 0 && y0 === 0 && width === pixels.width && height === pixels.height) {
        texels = pixels.data
      } else {
        texels = new Uint8Array(width * height * 4)
        const rowBytes = Math.max(0, Math.min(width, pixels.width - x0)) * 4
        for (let y = 0; y < height; y++) {
          const sy = sourceRow(y)
          if (sy < 0 || sy >= pixels.height || rowBytes === 0) continue
          const start = (sy * pixels.width + x0) * 4
          texels.set(pixels.data.subarray(start, start + rowBytes), y * width * 4)
        }
      }
    } else {
      texels = new ArrayType(width * height * channels.length)
      const rgba = [0, 0, 0, 0]
      for (let y = 0; y < height; y++) {
        const sy = sourceRow(y)
        for (let x = 0; x < width; x++) {
          const sx = x0 + x
          const i = (sy * pixels.width + sx) * 4
          const inside = sx >= 0 && sx < pixels.width && sy >= 0 && sy < pixels.height
          for (let c = 0; c < 4; c++) rgba[c] = inside ? pixels.data[i + c] : 0
          if (multiply) for (let c = 0; c < 3; c++) rgba[c] = Math.round((rgba[c] * rgba[3]) / 255)
          const o = (y * width + x) * channels.length
          for (let c = 0; c < channels.length; c++) texels[o + c] = encode(ArrayType, rgba[channels[c]])
        }
      }
    }
    this.writeTexture(
      { texture: destination.texture, mipLevel: destination.mipLevel ?? 0, origin: destination.origin ?? [0, 0, 0] },
      texels,
      { bytesPerRow: width * channels.length * ArrayType.BYTES_PER_ELEMENT, rowsPerImage: height },
      { width, height, depthOrArrayLayers: 1 },
    )
  }
}
