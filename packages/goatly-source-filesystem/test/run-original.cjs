// Runs gatsby-source-filesystem 5.16's own code in a child process of the tests, and prints what it
// made as JSON:
//
//   node run-original.cjs sourceNodes <its directory> <directory to source> [fastHash]
//     the nodes that its sourceNodes creates (test/parity.test.ts; its chokidar 3 watcher never
//     closes)
//   node run-original.cjs helpers <its directory> <cache directory> <calls>
//     what its createRemoteFileNode and createFileNodeFromBuffer return (test/remote.test.ts; its
//     gatsby-core-utils keeps what it downloaded in an LMDB database under the working directory).
//     <calls>: JSON, an array of { kind: "remote" | "buffer", args }, a buffer as base64
//
// The tests run @goatly/source-filesystem with the same arguments: the exports below.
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

/** a plugin cache in memory (`directory`: where createRemoteFileNode writes) */
function memoryCache(directory) {
  const values = new Map()
  return {
    directory,
    get: async (key) => values.get(key),
    set: async (key, value) => values.set(key, value),
  }
}

const createNodeId = (input) => `id:${input}`

/** the arguments of sourceNodes: the nodes it creates go to `nodes` */
function sourceArgs(nodes) {
  return {
    actions: { createNode: (node) => nodes.push(node), deleteNode() {} },
    getNode: () => undefined,
    createNodeId,
    cache: memoryCache(),
    reporter: {
      info() {},
      error: (e) => {
        throw e
      },
      panic: (message) => {
        throw new Error(message)
      },
    },
    emitter: { on() {} },
  }
}

/** the options of sourceNodes */
const sourceOptions = (root, fastHash) => ({
  name: "test",
  path: root,
  fastHash,
  ignore: ignoreFor(root),
})

/** makes the calls with these createRemoteFileNode and createFileNodeFromBuffer, one at a time */
async function runCalls({ createRemoteFileNode, createFileNodeFromBuffer }, cache, calls) {
  const results = []
  for (const { kind, args } of calls) {
    const plugins = []
    const common = {
      cache,
      createNode: async (node, plugin) => void plugins.push(plugin),
      createNodeId,
    }
    try {
      const node =
        kind === "remote"
          ? await createRemoteFileNode({ ...args, ...common })
          : await createFileNodeFromBuffer({
              ...args,
              ...common,
              buffer: args.buffer === undefined ? undefined : Buffer.from(args.buffer, "base64"),
            })
      results.push({ node, plugins })
    } catch (error) {
      results.push({
        error: typeof error === "string" ? error : error.message,
        string: typeof error === "string",
      })
    }
  }
  return results
}

module.exports = { ignoreFor, memoryCache, sourceArgs, sourceOptions, runCalls }

if (require.main === module) {
  const [command, packageDir, ...rest] = process.argv.slice(2)
  const run = async () => {
    if (command === "sourceNodes") {
      const [root, fastHash] = rest
      const { sourceNodes } = require(path.join(packageDir, "gatsby-node.js"))
      const nodes = []
      await sourceNodes(sourceArgs(nodes), sourceOptions(root, fastHash === "fastHash"))
      return nodes
    }
    const [cacheDir, calls] = rest
    return runCalls(require(packageDir), memoryCache(path.resolve(cacheDir)), JSON.parse(calls))
  }
  run().then(
    (result) => {
      process.stdout.write(JSON.stringify(result))
      process.exit(0)
    },
    (error) => {
      console.error(error)
      process.exit(1)
    },
  )
}
