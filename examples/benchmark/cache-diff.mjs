#!/usr/bin/env node
// What incremental builds change on disk: the bytes a new image layer (or a file-level sync)
// carries per build.
//
//   node cache-diff.mjs [--posts 3000] [--edits 10] [--edit post,title,tag,date] [--dir path]
//                       [--keep] [--json out.json] [--overlay] [--gzip] [--gatsby path]
//
// In a copy of this site (--dir, default a temporary directory; deleted unless --keep):
// a cold build, a build with nothing changed, then --edits builds that each edit one post. --edit
// picks what an edit changes, cycling through a comma-separated list:
//   - post:  appends a paragraph to the body (re-runs the post's page query)
//   - title: changes the title (also the list page and tag pages that show the post)
//   - tag:   replaces one of its tags (the two tag pages)
//   - date:  makes it the newest post (shifts every list page above it)
//
// Before and after every build, .cache and public are snapshotted by stat (path -> ino, size,
// mtime in ns): a path that appears is created, one whose ino, size or mtime changed is modified,
// one that disappears is deleted. That is what a file-level sync (rsync, rclone, aws s3 sync)
// transfers. An image layer can hold more: overlayfs copies a file up when it is opened for
// writing, also when nothing is written (e.g. a SQLite database that is opened for writing).
// --overlay (Linux, root) measures the layers themselves: every build runs in an
// overlay mount of the site stacked on the earlier builds' upper directories, and a build's
// changes are the files in its upper directory (whiteouts: deleted, no bytes). --gzip (with --overlay) also
// packs the .cache of every layer as a .tar.gz, like a registry stores and transfers it. "Changed" is created + modified bytes, per
// directory, per store of .cache and per top-level directory of public (in --json); "stack" is the sum of every build's changed bytes, cold build
// included (what a pile of layers holds); "live" is what is on disk after the last build.
//
// --gatsby builds the same site with Gatsby instead of goatly: a directory with a package.json
// (without "type": "module", which Gatsby's SSR bundle in .cache can't have) and node_modules of
// gatsby, gatsby-source-filesystem, gatsby-transformer-remark, react and react-dom (18). Use it with
// FAST_HASH=1 (see gatsby-config.mjs).
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { generatePosts } from "./posts.mjs"

const here = import.meta.dirname
const EDIT_KINDS = ["post", "title", "tag", "date"]

function parseArgs(argv) {
  const opts = {
    posts: 3000,
    edits: 10,
    kinds: ["post"],
    dir: undefined,
    keep: false,
    json: undefined,
    overlay: false,
    gzip: false,
    gatsby: undefined,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const value = () => {
      const v = argv[++i]
      if (v === undefined) usage(`${arg} needs a value`)
      return v
    }
    if (arg === "--posts") opts.posts = Number(value())
    else if (arg === "--edits") opts.edits = Number(value())
    else if (arg === "--edit") opts.kinds = value().split(",")
    else if (arg === "--dir") opts.dir = path.resolve(value())
    else if (arg === "--keep") opts.keep = true
    else if (arg === "--json") opts.json = path.resolve(value())
    else if (arg === "--overlay") opts.overlay = true
    else if (arg === "--gzip") opts.gzip = true
    else if (arg === "--gatsby") opts.gatsby = path.resolve(value())
    else usage(`unknown argument ${arg}`)
  }
  for (const k of opts.kinds) if (!EDIT_KINDS.includes(k)) usage(`unknown edit ${k}`)
  if (!(opts.posts >= 1) || !Number.isInteger(opts.posts))
    usage("--posts must be a positive integer")
  if (!(opts.edits >= 0) || !Number.isInteger(opts.edits)) usage("--edits must be an integer >= 0")
  if (opts.gzip && !opts.overlay) usage("--gzip needs --overlay")
  return opts
}

function usage(problem) {
  console.error(
    `${problem}\nusage: node cache-diff.mjs [--posts n] [--edits n] [--edit ${EDIT_KINDS.join(",")}] [--dir path] [--keep] [--json out.json] [--overlay] [--gzip] [--gatsby path]`,
  )
  process.exit(2)
}

// --- the site ---------------------------------------------------------------------------------

const SITE_FILES = ["gatsby-config.mjs", "gatsby-node.mjs", "gatsby-browser.js", "package.json"]

