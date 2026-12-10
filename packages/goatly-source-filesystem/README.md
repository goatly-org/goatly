# @goatly/source-filesystem

[`gatsby-source-filesystem`](https://www.gatsbyjs.com/plugins/gatsby-source-filesystem/) for
[goatly](../goatly): the same `File` and `Directory` nodes, options and helpers, without chokidar 3,
xstate, fs-extra, gatsby-core-utils and their dependencies. Its dependencies are chokidar 5, mime 4
and picomatch: 4 packages, against 107 for gatsby-source-filesystem.

Sites keep their code and their queries: the nodes have the same fields and values (except their
ids, see [Differences](#differences-to-gatsby-source-filesystem)), so transformer plugins such as
gatsby-transformer-remark and gatsby-transformer-sharp work with them as before.

```ts
// gatsby-config.ts
export default {
  plugins: [
    { resolve: "@goatly/source-filesystem", options: { name: "posts", path: "./content/posts" } },
    "gatsby-transformer-remark",
  ],
}
```

```ts
// gatsby-node.ts
import { createFilePath } from "@goatly/source-filesystem" // or "gatsby-source-filesystem"

export const onCreateNode = ({ node, getNode, actions }) => {
  if (node.internal.type === "MarkdownRemark")
    actions.createNodeField({ node, name: "slug", value: createFilePath({ node, getNode }) })
}
```

It is not published to npm yet, and it sources local files only: `createRemoteFileNode` and
`createFileNodeFromBuffer` are not there yet. Sites and plugins that use them keep
gatsby-source-filesystem for now; both can be installed side by side.

- [Installation](#installation)
- [Plugin options](#plugin-options)
- [Exports](#exports)
- [How it works](#how-it-works)
- [Performance](#performance)
- [Differences to gatsby-source-filesystem](#differences-to-gatsby-source-filesystem)

## Installation

Requirements: goatly, Node.js 22 (≥ 22.22.3), 24 (≥ 24.11.1) or newer, or Bun 1.4.

In this repository's workspace:

```json
{ "dependencies": { "@goatly/source-filesystem": "workspace:*" } }
```

Or under the old name, so that `resolve: "gatsby-source-filesystem"` and imports from
`gatsby-source-filesystem` use it:

```json
{ "dependencies": { "gatsby-source-filesystem": "workspace:@goatly/source-filesystem@*" } }
```

Installed under the old name, it replaces gatsby-source-filesystem for every plugin of the site:
plugins that import `createRemoteFileNode` or `createFileNodeFromBuffer` from it fail.

## Plugin options

The options of gatsby-source-filesystem, with the same defaults:

| Option     | Description                                                                                                                                                                     |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `path`     | The directory to source (required). A relative path is relative to the site.                                                                                                    |
| `name`     | The nodes' `sourceInstanceName` (default `__PROGRAMMATIC__`).                                                                                                                   |
| `ignore`   | More files and directories to skip: globs (`**/*.draft.md`), paths (which also skip what is in them), regular expressions or functions of the path, as chokidar 3 matches them. |
| `fastHash` | `true`: the content digest of a file is made of its modification time and inode instead of the MD5 of its content (default `false`).                                            |

What gatsby-source-filesystem skips is skipped too: `node_modules`, `bower_components`,
`.DS_Store`, `.gitignore`, `.npmignore`, `.babelrc`, `yarn.lock` and `*.un~`.

## Exports

- `@goatly/source-filesystem`: `createFilePath` (the path of a page for a file, or for a node that
  a transformer made from one) and `loadNodeContent`, with gatsby-source-filesystem's types
  (`FileSystemNode`, `FileSystemConfig`, `CreateFilePathArgs`).
- `@goatly/source-filesystem/create-file-node`: `createFileNode(path, createNodeId, pluginOptions?,
cache?)`, the node of a file or directory, as `gatsby-source-filesystem/create-file-node` exports it.

## How it works

- **Sourcing** walks the directory synchronously (following links, as chokidar does) and creates the
  nodes in chunks of 1,000 files, between which other plugins and goatly can run. Files up to 64 KB
  are hashed as they are read; larger ones are streamed, 16 at a time. gatsby-source-filesystem
  scans with chokidar 3, queues each file through an xstate machine until chokidar is ready, and
  then creates all the nodes at once, each with its own `stat`, read and cache entry.
- **The MD5 digests** of the last sourcing are kept in one cache entry, by path, with the file's
  modification time, inode and size: a warm build reads no unchanged file and one cache entry.
  gatsby-source-filesystem reads a cache entry per file.
- **In develop**, a chokidar 5 watcher keeps the nodes up to date: `add`, `change`, `unlink`,
  `addDir` and `unlinkDir` create, update and delete them as gatsby-source-filesystem does. It
  starts before the directory is sourced, so a change made while it is sourced is not missed.
  `goatly build` starts no watcher.
- **`publicURL`** copies the file to `public/static/<content digest>/<name>` and returns its URL,
  as gatsby-source-filesystem does.

## Performance

## Differences to gatsby-source-filesystem

- **Node ids** differ: `createNodeId` makes them from the plugin's name, `@goatly/source-filesystem`
  (also with the old name: it is the one in `package.json`), which is also the nodes'
  `internal.owner`. Queries that select nodes by path or name, and parent and child links, are not
  affected. Switching a site from one plugin to the other recreates its nodes.
- **Media types**: `internal.mediaType` comes from mime 4, with mime 3's type where the two differ (13
  extensions, such as `js`, `mjs` and `sql`): the same type for every extension that
  gatsby-source-filesystem knows. The 69 extensions that only mime 4 knows (such as `avci`, `jxl` and
  `ipynb`) get theirs instead of `application/octet-stream`.
- **Links** that lead to a directory that contains them are not followed again.
- **`publicURL`** copies through a temporary file renamed into place, so that goatly's query
  workers can copy the same file at the same time. A copy that fails stops the build with
  gatsby-source-filesystem's error `gatsby-source-filesystem_10001` (there, the error of the copy
  fails the query: its callback with that error is never called).
- **Warm builds** read a file again when its size changed, also with the same modification time
  and inode.
