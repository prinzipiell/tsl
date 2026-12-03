/**
 * A demo run's report: made-up numbers, shaped like the report webgpu-trace prints, and chosen to show every part of
 * it. Times are ms a frame, sizes bytes, loads shares of a unit's peak from 0 to 1.
 */

export const BUDGET_MS = 1000 / 60

// the colors a frame's top passes get, in order; the last is for the rest
export const PASS_COLORS = ['#5eead4', '#e879f9', '#fbbf24', '#818cf8', '#4ade80', '#e2e8f0', '#d7875f']

export const run = {
  command: 'npx webgpu-trace examples/meadow.html --click=Start --toggle=TAA --hide=Fireflies',
  page: 'examples/meadow.html',
  size: '1920×1080',
  pixelRatio: 1,
  machine: 'Apple M4 Pro · macOS 27.1',
  effectNames: ['Grass', 'Ambient occlusion', 'Shadows', 'Bloom', 'TAA', 'Fireflies'],
  // the progress lines, as the terminal prints them while it runs; `s` is the time a task took
  steps: [
    { kind: 'note', text: 'Loading examples/meadow.html at 1920×1080, devicePixelRatio 1' },
    { kind: 'task', text: 'Clicking "Start"', s: 1 },
    { kind: 'task', text: 'Animating the page for 3 s', s: 3 },
    { kind: 'note', text: 'Effects: Grass, Ambient occlusion, Shadows, Bloom, TAA, Fireflies' },
    { kind: 'task', text: 'Recording with Instruments', s: 24 },
    { kind: 'task', text: 'Saving the trace', s: 9 },
    { kind: 'task', text: 'Reading the trace', s: 4 },
    { kind: 'task', text: 'Profiling its shaders with gpudebug', s: 41 },
    { kind: 'task', text: 'Recording the GPU counters', s: 12 },
    { kind: 'task', text: 'Saving the trace', s: 5 },
    { kind: 'task', text: 'Reading the counters', s: 2 },
  ],
}

export const gpuTime = {
  fps: 37,
  frameMs: 27.31,
  // the frame's share of the 60 fps budget, printed in red past 100%
  budgetShare: 27.31 / BUDGET_MS,
  channels: { vertex: 10.55, fragment: 14.48, compute: 2.28 },
}

// every pass, longest first, with the time each GPU channel spent on it
export const passes = [
  { name: 'Scene → output', ms: 10.84, channels: { vertex: 5.12, fragment: 5.72 } },
  { name: 'Depth and normals → output', ms: 6.21, channels: { vertex: 4.03, fragment: 2.18 } },
  { name: 'GTAONode', ms: 3.42, channels: { fragment: 3.42 } },
  { name: 'Grass culling', ms: 2.18, channels: { compute: 2.18 } },
  { name: 'Shadow Map [ Sun ] → ShadowMap', ms: 1.96, channels: { vertex: 1.31, fragment: 0.65 } },
  { name: 'TAAUNode', ms: 1.27, channels: { fragment: 1.27 } },
  { name: 'Bloom', ms: 0.71, channels: { fragment: 0.71 } },
  { name: 'RenderPipeline → canvas', ms: 0.38, channels: { fragment: 0.38 } },
  { name: 'Water reflection → RTT 960×540', ms: 0.24, channels: { vertex: 0.09, fragment: 0.15 } },
  { name: "copies and Dawn's own passes", ms: 0.1, channels: { compute: 0.1 } },
]

// the frame graph's legend: the top six passes, then the rest as one
export const legend = [
  ...passes.slice(0, 6).map((pass, i) => ({ name: pass.name, ms: pass.ms, color: PASS_COLORS[i] })),
  { name: '4 more passes', ms: 1.43, color: PASS_COLORS[6] },
]

/**
 * How much each effect changes the frame's time, on against off, switched `rounds` times at full speed. `spread` is
 * the ± of its 95% interval, shown where it's wide; `source` is how it was given.
 */
export const effects = {
  rounds: 3,
  recordings: 2,
  tolerance: 0.5,
  detail: "how much each changes the frame's time, on against off · ± its margin of error, 95% sure",
  rows: [
    { name: 'Grass', ms: 9.84, spread: 0.06, source: 'export' },
    { name: 'Ambient occlusion', ms: 4.12, spread: 0.03, source: 'export' },
    { name: 'Shadows', ms: 2.31, spread: 0, source: 'export' },
    { name: 'TAA', ms: 1.29, spread: 0, source: '--toggle' },
    { name: 'Bloom', ms: 0.68, spread: 0.02, source: 'export' },
    // a cost within its noise prints as 0
    { name: 'Fireflies', ms: 0, spread: 0.03, source: '--hide' },
  ],
}