/** gatsby-config.mjs without what only goatly has (the datastore and renderer options) */
const GATSBY_CONFIG = `export default {
  siteMetadata: {
    title: "Benchmark",
    description: "Markdown benchmark site",
    siteUrl: "https://example.com",
  },
  plugins: [
    {
      resolve: "gatsby-source-filesystem",
      options: {
        name: "posts",
        path: import.meta.dirname + "/content",
        ...(process.env.FAST_HASH === "1" && { fastHash: true }),
      },
    },
    "gatsby-transformer-remark",
  ],
}
`

/** a copy of the site in `dir` (node_modules linked: the copy resolves the same packages) */
function prepareSite(dir, posts, gatsby) {
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(path.join(dir, "content"), { recursive: true })
  for (const f of SITE_FILES) fs.copyFileSync(path.join(here, f), path.join(dir, f))
  fs.cpSync(path.join(here, "src"), path.join(dir, "src"), { recursive: true })
  if (gatsby) {
    fs.writeFileSync(path.join(dir, "gatsby-config.mjs"), GATSBY_CONFIG)
    fs.copyFileSync(path.join(gatsby, "package.json"), path.join(dir, "package.json"))
  }
  fs.symlinkSync(path.join(gatsby ?? here, "node_modules"), path.join(dir, "node_modules"), "dir")
  // (the same Markdown as generate.mjs)
  for (const post of generatePosts(posts)) {
    const md = `---\ntitle: "${post.title}"\ndate: "${post.date}"\ndescription: "${post.description}"\ntags: [${post.tags.map((t) => `"${t}"`).join(", ")}]\n---\n\n${post.markdown}\n`
    fs.writeFileSync(path.join(dir, "content", `${post.name}.md`), md)
  }
}

/** the post edit `n` changes (spread over the site, never the same one twice for n < posts) */
const editedPost = (n, posts) => (n * 7919 + 13) % posts

/** applies edit `n` of `kind` to a post, returns what it did */
function editPost(dir, n, kind, posts) {
  const index = editedPost(n, posts)
  const file = path.join(dir, "content", `post-${index}.md`)
  let md = fs.readFileSync(file, "utf8")
  const field = (name, replace) => {
    const re = new RegExp(`^${name}: (.*)$`, "m")
    if (!re.test(md)) throw new Error(`${file}: no ${name} in the frontmatter`)
    md = md.replace(re, (_, old) => `${name}: ${replace(old)}`)
  }
  switch (kind) {
    case "post":
      md = `${md.trimEnd()}\n\nEdited (${n}): one more paragraph at the end of the post.\n`
      break
    case "title":
      field("title", (old) => `${old.slice(0, -1)} (edit ${n})"`)
      break
    case "tag":
      // (posts.mjs uses tag-0 … tag-19: the new tag is one of them, the other tag is kept)
      field("tags", (old) => {
        const tags = JSON.parse(old)
        const next = (Number(tags[0].slice(4)) + 1 + (n % 18)) % 20
        tags[0] = `tag-${next === Number(tags[1].slice(4)) ? (next + 1) % 20 : next}`
        return JSON.stringify(tags).replaceAll(",", ", ")
      })
      break
    case "date":
      // later than every generated date (posts.mjs: 2015-01-01 + 7 h per post)
      field("date", () => `"${new Date(Date.UTC(2030, 0, 1) + n * 3600_000).toISOString()}"`)
      break
  }
  fs.writeFileSync(file, md)
  return `${kind} post-${index}`
}

const binOf = (gatsby) =>
  gatsby
    ? path.join(gatsby, "node_modules", "gatsby", "cli.js")
    : path.join(here, "node_modules", "gatsby", "bin", "goatly.js")

function build(dir, bin) {
  const start = performance.now()
  const result = spawnSync(process.execPath, [bin, "build"], {
    cwd: dir,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  })
  const seconds = (performance.now() - start) / 1000
  if (result.status !== 0) {
    process.stderr.write(result.stdout + result.stderr)
    throw new Error(`gatsby build failed with ${result.status ?? result.signal}`)
  }
  return seconds
}

// --- snapshots --------------------------------------------------------------------------------

