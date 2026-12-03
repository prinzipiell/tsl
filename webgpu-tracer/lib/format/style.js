/**
 * The console's look: chalk's colors, which follow the terminal (and NO_COLOR, FORCE_COLOR), and text wrapped to its
 * width with hanging indents.
 *
 *   console.log(item(chalk.yellow('▲'), 'A long warning that wraps under its own first word…'))
 *   const { task, note, end } = steps({ animate: stdout.isTTY })
 */
import { hrtime, stdout } from 'node:process'
import { clearInterval, setInterval } from 'node:timers'
import { stripVTControlCharacters } from 'node:util'
import chalk from 'chalk'
import spinners from 'cli-spinners'

export { chalk }

// the terminal's width, at most 120 columns, as longer lines read poorly
export const COLUMNS = Math.min(stdout.columns || 100, 120)

/** `text`'s width on screen, without its colors. */
export const widthOf = (text) => stripVTControlCharacters(text).length

/**
 * `text` broken at spaces into lines of at most `width` columns, the first `firstWidth`, words longer than that left
 * whole.
 */
export function wrap(text, width, firstWidth = width) {
  const lines = []
  for (const paragraph of String(text).split('\n')) {
    let line = ''
    for (const word of paragraph.split(' ')) {
      if (line && widthOf(line) + 1 + widthOf(word) > (lines.length === 0 ? firstWidth : width)) {
        lines.push(line)
        line = word
      } else line = line ? `${line} ${word}` : word
    }
    lines.push(line)
  }
  return lines
}

/**
 * `text` after `marker` at `indent`, its lines styled with `style` and wrapped to line up under the first, or two
 * columns in when the marker is long: a bullet, a step, a labelled value.
 */
export function item(marker, text, { indent = 2, style = (line) => line } = {}) {
  const lead = ' '.repeat(indent) + (marker ? `${marker} ` : '')
  const hang = ' '.repeat(widthOf(lead) <= COLUMNS / 3 ? widthOf(lead) : indent + 2)
  return wrap(text, Math.max(COLUMNS - hang.length, 20), Math.max(COLUMNS - widthOf(lead), 20))
    .map((line, i) => (i === 0 ? lead : hang) + style(line))
    .join('\n')
}

/** A heading: its name, styled with `style`, then what it shows, dimmed. */
export const heading = (name, detail, style = chalk.bold) =>
  item(`${style(name)} ${chalk.dim('—')}`, detail, { style: chalk.dim })

/**
 * A run's progress, a line each. A task shows a spinner and the time it has taken while it runs, when `animate`, and
 * a ✔ and that time once the next line starts or `end(mark)` ends it; without `animate` it's a plain line. A note is
 * a line of its own.
 */
export function steps({ animate = false } = {}) {
  const { frames, interval } = spinners.dots
  // Node's clock: a page pins its own performance.now()
  const now = () => Number(hrtime.bigint() / 1_000_000n)
  const took = (start) => (now() - start >= 1000 ? `${Math.round((now() - start) / 1000)} s` : '')
  let running = null

  const end = (mark = chalk.green('✔')) => {
    if (!running) return
    clearInterval(running.timer)
    const time = took(running.start)
    stdout.write(`\r\x1b[K${item(mark, time ? `${running.text} ${chalk.dim(`· ${time}`)}` : running.text)}\n`)
    running = null
  }
  const note = (text) => {
    end()
    stdout.write(`${item(chalk.cyan('›'), text)}\n`)
  }
  // `still` draws the line once: a terminal redrawing a spinner takes GPU time from a page being timed
  const task = (text, { still = false } = {}) => {
    if (!animate) return note(text)
    end()
    const start = now()
    // one row, redrawn in place: `\r\x1b[K` clears only the cursor's row, so a newline or a wrap would leave a copy
    // behind on every frame
    const plain = stripVTControlCharacters(text).replace(/\s+/g, ' ').trim()
    let frame = 0
    const draw = () => {
      const time = took(start)
      const after = still ? 'still, to leave the GPU to the page' : time
      // the terminal's width now, as it may have shrunk, less its last column, which some terminals wrap on
      const width = Math.min(stdout.columns || COLUMNS, 120) - 1
      const room = Math.max(width - 7 - after.length, 1)
      const line = plain.length > room ? `${plain.slice(0, room - 1)}…` : plain
      const glyph = still ? '⠿' : frames[frame++ % frames.length]
      stdout.write(`\r\x1b[K  ${chalk.cyan(glyph)} ${line} ${chalk.dim(after && `· ${after}`)}`)
    }
    draw()
    running = { text, start, timer: still ? null : setInterval(draw, interval).unref() }
  }
  return { task, note, end }
}
