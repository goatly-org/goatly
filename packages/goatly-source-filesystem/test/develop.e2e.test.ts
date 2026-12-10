import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { pipeStdio, removeSite, stopProcess, waitForOutput } from "../../goatly/test/e2e-helpers"

/**
 * goatly develop keeps the nodes of @goatly/source-filesystem up to date: files and directories
 * added, changed and deleted while it runs (watched with chokidar), and not those it ignores. With
 * Node and with Bun (where it is installed).
 */

const fixture = path.resolve(import.meta.dirname, "fixtures/site")
const bin = path.resolve(import.meta.dirname, "../../goatly/bin/goatly.js")
const hasBun = spawnSync("bun", ["--version"]).status === 0
const RUNTIMES = [
  { name: "Node", command: process.execPath, args: [bin], port: 9531, enabled: true },
  { name: "Bun", command: "bun", args: ["--bun", bin], port: 9532, enabled: hasBun },
]

let site: string
let child: ChildProcess | undefined
let PORT = 0

async function query(text: string) {
  const response = await fetch(`http://localhost:${PORT}/___graphql`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query: text }),
  })
  const { data, errors } = (await response.json()) as { data: any; errors?: unknown[] }
  if (errors?.length) throw new Error(JSON.stringify(errors))
  return data
}

const files = async () =>
  (
    await query(`{ allFile(sort: { relativePath: ASC }, filter: { sourceInstanceName: { eq: "content" } }) {
      nodes { relativePath internal { contentDigest } }
    } }`)
  ).allFile.nodes as Array<{ relativePath: string; internal: { contentDigest: string } }>
const paths = async () => (await files()).map((f) => f.relativePath)
const markdown = async () =>
  Object.fromEntries(
    (
      await query(`{ allMarkdownRemark { nodes { html fields { slug } } } }`)
    ).allMarkdownRemark.nodes.map((n: any) => [n.fields.slug, n.html]),
  ) as Record<string, string>
const directories = async () =>
  (
    await query(`{ allDirectory(sort: { relativePath: ASC }, filter: { sourceInstanceName: { eq: "content" } }) {
      nodes { relativePath }
    } }`)
  ).allDirectory.nodes.map((d: any) => d.relativePath) as string[]

const write = (file: string, content: string) => {
  fs.mkdirSync(path.dirname(path.join(site, file)), { recursive: true })
  fs.writeFileSync(path.join(site, file), content)
}
const post = (title: string, body: string) => `---\ntitle: ${title}\n---\n\n${body}\n`

async function start(runtime: (typeof RUNTIMES)[number]) {
  PORT = runtime.port
  site = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-source-filesystem-develop-"))
  fs.cpSync(fixture, site, {
    recursive: true,
    filter: (src) => !/[\\/](node_modules|\.cache|public)$/.test(src),
  })
  fs.symlinkSync(
    fs.realpathSync(path.join(fixture, "node_modules")),
    path.join(site, "node_modules"),
    "dir",
  )
  child = spawn(runtime.command, [...runtime.args, "develop", "-p", String(PORT)], {
    cwd: site,
    stdio: pipeStdio,
  })
  await waitForOutput(child, "/___graphql", `develop (${runtime.name})`)
}

for (const runtime of RUNTIMES)
  describe.runIf(runtime.enabled)(`e2e: develop with ${runtime.name}`, () => {
    beforeAll(() => start(runtime))
    afterAll(async () => {
      await stopProcess(child)
      removeSite(site)
    })

    it("sources the files when it starts", async () => {
      expect(await paths()).toEqual(["blog/index.md", "blog/second-post.md", "hello.md"])
    })

    it("adds the nodes of added files", async () => {
      write("content/added.md", post("Added", "Added while running."))
      await expect.poll(paths).toContain("added.md")
      await expect.poll(markdown).toMatchObject({ "/added/": "<p>Added while running.</p>" })
    })

    it("updates the nodes of changed files", async () => {
      const digest = (await files()).find((f) => f.relativePath === "hello.md")!.internal
        .contentDigest
      write("content/hello.md", post("Hello", "Changed while running."))
      await expect.poll(markdown).toMatchObject({ "/hello/": "<p>Changed while running.</p>" })
      expect(
        (await files()).find((f) => f.relativePath === "hello.md")!.internal.contentDigest,
      ).not.toBe(digest)
    })

    it("deletes the nodes of deleted files", async () => {
      fs.rmSync(path.join(site, "content/blog/second-post.md"))
      await expect.poll(paths).not.toContain("blog/second-post.md")
      await expect
        .poll(async () => Object.keys(await markdown()))
        .not.toContain("/blog/second-post/")
    })

    it("adds and deletes the nodes of directories", async () => {
      write("content/topics/one.md", post("One", "In a new directory."))
      await expect.poll(directories).toContain("topics")
      await expect.poll(paths).toContain("topics/one.md")
      fs.rmSync(path.join(site, "content/topics"), { recursive: true })
      await expect.poll(directories).not.toContain("topics")
      await expect.poll(paths).not.toContain("topics/one.md")
    })

    it("does not source ignored files", async () => {
      write("content/later.draft.md", post("Draft", "Ignored."))
      write("content/after-draft.md", post("After", "Sourced."))
      await expect.poll(paths).toContain("after-draft.md")
      expect(await paths()).not.toContain("later.draft.md")
    })
  })
