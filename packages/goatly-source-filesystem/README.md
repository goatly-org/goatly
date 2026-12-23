# @goatly/source-filesystem

[`gatsby-source-filesystem`](https://www.gatsbyjs.com/plugins/gatsby-source-filesystem/) for
[goatly](../goatly): the same `File` and `Directory` nodes, options and helpers, without chokidar 3,
xstate, fs-extra, got, gatsby-core-utils and their dependencies. Its dependencies are chokidar 6,
mime 4, picomatch and file-type 22: 14 packages (1.3 MB), against 107 (26 MB) for
gatsby-source-filesystem.

Sites keep their code and their queries: the nodes have the same ids, fields and values, so
transformer plugins such as gatsby-transformer-remark and gatsby-transformer-sharp work with them as
before. goatly registers the plugin under gatsby-source-filesystem's name (`"goatly": { "runsAs":
"gatsby-source-filesystem" }` in its `package.json`), which makes the nodes' ids and
`internal.owner` gatsby-source-filesystem's. File nodes that other plugins create with
gatsby-source-filesystem's own helpers, such as `createRemoteFileNode` in source plugins, are
created under that name too, so both kinds share the `File` type in one site. Its own
`createRemoteFileNode` and `createFileNodeFromBuffer` do the same.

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

```ts
// a source plugin's gatsby-node.ts
import { createRemoteFileNode } from "@goatly/source-filesystem" // or "gatsby-source-filesystem"

