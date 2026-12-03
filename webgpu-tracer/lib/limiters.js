/**
 * The GPU counters that tell what keeps work busy, read from Instruments' recording (trace.js) and from gpudebug's
 * replay (capture.js), and what they say holds a shader back.
 *
 *   boundOf([{ name: 'F32', value: 86 }, { name: 'texture cache', value: 14 }]) // 'ALU'
 *   boundOf([{ name: 'control flow', value: 90 }, { name: 'F32', value: 54 }]) // 'control flow'
 */

// Each unit's limiter, the time it was busy or stalled as a share of its peak, named as the report names them. Launch
// limiters, high whenever the cores are full, are left out.
export const LIMITERS = {
  'F32 Limiter': 'F32',
  'F16 Limiter': 'F16',
  'Integer and Conditional Limiter': 'int & conditional',
  'Integer and Complex Limiter': 'int & complex',
  'Control Flow Limiter': 'control flow',
  'L1 Cache Limiter': 'L1 cache',
  'Texture Read Limiter': 'texture reads',
  'Texture Read Cache Limiter': 'texture cache',
  'Texture Write Limiter': 'texture writes',
  'MMU Limiter': 'device memory',
  'Last Level Cache Limiter': 'last level cache',
  'Neural Accelerator Limiter': 'neural accelerator',
}
// the share of the shader cores' resources the threads hold
export const OCCUPANCY = 'Total Occupancy'
// the most of them the GPU lets the threads hold, which it lowers under the INFLUENCES
export const OCCUPANCY_TARGET = 'Occupancy Manager Target'
export const INFLUENCES = {
  'Register Pressure Influence': 'register pressure',
  'L1 Cache Pressure Influence': 'L1 cache pressure',
  'Memory Request Stalls Influence': 'memory request stalls',
  'Texture Decompression Stalls Influence': 'texture decompression stalls',
}

// the kinds of work the units do, and the units that do math; the others move memory
export const KINDS = ['ALU', 'control flow', 'memory']
const ALU = new Set(['F32', 'F16', 'int & conditional', 'int & complex', 'neural accelerator'])
// the share of its peak, in %, at which a unit holds the work back
export const BOUND = 50

/** The kind of work a unit does, by the report's name for it: one of KINDS. */
export const kindOf = (unit) => (unit === 'control flow' ? unit : ALU.has(unit) ? 'ALU' : 'memory')

/**
 * What holds work back, from its `limiters`, `{ name, value }` in %: one of KINDS when its busiest unit, of that kind,
 * runs at BOUND or more, else 'waiting', as its threads mostly wait, on memory or for work. Null without any.
 */
export function boundOf(limiters) {
  const busiest = limiters.reduce((top, limiter) => (limiter.value > (top?.value ?? -1) ? limiter : top), null)
  if (!busiest) return null
  return busiest.value >= BOUND ? kindOf(busiest.name) : 'waiting'
}