/**
 * The costliest shaders, from gpudebug's replay of one captured frame. `mark`: '~' when the shaders of a pass split
 * its time by their replay times, '*' when its pass matches no Passes row and it keeps its replay time. `spills` is
 * bytes a thread spills, `occupancyMax` the most occupancy the GPU allowed, with `footnote` saying what lowered it.
 */
export const shaders = {
  detail: "the costliest, their GPU time a frame, and what holds each back in gpudebug's replay",
  rows: [
    {
      name: 'Grass',
      stage: 'vertex',
      ms: 7.84,
      mark: '~',
      heldBy: 'waiting',
      calls: 2,
      instructions: '21 G',
      registers: 47,
      spills: 0,
      load: {
        f32: 0.41,
        f16: 0.06,
        integer: 0.35,
        complex: 0.09,
        branching: 0.01,
        textureReads: 0.04,
        textureWrites: 0.01,
        textureCache: 0.09,
        l1: 0.22,
        lastLevelCache: 0.16,
        deviceMemory: 0.12,
      },
      occupancy: 0.19,
      occupancyMax: 0.54,
    },
    {
      name: 'Terrain',
      stage: 'fragment',
      ms: 3.86,
      mark: '~',
      heldBy: 'math',
      calls: 1,
      instructions: '7.2 G',
      registers: 52,
      spills: 0,
      load: {
        f32: 0.63,
        f16: 0.12,
        integer: 0.28,
        complex: 0.21,
        branching: 0.03,
        textureReads: 0.18,
        textureWrites: 0.02,
        textureCache: 0.27,
        l1: 0.19,
        lastLevelCache: 0.24,
        deviceMemory: 0.09,
      },
      occupancy: 0.48,
    },
    {
      name: 'GTAO',
      stage: 'fragment',
      ms: 3.42,
      heldBy: 'texture cache',
      calls: 1,
      instructions: '2.4 G',
      registers: 48,
      spills: 0,
      load: {
        f32: 0.33,
        f16: 0.04,
        integer: 0.1,
        complex: 0.09,
        branching: 0,
        textureReads: 0.47,
        textureWrites: 0.2,
        textureCache: 0.58,
        l1: 0.11,
        lastLevelCache: 0.19,
        deviceMemory: 0.05,
      },
      occupancy: 0.34,
      occupancyMax: 0.44,
    },
    {
      name: 'Grass',
      stage: 'fragment',
      ms: 2.31,
      mark: '~',
      heldBy: 'waiting',
      calls: 2,
      instructions: '9.1 G',
      registers: 43,
      spills: 0,
      load: {
        f32: 0.44,
        f16: 0.08,
        integer: 0.38,
        complex: 0.1,
        branching: 0.01,
        textureReads: 0.18,
        textureWrites: 0.01,
        textureCache: 0.4,
        l1: 0.14,
        lastLevelCache: 0.31,
        deviceMemory: 0.11,
      },
      occupancy: 0.26,
      occupancyMax: 0.42,
      footnote: 1,
    },
    {
      name: 'GrassCull',
      stage: 'compute',
      ms: 2.18,
      heldBy: 'branching',
      calls: 1,
      instructions: '1.2 G',
      registers: 96,
      spills: 64,
      load: {
        f32: 0.22,
        f16: 0,
        integer: 0.46,
        complex: 0.04,
        branching: 0.57,
        textureReads: 0,
        textureWrites: 0,
        textureCache: 0,
        l1: 0.38,
        lastLevelCache: 0.29,
        deviceMemory: 0.21,
      },
      occupancy: 0.31,
    },
    {
      name: 'ShadowMaterial',
      stage: 'fragment',
      ms: 0.65,
      mark: '~',
      heldBy: 'math',
      calls: 1,
      instructions: '2.2 G',
      registers: 36,
      spills: 0,
      load: {
        f32: 0.55,
        f16: 0.02,
        integer: 0.59,
        complex: 0.13,
        branching: 0.08,
        textureReads: 0,
        textureWrites: 0.02,
        textureCache: 0,
        l1: 0.06,
        lastLevelCache: 0.09,
        deviceMemory: 0.04,
      },
      occupancy: 0.77,
    },
    {
      name: 'BloomBlur',
      stage: 'fragment',
      ms: 0.52,
      mark: '*',
      heldBy: 'texture reads',
      calls: 6,
      instructions: '0.4 G',
      registers: 24,
      spills: 0,
      load: {
        f32: 0.18,
        f16: 0.31,
        integer: 0.06,
        complex: 0.01,
        branching: 0,
        textureReads: 0.61,
        textureWrites: 0.24,
        textureCache: 0.36,
        l1: 0.08,
        lastLevelCache: 0.22,
        deviceMemory: 0.17,
      },
      occupancy: 0.62,
    },
  ],
  footnotes: { 1: 'the most it allowed, lowered by texture decompression stalls' },
}