export const onCreateNode = async ({ node, actions, createNodeId, getCache }) => {
  if (node.internal.type === "Product" && node.imageUrl)
    await createRemoteFileNode({
      url: node.imageUrl,
      parentNodeId: node.id,
      createNode: actions.createNode,
      createNodeId,
      getCache,
    })
}
```

- [Installation](#installation)
- [Plugin options](#plugin-options)
- [Exports](#exports)
- [How it works](#how-it-works)
- [Performance](#performance)
- [Differences to gatsby-source-filesystem](#differences-to-gatsby-source-filesystem)

## Installation

Requirements: goatly, Node.js 22 (≥ 22.22.3), 24 (≥ 24.11.1) or newer, or Bun 1.4. Add it next to
goatly, instead of gatsby-source-filesystem:

```json
{
  "dependencies": {
    "gatsby": "npm:goatly@^0.5.0",
    "@goatly/source-filesystem": "^0.5.0"
  }
}
```

Or under the old name, so that `resolve: "gatsby-source-filesystem"` and imports from
`gatsby-source-filesystem` keep working unchanged:

```json
{
  "dependencies": {
    "gatsby": "npm:goatly@^0.5.0",
    "gatsby-source-filesystem": "npm:@goatly/source-filesystem@^0.5.0"
  }
}
```

While it is in your plugins, other plugins and their dependencies that require or import
`gatsby-source-filesystem` or `gatsby-source-filesystem/create-file-node` in Node get this package's
modules, also when they have their own copy of gatsby-source-filesystem, as gatsby-source-contentful
(`createRemoteFileNode`) and gatsby-plugin-image (`createFileNode`) do: `goatly.replaces` in its
`package.json`, see [Compatibility shims](../../docs/compatibility-shims.md#goatlyreplaces). Another module of gatsby-source-filesystem fails with an error
that names it. goatly warns when a module loads gatsby-source-filesystem's own code anyway (by its
path, say): its File nodes would get MD5 digests, not this package's.

List it in your plugins instead of gatsby-source-filesystem, not next to it: goatly stops a build
whose plugins (a theme's included) list both, as both would run under one name.

## Plugin options

The options of gatsby-source-filesystem, with the same defaults:

| Option     | Description                                                                                                                                                                     |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `path`     | The directory to source (required). A relative path is relative to the site.                                                                                                    |
| `name`     | The nodes' `sourceInstanceName` (default `__PROGRAMMATIC__`).                                                                                                                   |
| `ignore`   | More files and directories to skip: globs (`**/*.draft.md`), paths (which also skip what is in them), regular expressions or functions of the path, as chokidar 3 matches them. |
| `fastHash` | Accepted, and ignored (goatly says so when it starts): a file's digest is always that of its content, computed again only when the file changed.                                |

What gatsby-source-filesystem skips is skipped too: `node_modules`, `bower_components`,
`.DS_Store`, `.gitignore`, `.npmignore`, `.babelrc`, `yarn.lock` and `*.un~`, and what its chokidar 3
skips: editors' temporary files (`.x.md.swp`, `x.md~`) and files that their owner can't read.
`ignore` works as there: paths are normalized, and its functions get the path with forward slashes
and the entry's stats.

## Exports

- `@goatly/source-filesystem`:
  - `createRemoteFileNode({ url, createNode, createNodeId, getCache, parentNodeId?, auth?,
    httpHeaders?, ext?, name? })`: downloads a file into gatsby-source-filesystem's cache and
    creates its File node, with the `url` it came from.
  - `createFileNodeFromBuffer({ buffer, createNode, createNodeId, getCache, parentNodeId?, hash?,
    ext?, name? })`: writes a buffer into that cache and creates its File node, with its `hash`.
  - `createFilePath` (the path of a page for a file, or for a node that a transformer made from
    one) and `loadNodeContent`.
  - gatsby-source-filesystem's types (`FileSystemNode`, `FileSystemConfig`, `CreateFilePathArgs`,
    `CreateRemoteFileNodeArgs`, `CreateFileNodeFromBufferArgs`).
- `@goatly/source-filesystem/create-file-node`: `createFileNode(path, createNodeId, pluginOptions?,
  cache?)`, the node of a file or directory, as `gatsby-source-filesystem/create-file-node` exports it.
- `@goatly/source-filesystem/utils`: `createFilePath(directory, name, ext)`, `getRemoteFileName(url)`
  and `getRemoteFileExtension(url)`, the paths of downloaded files.

Each module has a default export with all of its functions, as an `import` of
gatsby-source-filesystem's CommonJS modules gives, and the subpaths can end in `.js`.

## How it works

- **Sourcing** walks the directory synchronously (following links, as chokidar does) and creates the
  nodes in chunks of 1,000 files, between which other plugins and goatly can run. Files up to 64 KB
  are hashed as they are read; larger ones are streamed, 16 at a time. gatsby-source-filesystem
  scans with chokidar 3, queues each file through an xstate machine until chokidar is ready, and
  then creates all the nodes at once, each with its own `stat`, read and cache entry.
- **Content digests** are the SHA-256 of the files (its first 32 hex characters), which Node and
  Bun compute about twice as fast as gatsby-source-filesystem's MD5 on CPUs with SHA instructions
  (AMD since Zen, Intel since Ice Lake, Apple silicon). Those of the last sourcing are
  kept in one cache entry per sourced directory, by path, with the file's modification time, inode
  and size: a warm build reads no unchanged file and one cache entry per directory, and writes none
  if nothing changed. gatsby-source-filesystem reads a cache entry per file.
- **In develop**, a chokidar 6 watcher keeps the nodes up to date: `add`, `change`, `unlink`,
  `addDir` and `unlinkDir` create, update and delete them as gatsby-source-filesystem does. It is
  ready before the directory is sourced, and what it sees meanwhile is handled after, in order, so
  that no change is missed. `goatly build` starts no watcher.
- **`publicURL`** copies the file to `public/static/<content digest>/<name>` and returns its URL,
  as gatsby-source-filesystem does.
- **Downloads** (`createRemoteFileNode`) use `fetch`, with what gatsby-core-utils'
  `fetchRemoteFile` does for gatsby-source-filesystem: the same paths
  (`<cache>/<MD5 of the URL>/<name><ext>`), the file's ETag kept, so that the next build asks
  the server whether the file changed (`If-None-Match`) instead of downloading it again, 50
  downloads at a time, and a failed request tried 3 times, 1 and 2 s apart (a 404 too, as got 11
  makes it there). A download that stops sending for 30 s is tried again. `GATSBY_CONCURRENT_DOWNLOAD`,
  `GATSBY_STALL_TIMEOUT`, `GATSBY_STALL_RETRY_LIMIT`, `GATSBY_CONNECTION_TIMEOUT` and
  `GATSBY_INCOMPLETE_RETRY_LIMIT` change these. A file whose URL has no extension gets the one
  that its content tells ([file-type](https://github.com/sindresorhus/file-type), as there), so
  that an image from `https://example.com/photo?id=1` is `photo.jpg`. A URL is downloaded once in
  a build, and a buffer written once.

## Performance

On the 20,000 Markdown posts of [`examples/benchmark`](../../examples/benchmark) (21,022 pages, with
gatsby-transformer-remark), on Node 22 on a 4-core Linux VM, medians of 3 builds in seconds:

|                                        | gatsby-source-filesystem | gatsby-source-filesystem with `fastHash` | @goatly/source-filesystem |
| -------------------------------------- | -----------------------: | ---------------------------------------: | ------------------------: |
| source and transform nodes, cold build |                     7.81 |                                     6.56 |                      6.46 |
| source and transform nodes, warm build |                     1.88 |                                     1.85 |                      0.54 |
| warm build                             |                     4.03 |                                     4.11 |                      2.60 |

A warm build, where nothing changed, is 1.5× faster: it reads no file and one cache entry. A cold
build hashes every file's content as fast as gatsby-source-filesystem with `fastHash` makes its
digests from modification times. Most of that step is gatsby-transformer-remark's, and the whole
cold build (45–56 s with either plugin) varies more than the difference. To reproduce:
`cd examples/benchmark && node generate.mjs 20000 && SOURCE_FILESYSTEM=goatly pnpm build`
(without `SOURCE_FILESYSTEM` for gatsby-source-filesystem, with `FAST_HASH=1` for its `fastHash`),
and `pnpm build` again for a warm build.

## Differences to gatsby-source-filesystem

- **The plugin's name** in goatly's output (timings, errors) is gatsby-source-filesystem, and it
  uses gatsby-source-filesystem's plugin cache.
- **Content digests** of files are SHA-256, not MD5, and `fastHash` is ignored: a site that
  switches plugins gets new digests once (new `publicURL`s, and transformers that cache by digest
  work once more). Downloaded and written files keep their paths.
- **Media types**: `internal.mediaType` comes from mime 4, with mime 3's type where the two differ (13
  extensions, such as `js`, `mjs` and `sql`): the same type for every extension that
  gatsby-source-filesystem knows. The 69 extensions that only mime 4 knows (such as `avci`, `jxl` and
  `ipynb`) get theirs instead of `application/octet-stream`.
- **Links** that lead to a directory that contains them are not followed again
  (gatsby-source-filesystem follows them until the system refuses the path, and the build fails).
- **`publicURL`** copies through a temporary file renamed into place, so that goatly's query
  workers can copy the same file at the same time.
- **Sourcing** skips FIFOs, sockets and devices (gatsby-source-filesystem waits for a FIFO's end
  forever) and files deleted while it runs, skips editors' temporary files on macOS too (chokidar
  3 doesn't with fsevents), sources a directory whose path has glob characters (`[draft]`), and
  creates the nodes in the same order every time.
- **Modules** are ES modules: their exports can't be replaced (as tests do with `jest.spyOn`).
- **Types**: the dates of `FileSystemNode` are strings, as they are (gatsby-source-filesystem
  declares `Date`s), and there is no `gid`, as nodes have none.
- **Warm builds** read a file again when its size changed, also with the same modification time
  and inode.
- **Downloads**:
  - `GATSBY_CONNECTION_TIMEOUT` (30 s, `0`: no limit) is how long the server may take to answer;
    in got it only covers sending the request, so a server that never answered was waited for
    forever. An invalid value of a `GATSBY_*` limit means its default.
  - URLs longer than 1,978 bytes work (gatsby-core-utils' database refuses them as keys).
  - Credentials in a URL are decoded (`p%40ss` is `p@ss`) and left out of error messages.
  - `fetch` decides some headers: on Node it sends its own `Host`, and neither runtime sends
    `Keep-Alive`, `Expect`, `Upgrade` or `Transfer-Encoding`. Node's refuses the ports that
    browsers block (such as 6000), and Bun's uses `HTTP_PROXY` and `HTTPS_PROXY`.
  - The extension of a file without one comes from file-type 22, which knows more types than
    gatsby-core-utils' file-type 16 (such as `.vtt`); goatly patches gatsby-core-utils to use 22 too.
  - The ETags are kept in gatsby-source-filesystem's plugin cache (gatsby-core-utils keeps them in a
    database of its own): a site that switches plugins downloads its files once more.
  - A download that fails after its attempts rejects with an `Error` (gatsby-core-utils rejects
    with a string after stalled or incomplete downloads).
  - Requests carry the runtime's `User-Agent` (`node`, `Bun/1.x`) instead of got's.
