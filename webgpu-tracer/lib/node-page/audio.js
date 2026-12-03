/**
 * Web Audio that plays nothing and throws nothing, for pages that play some: the context's clock, state, sample rate
 * and buffers are real, and any node, param or method a page reaches for is there and does nothing.
 */

// Something a page can do anything with: its properties are more of it until set, calling it or `new` gives more, it
// reads as 0 or '', and it isn't a promise, so awaiting it goes on at once.
function silent(own = {}) {
  return new Proxy(function () {}, {
    get(target, key) {
      if (Object.hasOwn(own, key)) return own[key]
      if (key === Symbol.toPrimitive) return (hint) => (hint === 'string' ? '' : 0)
      if (typeof key === 'symbol' || key === 'then') return undefined
      return (own[key] = silent())
    },
    set(target, key, value) {
      own[key] = value
      return true
    },
    apply: () => silent(),
    construct: () => silent(),
  })
}

// A buffer of silence, with real samples
function audioBuffer({ numberOfChannels = 1, length = 1, sampleRate = 48000 } = {}) {
  const channels = Array.from({ length: numberOfChannels }, () => new Float32Array(length))
  return silent({
    numberOfChannels,
    length,
    sampleRate,
    duration: length / sampleRate,
    getChannelData: (channel) => channels[channel],
    copyFromChannel: (destination, channel, offset = 0) =>
      destination.set(channels[channel].subarray(offset, offset + destination.length)),
    copyToChannel: (source, channel, offset = 0) => channels[channel].set(source, offset),
  })
}

export class AudioContext {
  constructor(options) {
    const sampleRate = options?.sampleRate ?? 48000
    const start = performance.now()
    const enter = (state) => () => {
      own.state = state
      return Promise.resolve()
    }
    const own = {
      state: 'running',
      sampleRate,
      baseLatency: 0,
      outputLatency: 0,
      get currentTime() {
        return (performance.now() - start) / 1000
      },
      createBuffer: (numberOfChannels, length, rate) => audioBuffer({ numberOfChannels, length, sampleRate: rate }),
      decodeAudioData(data, onSuccess) {
        const buffer = audioBuffer({ sampleRate })
        onSuccess?.(buffer)
        return Promise.resolve(buffer)
      },
      resume: enter('running'),
      suspend: enter('suspended'),
      close: enter('closed'),
      audioWorklet: silent({ addModule: () => Promise.resolve() }),
    }
    return silent(own)
  }
}
