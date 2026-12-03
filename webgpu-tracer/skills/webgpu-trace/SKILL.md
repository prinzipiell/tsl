---
name: webgpu-trace
description: Profile a WebGPU or three.js page's GPU performance from the command line: on macOS with Xcode's Instruments, on Windows and Linux with WebGPU timestamp queries. Reports the GPU time per frame, per render or compute pass, per effect (bloom, shadows, any switch) and per shader, what holds each back (math, branching, texture reads, caches, memory), register spills, GPU memory by texture and buffer, and heatmaps of where on screen fragment shaders spend their time. Use it when asked why a WebGPU or three.js scene is slow or misses 60 fps, which pass, shader, effect or object costs the most, how much GPU memory a scene holds, or whether an optimization made the GPU faster.
---

# webgpu-trace

`webgpu-trace` runs a WebGPU page in Node, on Dawn and the Mac's Metal GPU, without a browser or a dev server. It
records the page with Instruments' `xctrace` and prints a plain-text report.

## Requirements

- On Windows or Linux: a GPU driver with WebGPU timestamp queries. The report then has no Shaders, Heatmaps or GPU
  limits sections, render passes aren't split into vertex and fragment work, and there's no `.trace`, `.gputrace` or
  `--gpu-clock`; everything else below applies.
- On macOS: Xcode installed, opened once to accept its license: `xcrun xctrace version` must work.
- Node.js 22.15 or newer.
- For the Shaders and Heatmaps sections: an M3 or later, macOS 27, a GUI login session and Developer Mode. Turning on
  Developer Mode takes the user's password, so ask them to run `sudo DevToolsSecurity -enable`. Without these the
  report has every other section, and its Notes say why the shaders weren't profiled.

## Run it

Run it from the page's project folder, the one that serves `/` as Vite does, with the page's file path:

```sh
npx -y webgpu-trace index.html
npx -y webgpu-trace examples/physics.html --click=Start
npx -y webgpu-trace examples/sky.html --toggle=Bloom/Enabled --hide=Trees
```

- Give a file path in the project, never a URL. Files in `public/` are served at the root too. The page's code runs as
  Node code, unsandboxed: run only pages you trust.
- A run takes a few minutes, more with more effects. It waits as long as another run, or any job holding the
  machine-wide lock `/tmp/gpu-lock`, uses the GPU, and says who holds it. Run it in the background or with a timeout
  of 10 minutes or more. Run one at a time, with no other GPU work going.
- Don't pass `--gpu-clock` unless the user is there to type it: it asks for a sudo password.
- A run can save over 1 GB, by default at `/tmp/<page>-<date>.*`. `--out` must name a file that doesn't exist yet.
  Delete old runs' files when the disk runs low.
- For runs you will compare, pass the same `--size` and `--pixel-ratio`: by default both follow the main screen.