/** every file under `root` (relative path -> stat); symlinks are recorded, not followed */
function snapshot(root) {
  const files = new Map()
  const walk = (dir, rel) => {
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch (e) {
      if (e.code === "ENOENT") return
      throw e
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name)
      const relPath = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) walk(abs, relPath)
      else {
        // (a file deleted between readdir and lstat, e.g. by a straggling worker: skip it)
        const s = fs.lstatSync(abs, { bigint: true, throwIfNoEntry: false })
        if (s) files.set(relPath, { ino: s.ino, size: Number(s.size), mtimeNs: s.mtimeNs })
      }
    }
  }
  walk(root, "")
  return files
}

/** the store of a path in .cache */
function storeOf(rel) {
  if (rel.startsWith("caches-lsm/")) return "plugin-cache"
  if (rel.startsWith("data/logfile")) return "logfile"
  if (rel.startsWith("data/query-state")) return "query-state"
  if (rel.startsWith("html-state")) return "html-state"
  if (rel.startsWith("page-ssr/")) return "page-ssr"
  // (Gatsby's)
  if (rel.startsWith("caches-lmdb/")) return "plugin-cache"
  if (rel.startsWith("data/datastore/")) return "lmdb"
  if (rel.startsWith("webpack/")) return "webpack"
  return "other"
}
/** public by its top-level directory (assets, page-data, posts, …) */
const publicGroupOf = (rel) =>
  rel.includes("/") ? rel.slice(0, rel.indexOf("/")) : "(top-level files)"

const storesOf = (gatsby) =>
  gatsby
    ? ["plugin-cache", "lmdb", "webpack", "other"]
    : ["plugin-cache", "logfile", "query-state", "html-state", "page-ssr", "other"]

/** the bytes of `sub` in a layer as a .tar.gz (gzip's default level, like Docker's) */
function gzippedLayer(upper, sub) {
  if (!fs.existsSync(path.join(upper, sub))) return 0
  const result = spawnSync("sh", ["-c", 'tar -C "$0" -cf - "$1" | gzip | wc -c', upper, sub], {
    encoding: "utf8",
  })
  if (result.status !== 0) throw new Error(`tar | gzip failed: ${result.stderr || result.error}`)
  return Number(result.stdout)
}

const emptyDiff = () => ({ created: 0, modified: 0, deleted: 0, files: 0 })

/** what changed from `before` to `after`, per group (`groupOf(path)`) and in total */
function diff(before, after, groupOf) {
  const total = emptyDiff()
  const groups = {}
  const changed = []
  const add = (rel, kind, size) => {
    const group = (groups[groupOf(rel)] ??= emptyDiff())
    for (const d of [total, group]) {
      d[kind] += size
      if (kind !== "deleted") d.files++
    }
    if (kind !== "deleted") changed.push({ path: rel, kind, bytes: size })
  }
  for (const [rel, s] of after) {
    const old = before.get(rel)
    if (!old) add(rel, "created", s.size)
    else if (old.ino !== s.ino || old.size !== s.size || old.mtimeNs !== s.mtimeNs)
      add(rel, "modified", s.size)
  }
  for (const [rel, s] of before) if (!after.has(rel)) add(rel, "deleted", s.size)
  changed.sort((a, b) => b.bytes - a.bytes)
  return { ...total, groups, largest: changed.slice(0, 8) }
}

const totals = (snap) => {
  let bytes = 0
  for (const s of snap.values()) bytes += s.size
  return { bytes, files: snap.size }
}

// --- overlay layers (--overlay) ---------------------------------------------------------------

function run(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8" })
  if (result.status !== 0)
    throw new Error(`${command} ${args.join(" ")} failed: ${result.stderr || result.error}`)
}

/**
 * Image layers of a site: the site's files are moved into a base directory, and `push()` mounts a
 * new layer at the site's path (on top of the base and the earlier layers, like a RUN step on the
 * previous image). The site keeps its path, so absolute paths in the cache stay the same.
 */
