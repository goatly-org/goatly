import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

/**
 * little-gatsby-wasm's loader without a store: the descriptors of a host whose setup fails are
 * closed, and `env.lg_pread` reads into memory at 2 GiB and above (an i32 address arrives signed).
 */

const wasmPkg = path.resolve(import.meta.dirname, "../../little-gatsby-wasm")
const ready = fs.existsSync(path.join(wasmPkg, "dist/index.js"))
const procFd = "/proc/self/fd"
const openFds = () => fs.readdirSync(procFd).length

describe.skipIf(!ready && !process.env.CI)("little-gatsby-wasm runtime", () => {
  let lib: typeof import("little-gatsby-wasm")
  let dir: string
  const files: string[] = []

  beforeAll(async () => {
    lib = await import("little-gatsby-wasm")
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-wasm-runtime-"))
    for (let i = 0; i < 3; i++) {
      const file = path.join(dir, `segment-${i}`)
      fs.writeFileSync(
        file,
        Uint8Array.from({ length: 256 }, (_, k) => (k + 16 * i) & 255),
      )
      files.push(file)
    }
  })
  afterAll(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
  })

  it.skipIf(!fs.existsSync(procFd))(
    "closes every segment's descriptor when the module does not fit the loader",
    () => {
      // (a valid module without lg-data's exports: the setup after the opens throws)
      const empty = new WebAssembly.Module(Uint8Array.of(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0))
      const segments = files.map((p, i) => ({ base: i * 256, length: 256, path: p }))
      const before = openFds()
      for (let i = 0; i < 5; i++)
        expect(() => lib.createDataHost({ module: empty, segments })).toThrow()
      expect(openFds()).toBe(before)
      // (and a file that cannot be opened closes the ones opened before it)
      const missing = [...segments, { base: 768, length: 1, path: path.join(dir, "missing") }]
      expect(() => lib.createDataHost({ module: empty, segments: missing })).toThrow(/ENOENT/)
      expect(openFds()).toBe(before)
    },
  )

  it("reads into memory at 2 GiB and above, and only up to the end of a segment", () => {
    // (2 GiB + 1 page: reserved, only the touched pages are committed)
    const pages = 32768 + 1
    let memory: WebAssembly.Memory
    try {
      memory = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true })
    } catch {
      return // (no 2 GiB reservation here: nothing to check)
    }
    const fds = files.map((p) => fs.openSync(p, "r"))
    try {
      const table = fds.map((fd, i) => ({ base: 1000 + i * 256, length: 256, path: files[i]!, fd }))
      const pread = lib.makePread(memory, () => table)
      const high = 2 ** 31 + 8
      // (how a wasm i32 argument of that address arrives in JS)
      const signed = high | 0
      expect(signed).toBeLessThan(0)
      const u8 = new Uint8Array(memory.buffer)
      // 16 bytes from offset 250 of segment 1: a short read of 6 bytes, at its end
      expect(pread(signed, 16, 1000 + 256 + 250)).toBe(6)
      expect([...u8.subarray(high, high + 6)]).toEqual(
        [0, 1, 2, 3, 4, 5].map((k) => (k + 250 + 16) & 255),
      )
      expect(u8[high + 6]).toBe(0)
      // the next segment's first byte, in the last byte of the memory
      expect(pread((u8.length - 1) | 0, 1, 1000 + 512)).toBe(1)
      expect(u8[u8.length - 1]).toBe(32)
      // an offset no segment holds
      expect(pread(signed, 4, 999)).toBe(0)
      expect(pread(signed, 4, 1000 + 768)).toBe(0)
    } finally {
      for (const fd of fds) fs.closeSync(fd)
    }
  })
})