// the words the Shaders and Limits tables use, explained under them
export const glossary = [
  ['math', 'math units at 50% of their peak or more: do less math'],
  ['branching', 'control flow at 50% of its peak or more: branch less, or more alike across neighbours'],
  ['texture cache', 'that memory unit at 50% of its peak or more: move less data'],
  ['waiting', 'no unit at 50% of its peak: its threads mostly waited, on memory or for work'],
  ['~', "its pass's time, split between the pass's shaders by their times in gpudebug's replay"],
  ['*', "in a pass that matches no Passes row: it keeps its time in gpudebug's replay"],
  ['▲ spills', 'registers each thread keeps in slower memory: keep fewer values alive'],
  ['▲ threads a group', "the most threads a group holds, below the GPU's 1024, as its kernel uses so many registers"],
  ['percentages', "each unit's load, of its peak"],
  ['occupancy', "the share of the GPU's thread slots its threads held (of the most it allowed, if shown)"],
]

// what holds each pass of 3% of the frame or more back, from the GPU's counters as the page ran
export const limits = {
  detail: "what holds each pass back, from the GPU's counters as the page ran",
  rows: [
    {
      pass: 'Scene → output',
      ms: 10.84,
      heldBy: 'last level cache',
      load: {
        f32: 0.51,
        f16: 0.08,
        integer: 0.44,
        complex: 0.1,
        branching: 0.01,
        textureReads: 0.12,
        textureCache: 0.21,
        l1: 0.18,
        lastLevelCache: 0.63,
        deviceMemory: 0.47,
      },
      occupancy: 0.2,
    },
    {
      pass: 'Depth and normals → output',
      ms: 6.21,
      heldBy: 'math',
      load: {
        f32: 0.43,
        f16: 0.02,
        integer: 0.54,
        complex: 0.12,
        branching: 0,
        textureReads: 0,
        textureCache: 0,
        l1: 0.09,
        lastLevelCache: 0.42,
        deviceMemory: 0.31,
      },
      occupancy: 0.31,
    },
    {
      pass: 'GTAONode',
      ms: 3.42,
      heldBy: 'texture cache',
      load: {
        f32: 0.31,
        f16: 0.03,
        integer: 0.17,
        complex: 0.07,
        branching: 0.01,
        textureReads: 0.46,
        textureCache: 0.58,
        l1: 0.1,
        lastLevelCache: 0.41,
        deviceMemory: 0.01,
      },
      occupancy: 0.21,
    },
    {
      pass: 'Grass culling',
      ms: 2.18,
      heldBy: 'branching',
      load: {
        f32: 0.22,
        f16: 0,
        integer: 0.46,
        complex: 0.04,
        branching: 0.57,
        textureReads: 0,
        textureCache: 0,
        l1: 0.38,
        lastLevelCache: 0.29,
        deviceMemory: 0.21,
      },
      occupancy: 0.31,
    },
    {
      pass: 'Shadow Map [ Sun ] → ShadowMap',
      ms: 1.96,
      heldBy: 'waiting',
      load: {
        f32: 0.14,
        f16: 0,
        integer: 0.05,
        complex: 0.02,
        branching: 0,
        textureReads: 0,
        textureCache: 0,
        l1: 0.04,
        lastLevelCache: 0.38,
        deviceMemory: 0.28,
      },
      occupancy: 0.17,
    },
    {
      pass: 'TAAUNode',
      ms: 1.27,
      heldBy: 'texture reads',
      load: {
        f32: 0.24,
        f16: 0.11,
        integer: 0.08,
        complex: 0.03,
        branching: 0,
        textureReads: 0.54,
        textureCache: 0.44,
        l1: 0.07,
        lastLevelCache: 0.33,
        deviceMemory: 0.26,
      },
      occupancy: 0.4,
    },
  ],
  // the same run on an M1 or M2, where a compute kernel's registers cap its threadgroup
  m1: {
    pass: 'Grass culling',
    threads: 640,
    note: 'On an M1 or M2, a kernel that uses so many registers that a threadgroup can’t hold 1024 threads gets a ▲ with the most it holds.',
  },
}

/**
 * The GPU memory the page holds as the run ends, by kind, then its largest resources by their labels. `metal` is
 * what Metal allocated, from the captured frame.
 */
