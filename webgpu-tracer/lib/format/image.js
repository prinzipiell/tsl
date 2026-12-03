/**
 * Images in the terminal, drawn by terminal-image in half blocks, which any terminal with colors shows: a pixel a column
 * and two a row.
 *
 *   const lines = await previewImage('frame.png', narrowed({ width: 116, height: 40 }, 0.75))
 */
import { stdout } from 'node:process'
import sharp from 'sharp'
import terminalImage from 'terminal-image'

// a terminal this many columns wide or fewer, about 1000 px at 8 px a column, gives every image its full width
const NARROW = 125

/** `fit`, the room an image takes, cut to `share` of its width in a terminal wider than NARROW columns. */
export function narrowed(fit, share) {
  return (stdout.columns ?? 0) > NARROW ? { ...fit, width: Math.max(1, Math.floor(fit.width * share)) } : fit
}

/**
 * The columns and rows an image `width` by `height` pixels takes, as large as fits in `fit`'s and no larger than the
 * image, so each cell covers a pixel or more.
 */
export function cellsOf(width, height, fit) {
  const columns = Math.max(1, Math.min(fit.width, width, Math.floor((fit.height * 2 * width) / height)))
  const rows = Math.max(1, Math.min(fit.height, Math.floor(height / 2), Math.round((columns * height) / width / 2)))
  return { columns, rows }
}

/** Raw RGB `pixels`, `columns` wide and twice `rows` high, as terminal-image's lines. */
export async function linesOf(pixels, columns, rows) {
  const png = await sharp(pixels, { raw: { width: columns, height: rows * 2, channels: 3 } })
    .png()
    .toBuffer()
  const image = await terminalImage.buffer(png, { width: columns, height: rows, preferNativeRender: false })
  return image.split('\n')
}

/** The image in `file` as terminal-image's lines, as large as fits in `fit`'s columns and rows. */
export async function previewImage(file, fit) {
  const { width, height } = await sharp(file).metadata()
  const { columns, rows } = cellsOf(width, height, fit)
  const pixels = await sharp(file)
    .flatten({ background: '#000000' })
    .resize(columns, rows * 2, { fit: 'fill' })
    .raw()
    .toBuffer()
  return linesOf(pixels, columns, rows)
}
