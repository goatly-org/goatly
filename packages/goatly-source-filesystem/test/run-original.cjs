// Runs gatsby-source-filesystem's own sourceNodes (its chokidar 3 watcher never closes, so in a
// child process of test/parity.test.ts) and prints the nodes it creates as JSON:
//
//   node run-original.cjs <gatsby-source-filesystem's directory> <directory to source> [fastHash]
const path = require("node:path")

/** the `ignore` option of the parity test: a glob, a plain path, a regular expression, a function */
function ignoreFor(root) {
  return [
    "**/skip.txt",
    path.join(root, "ignored-dir"),
    /regex-skip\.log$/,
    (p) => p.endsWith(".tmp"),
    "**/*.draft.md",
  ]
}

module.exports = { ignoreFor }

if (require.main === module) {
  const [packageDir, root, fastHash] = process.argv.slice(2)
  const { sourceNodes } = require(path.join(packageDir, "gatsby-node.js"))
  const nodes = []
  const values = new Map()
  const api = {
    actions: { createNode: (node) => nodes.push(node), deleteNode() {} },
    getNode: () => undefined,
    createNodeId: (input) => `id:${input}`,
    cache: {
      get: async (key) => values.get(key),
      set: async (key, value) => values.set(key, value),
    },
    reporter: {
      info() {},
      error: (e) => console.error(e),
      panic: (message) => {
        throw new Error(message)
      },
    },
    emitter: { on() {} },
  }
  const options = {
    name: "test",
    path: root,
    fastHash: fastHash === "fastHash",
    ignore: ignoreFor(root),
  }
  sourceNodes(api, options).then(
    () => {
      process.stdout.write(JSON.stringify(nodes))
      process.exit(0)
    },
    (error) => {
      console.error(error)
      process.exit(1)
    },
  )
}
