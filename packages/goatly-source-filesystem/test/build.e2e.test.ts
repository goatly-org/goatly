import { spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { createNodeId } from "gatsby/utils"
import { copyFixture, digestOf, originalDir, removeSite, RUNTIMES } from "./e2e-helpers"
import { startServer } from "./remote-server"

/**
 * A site with two @goatly/source-filesystem sources (one with `fastHash`, which it ignores, one
 * with an `ignore` option) and gatsby-transformer-remark, built cold and again after its files changed, with Node
 * and with Bun (where it is installed). The fixture is copied to a temporary directory, so that
 * the test can change its files.
 */

let site: string
let runtime = RUNTIMES[0]!

/** a build (that leaves this process free to answer requests: the test server's) */
function build(env: Record<string, string> = {}) {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(runtime.command, [...runtime.args, "build"], {
      cwd: site,
      env: { ...process.env, ...env },
    })
    let output = ""
    child.stdout.on("data", (data) => (output += data))
    child.stderr.on("data", (data) => (output += data))
    child.on("close", (code) =>
      code === 0 ? resolve(output) : reject(new Error(`The build failed:\n${output}`)),
    )
  })
}

const index = () =>
  JSON.parse(fs.readFileSync(path.join(site, "public/page-data/index/page-data.json"), "utf8"))
    .result.data as Record<string, any>
const files = () =>
  index().allFile.nodes.map((f: any) => `${f.sourceInstanceName}:${f.relativePath}`) as string[]
const directories = () =>
  index().allDirectory.nodes.map(
    (d: any) => `${d.sourceInstanceName}:${d.relativePath}`,
  ) as string[]

