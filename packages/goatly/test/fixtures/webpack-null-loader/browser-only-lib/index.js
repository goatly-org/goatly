// A stand-in for libraries like scrollreveal or animejs: they touch `window` as soon as they are
// imported, so Gatsby sites keep them out of SSR with a null-loader rule (see the fixture's
// gatsby-node.js). CommonJS, like most of them (UMD bundles).
if (typeof window === "undefined") throw new Error("browser-only-lib: window is not defined")

exports.reveal = (el) => {
  el.textContent = "revealed by browser-only-lib"
}
exports.version = "browser-only-lib:real"
