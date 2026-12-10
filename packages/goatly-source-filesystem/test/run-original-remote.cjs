// Runs gatsby-source-filesystem's own createRemoteFileNode and createFileNodeFromBuffer (whose
// gatsby-core-utils keeps what it downloaded in an LMDB database under the working directory, so
// in a child process of test/remote.test.ts) and prints their results as JSON:
//
//   node run-original-remote.cjs <gatsby-source-filesystem's directory> <cache directory> <calls>
//
// <calls>: JSON, an array of { kind: "remote" | "buffer", args }, args as test/remote.test.ts
// passes them to the package's functions (a buffer as base64)
const path = require("node:path")

const [packageDir, cacheDir, calls] = process.argv.slice(2)
const { createRemoteFileNode, createFileNodeFromBuffer } = require(packageDir)
const values = new Map()
const cache = {
  directory: path.resolve(cacheDir),
  get: async (key) => values.get(key),
  set: async (key, value) => values.set(key, value),
}

async function main() {
  const results = []
  for (const { kind, args } of JSON.parse(calls)) {
    const created = []
    const common = {
      cache,
      createNode: async (node, plugin) => created.push(plugin),
      createNodeId: (input) => `id:${input}`,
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
      results.push({ node, plugins: created })
    } catch (error) {
      results.push({
        error: typeof error === "string" ? error : error.message,
        string: typeof error === "string",
      })
    }
  }
  return results
}

main().then(
  (results) => {
    process.stdout.write(JSON.stringify(results))
    process.exit(0)
  },
  (error) => {
    console.error(error)
    process.exit(1)
  },
)
