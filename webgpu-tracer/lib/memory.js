/**
 * The GPU memory the page's textures and buffers hold, as it creates and destroys them: each one's size from what it
 * was created with, as WebGPU sizes it, before Metal pads, aligns or compresses it.
 *
 *   const memory = watchMemory() // before the page creates its device
 *   memory.live() // the resources it holds now, as `{ kind, label, bytes, shape }`, from the largest
 *
 * A resource counts until the page destroys it: one it only drops lives on while a bind group or view uses it, and
 * garbage collection of its JavaScript object doesn't tell when that ends.
 */
import { globals } from 'webgpu'

/**
 * Starts counting the textures and buffers every GPU device creates. A texture the page writes from the CPU, as an
 * image it loaded, is a texture, and one only the GPU writes, drawing or computing it, a render target: three.js gives
 * every texture the usages of both.
 */
export function watchMemory() {
  const live = new Map() // id → its resource's record
  const ids = new WeakMap() // resource → id
  const records = new WeakMap() // texture → its record
  let next = 0
  const keep = (resource, record) => {
    // the timestamp queries' own buffers (gpu-timer.js) aren't the page's
    if (record.label.startsWith('webgpu-trace ')) return resource
    const id = next++
    live.set(id, record)
    ids.set(resource, id)
    return resource
  }
  const device = globals.GPUDevice.prototype
  const { createTexture, createBuffer } = device
  device.createTexture = function (descriptor) {
    const texture = createTexture.call(this, descriptor)
    const record = { kind: 'render target', label: descriptor?.label ?? '', ...textureSize(descriptor) }
    records.set(texture, record)
    return keep(texture, record)
  }
  // the copies from the CPU into a texture
  const uploads = [
    [globals.GPUQueue.prototype, 'writeTexture', 0],
    [globals.GPUQueue.prototype, 'copyExternalImageToTexture', 1],
    [globals.GPUCommandEncoder.prototype, 'copyBufferToTexture', 1],
  ]
  for (const [prototype, name, at] of uploads) {
    const original = prototype[name]
    prototype[name] = function (...args) {
      const record = records.get(args[at]?.texture)
      if (record) record.kind = 'texture'
      return original.apply(this, args)
    }
  }
  device.createBuffer = function (descriptor) {
    const buffer = createBuffer.call(this, descriptor)
    const bytes = Number(descriptor?.size) || 0
    return keep(buffer, { kind: 'buffer', label: descriptor?.label ?? '', bytes, shape: '' })
  }
  for (const resource of [globals.GPUTexture.prototype, globals.GPUBuffer.prototype]) {
    const { destroy } = resource
    resource.destroy = function () {
      live.delete(ids.get(this))
      return destroy.call(this)
    }
  }
  return { live: () => [...live.values()].sort((a, b) => b.bytes - a.bytes) }
}

/**
 * A texture's bytes from its `descriptor`, every mip level of every layer and sample, its width, height, format and
 * mips, and its shape, like `2048×2048×6, 12 mips, rgba16float`.
 */
export function textureSize(descriptor = {}) {
  const size = descriptor.size ?? []
  const [width, height = 1, layers = 1] = Array.isArray(size)
    ? size
    : [size.width, size.height ?? 1, size.depthOrArrayLayers ?? 1]
  const mips = descriptor.mipLevelCount ?? 1
  const samples = descriptor.sampleCount ?? 1
  const deep = descriptor.dimension === '3d'
  const { bytes: blockBytes, block: [blockWidth, blockHeight] } = texelOf(String(descriptor.format ?? ''))
  let bytes = 0
  for (let mip = 0; mip < mips; mip++) {
    const across = Math.ceil(Math.max(1, width >> mip) / blockWidth)
    const down = Math.ceil(Math.max(1, height >> mip) / blockHeight)
    // a 3D texture's depth halves with each mip, as an array's layers don't
    bytes += across * down * blockBytes * (deep ? Math.max(1, layers >> mip) : layers)
  }
  const shape = [
    [width, height, layers].slice(0, layers > 1 ? 3 : height > 1 ? 2 : 1).join('×'),
    mips > 1 ? `${mips} mips` : '',
    samples > 1 ? `${samples}× MSAA` : '',
    descriptor.format,
  ]
  const format = String(descriptor.format ?? '')
  return { bytes: bytes * samples, width, height, format, mips, shape: shape.filter(Boolean).join(', ') }
}

/**
 * A texture format's bytes per texel, or per block of `block` texels for a compressed one. Depth with stencil takes 8
 * bytes, as Metal stores it, and an unknown format 4.
 */
function texelOf(format) {
  const astc = /^astc-(\d+)x(\d+)/.exec(format)
  if (astc) return { bytes: 16, block: [Number(astc[1]), Number(astc[2])] }
  if (/^bc[14]-/.test(format) || /^(etc2-rgb8|eac-r11)/.test(format)) return { bytes: 8, block: [4, 4] }
  if (/^bc\d/.test(format) || /^(etc2-rgba8|eac-rg11)/.test(format)) return { bytes: 16, block: [4, 4] }
  const depth = { stencil8: 1, depth16unorm: 2, depth24plus: 4, depth32float: 4 }
  if (format in depth) return { bytes: depth[format], block: [1, 1] }
  if (/stencil8$/.test(format)) return { bytes: 8, block: [1, 1] }
  if (/^(rgb9e5|rgb10a2|rg11b10)/.test(format)) return { bytes: 4, block: [1, 1] }
  const [, channels, bits] = /^(rgba|bgra|rg|r)(8|16|32)/.exec(format) ?? []
  if (!channels) return { bytes: 4, block: [1, 1] }
  return { bytes: ((channels === 'bgra' ? 4 : channels.length) * Number(bits)) / 8, block: [1, 1] }
}