export const memory = {
  kinds: [
    { name: 'Textures', bytes: 41.6e6, count: 12, metal: 42.9e6 },
    { name: 'Render targets', bytes: 318e6, count: 31, metal: 327e6 },
    { name: 'Buffers', bytes: 176e6, count: 58, metal: 181e6 },
  ],
  total: { bytes: 535.6e6, metal: 550.9e6 },
  largest: [
    { name: 'GrassInstances', bytes: 96e6, shape: 'buffer ×3', metal: 96.2e6 },
    { name: 'ShadowMap', bytes: 64e6, shape: '4096×4096, rgba8unorm', metal: 64.5e6 },
    { name: 'ShadowDepthTexture', bytes: 64e6, shape: '4096×4096, depth24plus', metal: 64.5e6 },
    { name: 'output-msaa', bytes: 66.4e6, shape: '1920×1080, 4× MSAA, rgba16float', metal: 67.8e6 },
    { name: 'depth', bytes: 33.2e6, shape: '1920×1080, 4× MSAA, depth24plus', metal: 34.1e6 },
    { name: 'output', bytes: 33.2e6, shape: '1920×1080, rgba16float ×2', metal: 33.9e6 },
    { name: 'terrain_albedo.ktx2', bytes: 22.4e6, shape: '4096×4096, 13 mips, bc7-rgba-unorm-srgb', metal: 22.4e6 },
    { name: 'unnamed buffer', bytes: 41e6, shape: 'buffer ×19' },
    { name: 'canvas', bytes: 8.3e6, shape: '1920×1080, bgra8unorm', metal: 8.8e6 },
  ].sort((a, b) => b.bytes - a.bytes),
}

/**
 * Where on screen the longest render pass's fragment shaders spent their time, from gpudebug's replay. `draws` are
 * the draw calls by their share of the pass's cost; `perPixel` those whose pixels cost more than the average.
 */
export const heatmaps = {
  pass: 'Scene → output',
  ms: 10.84,
  folder: 'meadow-2026-11-26T10-42-07.heatmaps/scene-output',
  maps: [
    {
      key: 'cost',
      title: 'Cost',
      detail: "where the pass's fragment shaders spent their time",
      scale: ['cheapest', 'costliest'],
    },
    { key: 'draws', title: 'Draw calls', detail: 'which one shaded each pixel', scale: ['cheapest', 'costliest'] },
    {
      key: 'overdraw',
      title: 'Overdraw',
      detail: 'layers shaded per pixel',
      scale: ['fewest layers', 'most'],
      dark: 'dark: shaded once',
    },
    { key: 'divergence', title: 'Divergence', detail: 'lanes idled by branches', scale: ['fewest idle lanes', 'most'] },
    { key: 'instructions', title: 'Instructions', detail: 'instructions run per pixel', scale: ['fewest', 'most'] },
  ],
  draws: [
    { name: 'Grass', share: 0.61 },
    { name: 'Terrain', share: 0.27 },
    { name: 'Leaves', share: 0.07 },
    { name: 'Bark', share: 0.03 },
    { name: 'Sky', share: 0.02 },
  ],
  perPixel: [
    { name: 'Leaves', times: 1.4, share: 0.07 },
    { name: 'Bark', times: 1.1, share: 0.03 },
  ],
  passesSaved: 5,
  images: 40,
}

// the CLI's flags, as the README lists them
export const flags = [
  ['--settle=s', '3', 'Seconds of animation before recording, and again after --click.'],
  ['--click=text', '', 'Clicks the element with this text first, to get past a start screen.'],
  [
    '--toggle=name,folder/name',
    'the exported effects',
    'The effects to cost instead, exported ones or checkboxes. none costs none.',
  ],
  ['--toggle-rounds=n', '3', 'Times each effect is switched off and on in one recording.'],
  ['--hide=name,name', '', 'Also costs the visibility of these three.js objects.'],
  [
    '--out=file',
    '/tmp/<page>-<date>.trace',
    'Where to save the trace, with its Chrome trace, .gputrace, screenshot and heatmaps beside it.',
  ],
  ['--gpu-clock', 'off', "Samples the GPU's clock with powermetrics, through sudo."],
  ['--size=WxH', 'a maximized Chrome tab', 'The window in CSS pixels.'],
  ['--pixel-ratio=n', "the screen's DPI", "The page's devicePixelRatio."],
  ['--timeout=s', '120', 'Longest wait for the page to load, or for a block of frames.'],
  ['--toggle-tolerance=s', '0.0005', "An effect has settled once its cost's 95% interval is within ± this."],
  ['--logs', 'off', "Shows the page's console output."],
]

export const repo = 'https://github.com/marcofugaro/webgpu-trace'
