const UNITS = ["B", "kB", "MB", "GB", "TB", "PB", "EB", "ZB", "YB"]

/** a File node's `prettySize`: what pretty-bytes 5 (gatsby-source-filesystem's) gives for a size */
export function prettyBytes(size: number): string {
  if (size < 1) return `${size} ${UNITS[0]}`
  const exponent = Math.min(Math.floor(Math.log10(size) / 3), UNITS.length - 1)
  return `${Number((size / Math.pow(1000, exponent)).toPrecision(3))} ${UNITS[exponent]}`
}
