// A module of the site that needs `window` when it is imported (see gatsby-node.js).
const width = window.innerWidth

export const localMessage = `local module ran (width ${width > 0 ? "known" : "unknown"})`
export default function local() {
  return "local default export"
}