| Flag | Default | |
| --- | --- | --- |
| `--settle=s` | 3 | Seconds of animation before recording, and again after `--click`. |
| `--click=text` | | Clicks the element with this text first, to get past a start screen. |
| `--toggle=name,folder/name` | the exported effects | The effects to cost: exported ones, or checkboxes by label (`Bloom/Enabled` is the "Enabled" checkbox in lil-gui's "Bloom" folder). `none` costs none. |
| `--toggle-rounds=n` | 3 | Times each effect is switched off and on in one recording. |
| `--hide=name,name` | | Also costs the visibility of these three.js objects, by name. |
| `--out=file` | `/tmp/<page>-<date>.trace` | The trace, with the other files beside it. |
| `--size=WxH` | a maximized Chrome tab | The window in CSS pixels. |
| `--pixel-ratio=n` | the screen's | The page's `devicePixelRatio`. |
| `--timeout=s` | 120 | Longest wait for the page to load, or for a block of frames. |
| `--toggle-tolerance=s` | 0.0005 | An effect has settled once its cost's 95% interval is within ± this. |
| `--logs` | off | Shows the page's console output, to debug a page that fails to load. |
| `--gpu-clock` | off | Samples the GPU's clock through sudo, which asks for a password. |

## Cost an effect

The Effects section times each effect on against off. Name the effects in one of three ways:

- Export an `effects` object from the page's module script, a switch for each effect the page starts with on. This
  is the way to cost any feature you're working on:

  ```js
  export const effects = {
    Bloom: (enabled) => {
      bloomPass.enabled = enabled
    },
  }
  ```

  A Vite build drops this export: on a build, use `--toggle`.

- `--toggle=Bloom` clicks the page's checkbox labelled "Bloom", from lil-gui or any HTML.
- `--hide=Trees,Water` costs the visibility of the three.js objects with those names.

## Read the report

First open the screenshot, the `.png` the report lists at its end, to check that the page drew its scene and not a
start screen (pass `--click`), a loader (raise `--settle`) or an error. Then read the sections in order:

- **GPU time**: the frame's GPU time against the 16.67 ms of 60 fps, and its largest passes. The page's fps is on the
  heading line. Vertex, Fragment and Compute split the time by stage.
- **Passes**: each pass's GPU time a frame. Passes go by three.js's scene and render target names, like
  `scene → output`, or by their WebGPU labels.
- **Effects**: what each effect adds to the frame, ± its margin of error, 95% sure. When the margin is larger than the
  cost, the effect didn't settle: the cost is noise, not a measurement.
- **Shaders**: the costliest shaders, by their pass's time. `~` marks a pass's time split between its shaders,
  `*` one timed only in gpudebug's replay. Also: their draws or dispatches, instructions, registers and `▲` spills.
- **Limits**: what holds back each pass that takes 3% of the frame or more, and each unit's load as a share of its
  peak. `▲` under threads a group, on an M1 or M2, means a compute kernel's registers cap its threadgroup.
- **GPU memory**: the textures, render targets and buffers the page holds, and the largest, by label.
- **Heatmaps**: PNGs of where each render pass spent its fragment time: cost, the draw call that shaded
  each pixel, overdraw, divergence and instructions. Open the images.
- **Notes**: frames left out because other processes used the GPU, effects that didn't settle, render passes the GPU
  split, GPU hangs, Low Power Mode, and why shaders weren't profiled.
- **From the page**: its console errors and warnings.

The `.html` beside the trace, linked as the report's last line, is the same report as a page for people: point the
user to it. The `.gputrace` opens in Xcode's Metal Debugger, which costs each line of a shader. The `.json` opens in
Chrome DevTools' Performance panel or Perfetto.

## Act on it

| Held back by, or marked | Fix |
| --- | --- |
| math | Do less math: cheaper functions, fewer pixels or threads, work moved out of the shader. |
| branching | Simplify the shader's control flow. |
| texture reads, a cache, device memory | Move less data: smaller formats, fewer or lower resolution reads and targets. |
| waiting | No unit is busy: threads wait on memory or for work. Look at occupancy and spills. |
| `▲` spills | Keep fewer values alive in the shader. |
| overdraw | A depth prepass, sorting opaque objects front to back, fewer transparent layers. |
| divergence | An `if`, loop or `discard` splits neighbouring pixels. |
| instructions | A simpler shader, or a cheaper level of detail where they're high. |

Check every change with a run before and a run after, with the same flags, and compare the frame's and the passes'
times. Timings from different Macs aren't comparable. A change within an effect's ± margin is noise. Instruction counts
vary between profiles of one frame: don't read a change in them as a regression.

## Pitfalls

- The page runs in Node with happy-dom, not in Chrome: a browser API it lacks can fail the load. `--logs` shows why.
- There is no IndexedDB. A page that caches baked data there bakes it again on every run, and the report times the
  bake: when the fps is far below the browser's, look for one-off GPU work outside the frames.
- The page's clock advances 1/60 s per frame, so each frame does the same work at any frame rate.