function overlayLayers(dir) {
  const base = `${dir}.layers/base`
  fs.mkdirSync(path.dirname(base), { recursive: true })
  fs.renameSync(dir, base)
  fs.mkdirSync(dir)
  const uppers = []
  let mounted = false
  const unmount = () => {
    if (mounted) run("umount", [dir])
    mounted = false
  }
  return {
    push() {
      unmount()
      const n = uppers.length
      const upper = `${dir}.layers/upper-${n}`
      const work = `${dir}.layers/work-${n}`
      fs.mkdirSync(upper)
      fs.mkdirSync(work)
      const lower = [...uppers].reverse().concat(base).join(":")
      run("mount", [
        "-t",
        "overlay",
        "overlay",
        "-o",
        `lowerdir=${lower},upperdir=${upper},workdir=${work}`,
        dir,
      ])
      mounted = true
      uppers.push(upper)
      return upper
    },
    close() {
      unmount()
    },
    remove() {
      unmount()
      fs.rmSync(`${dir}.layers`, { recursive: true, force: true })
      fs.rmSync(dir, { recursive: true, force: true })
    },
  }
}

/**
 * What a layer's upper directory holds of `sub` (.cache or public), as a diff against `before` (the
 * merged view before the build): its files were created or copied up (modified), its whiteouts
 * (character devices 0/0) deleted files
 */
function layerDiff(upper, sub, before, groupOf) {
  const total = emptyDiff()
  const groups = {}
  const changed = []
  const add = (rel, kind, size) => {
    const group = (groups[groupOf(rel)] ??= emptyDiff())
    for (const d of [total, group]) {
      d[kind] += size
      if (kind !== "deleted") d.files++
    }
    if (kind !== "deleted") changed.push({ path: rel, kind, bytes: size })
  }
  const walk = (dir, rel) => {
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch (e) {
      if (e.code === "ENOENT") return
      throw e
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name)
      const relPath = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) walk(abs, relPath)
      else if (entry.isCharacterDevice()) {
        // (a whiteout of a directory: everything below it is gone)
        for (const [p, s] of before)
          if (p === relPath || p.startsWith(`${relPath}/`)) add(p, "deleted", s.size)
      } else add(relPath, before.has(relPath) ? "modified" : "created", fs.lstatSync(abs).size)
    }
  }
  walk(path.join(upper, sub), "")
  changed.sort((a, b) => b.bytes - a.bytes)
  return { ...total, groups, largest: changed.slice(0, 8) }
}

// --- the run ----------------------------------------------------------------------------------

function runBuilds(opts) {
  const dir = opts.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), "cache-diff-"))
  prepareSite(dir, opts.posts, opts.gatsby)
  const layers = opts.overlay ? overlayLayers(dir) : undefined
  const cacheDir = path.join(dir, ".cache")
  const publicDir = path.join(dir, "public")
  let snaps = { cache: snapshot(cacheDir), public: snapshot(publicDir) }
  const builds = []
  const steps = [
    { label: "cold", kind: "cold" },
    { label: "no change", kind: "none" },
    ...Array.from({ length: opts.edits }, (_, n) => ({
      n,
      kind: opts.kinds[n % opts.kinds.length],
    })),
  ]
  try {
    for (const step of steps) {
      // (the edit is part of the build's layer, like a COPY of the sources before the RUN)
      const upper = layers?.push()
      const label = step.n === undefined ? step.label : editPost(dir, step.n, step.kind, opts.posts)
      const seconds = build(dir, gatsbyBin)
      const next = { cache: snapshot(cacheDir), public: snapshot(publicDir) }
      const result = {
        label,
        kind: step.kind,
        seconds: Number(seconds.toFixed(2)),
        cache: upper
          ? layerDiff(upper, ".cache", snaps.cache, storeOf)
          : diff(snaps.cache, next.cache, storeOf),
        public: upper
          ? layerDiff(upper, "public", snaps.public, publicGroupOf)
          : diff(snaps.public, next.public, publicGroupOf),
        live: totals(next.cache).bytes,
        ...(opts.gzip && { gzip: gzippedLayer(upper, ".cache") }),
      }
      builds.push(result)
      snaps = next
      console.error(
        `${label}: ${result.seconds}s, .cache ${fmt(changedBytes(result.cache))} changed in ${result.cache.files} files, public ${fmt(changedBytes(result.public))}`,
      )
    }
  } finally {
    if (opts.keep || opts.dir) layers?.close()
    else if (layers) layers.remove()
    else fs.rmSync(dir, { recursive: true, force: true })
  }
  const sum = (key) => builds.reduce((s, b) => s + changedBytes(b[key]), 0)
  return {
    dir: opts.keep || opts.dir ? dir : undefined,
    builds,
    stack: { cache: sum("cache"), public: sum("public") },
    live: { cache: totals(snaps.cache), public: totals(snaps.public) },
  }
}