for (const r of RUNTIMES)
  describe.runIf(r.enabled)(`e2e: build with ${r.name}`, () => {
    beforeAll(() => {
      runtime = r
      site = copyFixture("site")
    })
    afterAll(() => removeSite(site))

    it("sources the files and directories that are not ignored", async () => {
      const output = await build()
      expect(files()).toEqual([
        "assets:logo.svg",
        "assets:nested/data.txt",
        "content:blog/index.md",
        "content:blog/second-post.md",
        "content:hello.md",
      ])
      expect(directories()).toEqual(["assets:", "assets:nested", "content:", "content:blog"])
      const [logo, data, , , hello] = index().allFile.nodes
      expect(logo).toMatchObject({ extension: "svg", relativeDirectory: "", prettySize: "100 B" })
      expect(logo.internal.mediaType).toBe("image/svg+xml")
      expect(data).toMatchObject({ relativeDirectory: "nested", name: "data" })
      expect(data.internal.mediaType).toBe("text/plain")
      expect(hello.internal.mediaType).toBe("text/markdown")
      // the SHA-256 of the content, with fastHash too (said once)
      for (const file of [logo, hello])
        expect(file.internal.contentDigest).toBe(
          digestOf(fs.readFileSync(path.join(site, file.sourceInstanceName, file.relativePath))),
        )
      expect(output.split(`ignores the "fastHash" option of "assets"`)).toHaveLength(2)
      // the nodes of gatsby-source-filesystem, which the package runs as (its package.json), with
      // the same ids; also those of the package installed as gatsby-source-filesystem (fixtures/site)
      for (const file of index().allFile.nodes) {
        expect(file.internal.owner).toBe("gatsby-source-filesystem")
        expect(file.id).toBe(
          createNodeId(path.resolve(file.absolutePath), "gatsby-source-filesystem"),
        )
      }
    })

    it("copies files to public/static for publicURL", () => {
      for (const file of index().allFile.nodes) {
        expect(file.publicURL).toBe(
          `/static/${file.internal.contentDigest}/${file.relativePath.split("/").pop()}`,
        )
        const source = path.join(site, file.sourceInstanceName, file.relativePath)
        expect(fs.readFileSync(path.join(site, "public", file.publicURL), "utf8")).toBe(
          fs.readFileSync(source, "utf8"),
        )
      }
    })

    it("gives transformers the content of the files, and createFilePath their paths", () => {
      expect(
        index().allMarkdownRemark.nodes.map((n: any) => [
          n.fields.slug,
          n.frontmatter.title,
          n.html,
        ]),
      ).toEqual([
        ["/blog/", "Blog", "<p>All the posts.</p>"],
        ["/blog/second-post/", "Second post", "<p>The second post.</p>"],
        ["/hello/", "Hello", "<p>Hello from <strong>goatly</strong>.</p>"],
      ])
      expect(
        fs.readFileSync(path.join(site, "public/blog/second-post/index.html"), "utf8"),
      ).toContain("<p>The second post.</p>")
    })

    it("sources changed, added and deleted files in the next build", async () => {
      const before = index().allFile.nodes.find((f: any) => f.relativePath === "hello.md")
      fs.writeFileSync(path.join(site, "content/hello.md"), "---\ntitle: Hello\n---\n\nChanged.\n")
      fs.rmSync(path.join(site, "content/blog/second-post.md"))
      fs.mkdirSync(path.join(site, "content/new"))
      fs.writeFileSync(
        path.join(site, "content/new/post.md"),
        "---\ntitle: New\n---\n\nNew post.\n",
      )
      await build()
      expect(files()).toEqual([
        "assets:logo.svg",
        "assets:nested/data.txt",
        "content:blog/index.md",
        "content:hello.md",
        "content:new/post.md",
      ])
      const after = index().allFile.nodes.find((f: any) => f.relativePath === "hello.md")
      expect(after.internal.contentDigest).not.toBe(before.internal.contentDigest)
      expect(index().allMarkdownRemark.nodes.map((n: any) => [n.fields.slug, n.html])).toEqual([
        ["/blog/", "<p>All the posts.</p>"],
        ["/hello/", "<p>Changed.</p>"],
        ["/new/post/", "<p>New post.</p>"],
      ])
      expect(directories()).toContain("content:new")
      expect(fs.existsSync(path.join(site, "public/blog/second-post/index.html"))).toBe(false)
    })

    it("shares the File type with gatsby-source-filesystem's own helpers", async () => {
      // (the original installed next to an ES module that imports it, see lib/importer.mjs)
      fs.mkdirSync(path.join(site, "lib/node_modules"))
      fs.symlinkSync(
        originalDir!,
        path.join(site, "lib/node_modules/gatsby-source-filesystem"),
        "junction",
      )
      // (createFileNodeFromBuffer creates its node as gatsby-source-filesystem's, see gatsby-node.mjs)
      const output = await build({ ORIGINAL_SOURCE_FILESYSTEM: originalDir! })
      // modules that require or import gatsby-source-filesystem get this package's (goatly.replaces)
      expect(JSON.parse(fs.readFileSync(path.join(site, "required.json"), "utf8"))).toEqual({
        ".": true,
        "./create-file-node": true,
        "./create-file-node.js": true,
        "./utils.js": true,
        default: true,
        import: true,
        // (Bun's require.resolve gives the name of a module it redirects)
        resolve:
          runtime.name === "Bun"
            ? "gatsby-source-filesystem"
            : path.resolve(import.meta.dirname, "../dist/index.js"),
      })
      // the original, which gatsby-node.mjs loads by its path, runs next to this package: once said
      expect(output.match(/loads gatsby-source-filesystem's own code/g)).toHaveLength(1)
      expect(output).toMatch(/but \S+gatsby-node\.mjs loads gatsby-source-filesystem's own code/)
      const fromBuffer = index().allFile.nodes.find((f: any) => f.name === "from-buffer")
      expect(fromBuffer).toMatchObject({ sourceInstanceName: "__PROGRAMMATIC__", extension: "txt" })
      expect(fromBuffer.internal.owner).toBe("gatsby-source-filesystem")
      // (publicURL is this package's field)
      expect(fs.readFileSync(path.join(site, "public", fromBuffer.publicURL), "utf8")).toBe(
        "From a buffer.\n",
      )
      await build()
      expect(index().allFile.nodes.find((f: any) => f.name === "from-buffer")).toBeUndefined()
    })

    it("downloads files with createRemoteFileNode, again only when they changed", async () => {
      const server = await startServer()
      try {
        const env = { REMOTE_URL: `${server.url}/files/photo.jpg` }
        const find = (name: string) => index().allFile.nodes.find((f: any) => f.name === name)
        await build(env)
        const photo = find("photo")
        expect(photo.internal).toMatchObject({
          owner: "gatsby-source-filesystem",
          mediaType: "image/jpeg",
        })
        expect(fs.readFileSync(path.join(site, "public", photo.publicURL), "utf8")).toBe("photo v1")
        expect(fs.readFileSync(find("our-buffer").absolutePath, "utf8")).toBe(
          "Ours, from a buffer.\n",
        )
        // the next build asks whether the file changed
        await build(env)
        expect(server.log.map((r) => [r.headers["if-none-match"], r.status])).toEqual([
          [undefined, 200],
          [`"photo-v1"`, 304],
        ])
        expect(find("photo").internal.contentDigest).toBe(photo.internal.contentDigest)
        expect(find("our-buffer")).toBeDefined()
        await build()
        expect(find("photo")).toBeUndefined()
      } finally {
        await server.close()
      }
    })

    it("keeps the digests of unchanged files", async () => {
      const before = Object.fromEntries(
        index().allFile.nodes.map((f: any) => [f.relativePath, f.internal.contentDigest]),
      )
      await build()
      const after = Object.fromEntries(
        index().allFile.nodes.map((f: any) => [f.relativePath, f.internal.contentDigest]),
      )
      expect(after).toEqual(before)
    })
  })