const changedBytes = (d) => d.created + d.modified

// --- output -----------------------------------------------------------------------------------

const fmt = (bytes) =>
  bytes >= 1048576
    ? `${(bytes / 1048576).toFixed(2)} MB`
    : bytes >= 1024
      ? `${(bytes / 1024).toFixed(1)} KB`
      : `${bytes} B`

function table(rows) {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => String(r[i]).length)))
  return rows
    .map((r) =>
      r
        .map((c, i) => (i === 0 ? String(c).padEnd(widths[i]) : String(c).padStart(widths[i])))
        .join("  "),
    )
    .map((line, ri) => (ri === 0 ? `${line}\n${"-".repeat(line.length)}` : line))
    .join("\n")
}

function report(opts, results) {
  const out = []
  const stores = storesOf(opts.gatsby)
  for (const r of results) {
    out.push(
      `\n${opts.posts} posts (${opts.overlay ? "image layers, overlayfs" : "changed files by stat: what a file sync transfers"})`,
    )
    out.push(
      table([
        [
          "build",
          "s",
          ".cache changed",
          "files",
          "deleted",
          ...stores,
          ".cache",
          ...(opts.gzip ? ["layer .tar.gz"] : []),
          "public changed",
        ],
        ...r.builds.map((b) => [
          b.label,
          b.seconds,
          fmt(changedBytes(b.cache)),
          b.cache.files,
          fmt(b.cache.deleted),
          ...stores.map((s) => (b.cache.groups[s] ? fmt(changedBytes(b.cache.groups[s])) : "-")),
          fmt(b.live),
          ...(opts.gzip ? [fmt(b.gzip)] : []),
          fmt(changedBytes(b.public)),
        ]),
      ]),
    )
    out.push(
      `stack: .cache ${fmt(r.stack.cache)}, public ${fmt(r.stack.public)}; live: .cache ${fmt(r.live.cache.bytes)} in ${r.live.cache.files} files, public ${fmt(r.live.public.bytes)} in ${r.live.public.files} files`,
    )
  }
  // per edit kind: the mean and the largest .cache diff of its builds
  const kinds = ["cold", "none", ...new Set(opts.kinds)]
  out.push(`\nsummary, ${opts.posts} posts (.cache changed: mean / max)`)
  out.push(
    table([
      ["", ".cache"],
      ...kinds.flatMap((kind) => {
        const of = results.map((r) => r.builds.filter((b) => b.kind === kind))
        if (of.every((bs) => bs.length === 0)) return []
        const cell = (bs) => {
          const bytes = bs.map((b) => changedBytes(b.cache))
          const mean = bytes.reduce((s, x) => s + x, 0) / bytes.length
          return bs.length === 1 ? fmt(bytes[0]) : `${fmt(mean)} / ${fmt(Math.max(...bytes))}`
        }
        const label =
          kind === "cold" ? "cold build" : kind === "none" ? "no change" : `edit: ${kind}`
        return [[label, ...of.map(cell)]]
      }),
      [
        "build time, cold / mean warm",
        ...results.map((r) => {
          const warm = r.builds.slice(1).map((b) => b.seconds)
          return `${r.builds[0].seconds}s / ${(warm.reduce((s, x) => s + x, 0) / warm.length).toFixed(2)}s`
        }),
      ],
      ["stack .cache", ...results.map((r) => fmt(r.stack.cache))],
      ["live .cache", ...results.map((r) => fmt(r.live.cache.bytes))],
      ["files in .cache", ...results.map((r) => r.live.cache.files)],
    ]),
  )
  return out.join("\n")
}

const opts = parseArgs(process.argv.slice(2))
const gatsbyBin = binOf(opts.gatsby)
if (!fs.existsSync(gatsbyBin)) {
  console.error(
    `${gatsbyBin} is missing: ${opts.gatsby ? "install Gatsby there" : "run pnpm install and pnpm build in the repository"} first`,
  )
  process.exit(1)
}
const results = [runBuilds(opts)]
console.log(report(opts, results))
if (opts.json) {
  const { dir: _, ...options } = opts
  fs.writeFileSync(opts.json, JSON.stringify({ options, results }, null, 2) + "\n")
}
