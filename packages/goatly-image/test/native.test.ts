import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import zlib from "node:zlib"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { binaryName, hasNative, loadNative, PREBUILT, type NativeBinding } from "../src/node/native"
import { prebuilt } from "../scripts/platform.mjs"

/** The Rust addon (libvips): skipped where it isn't built (pnpm --filter @goatly/image build:native) */
const photos = path.resolve(import.meta.dirname, "../../../examples/gallery-libvips/content/photos")
const icon = path.resolve(
  import.meta.dirname,
  "../../../examples/gallery-libvips/src/images/icon.png",
)
const dawn = path.join(photos, "dawn.jpg")
const options = { failOn: "warning", stripMetadata: true, mozjpeg: false } as const

/** a PNG of RGBA pixels (8 bits per channel), `pixel(x, y)` giving each */
function rgbaPng(width: number, height: number, pixel: (x: number, y: number) => number[]): Buffer {
  const raw = Buffer.alloc(height * (1 + width * 4))
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) raw.set(pixel(x, y), y * (1 + width * 4) + 1 + x * 4)
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    return c >>> 0
  })
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data])
    let crc = 0xffffffff
    for (const b of body) crc = crcTable[(crc ^ b) & 0xff]! ^ (crc >>> 8)
    const out = Buffer.alloc(body.length + 8)
    out.writeUInt32BE(data.length, 0)
    body.copy(out, 4)
    out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, body.length + 4)
    return out
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header.set([8, 6, 0, 0, 0], 8) // 8 bits, RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ])
}

const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16))

/** a copy of a JPEG with an EXIF orientation (APP1 after SOI) */
function withOrientation(file: string, orientation: number): Buffer {
  const jpeg = fs.readFileSync(file)
  const tiff = Buffer.from([
    0x4d,
    0x4d,
    0x00,
    0x2a,
    0x00,
    0x00,
    0x00,
    0x08, // big endian, IFD at 8
    0x00,
    0x01, // one entry
    0x01,
    0x12,
    0x00,
    0x03,
    0x00,
    0x00,
    0x00,
    0x01,
    0x00,
    orientation,
    0x00,
    0x00, // Orientation
    0x00,
    0x00,
    0x00,
    0x00, // no next IFD
  ])
  const payload = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff])
  const length = Buffer.alloc(2)
  length.writeUInt16BE(payload.length + 2)
  return Buffer.concat([
    jpeg.subarray(0, 2),
    Buffer.from([0xff, 0xe1]),
    length,
    payload,
    jpeg.subarray(2),
  ])
}

it("names the same prebuilt addons as scripts/platform.mjs", () => {
  expect(PREBUILT).toEqual(prebuilt)
})

describe.skipIf(!hasNative())("native addon (libvips)", () => {
  let native: NativeBinding
  let dir: string
  beforeAll(() => {
    native = loadNative()
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-image-"))
  })
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

  it("reports libvips and its output formats", () => {
    const info = native.info()
    expect(info.vips).toMatch(/^8\.\d+/)
    expect(info.formats).toEqual(expect.arrayContaining(["jpg", "png", "webp"]))
  })

  /** info() of the addon in a process of its own, with these environment variables */
  function infoWith(env: NodeJS.ProcessEnv): ReturnType<NativeBinding["info"]> {
    const script = `import(${JSON.stringify(pathToFileURL(path.resolve(import.meta.dirname, "../dist/node/native.js")).href)}).then((m) => console.log(JSON.stringify(m.loadNative().info())))`
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      env,
      encoding: "utf8",
    })
    expect(result.stderr).toBe("")
    return JSON.parse(result.stdout)
  }

  it("finds the libvips modules (e.g. AVIF) when another libvips set VIPSHOME", () => {
    // (sharp's libvips sets VIPSHOME to its build prefix when it starts)
    expect(infoWith({ ...process.env, VIPSHOME: "/target" }).formats).toEqual(native.info().formats)
  })

  it("sets glibc's mmap threshold (image memory is returned when an image is done)", () => {
    const env = { ...process.env }
    for (const name of Object.keys(env))
      if (/^MALLOC_|^GLIBC_TUNABLES$|^GOATLY_IMAGE_MMAP_THRESHOLD$/.test(name)) delete env[name]
    const glibc64 = binaryName().endsWith("-gnu.node") && /64/.test(process.arch)
    const threshold = (more: NodeJS.ProcessEnv) => infoWith({ ...env, ...more }).mmapThreshold
    expect(threshold({})).toBe(glibc64 ? 1 << 20 : 0)
    expect(threshold({ GOATLY_IMAGE_MMAP_THRESHOLD: "524288" })).toBe(glibc64 ? 524288 : 0)
    expect(threshold({ GOATLY_IMAGE_MMAP_THRESHOLD: "4294967296" })).toBe(glibc64 ? 1 << 29 : 0)
    expect(threshold({ GOATLY_IMAGE_MMAP_THRESHOLD: "1MiB" })).toBe(glibc64 ? 1 << 20 : 0)
    expect(threshold({ GOATLY_IMAGE_MMAP_THRESHOLD: "0" })).toBe(0)
    // glibc's own settings that fix the threshold are the user's
    expect(threshold({ MALLOC_MMAP_THRESHOLD_: "2097152" })).toBe(0)
    expect(threshold({ MALLOC_TRIM_THRESHOLD_: "131072" })).toBe(0)
    expect(threshold({ GLIBC_TUNABLES: "glibc.malloc.mmap_threshold=2097152" })).toBe(0)
    // (one that doesn't)
    expect(threshold({ MALLOC_ARENA_MAX: "2" })).toBe(glibc64 ? 1 << 20 : 0)
  })

  it("reads the size, format and dominant color", async () => {
    expect(await native.metadata(dawn, options)).toMatchObject({
      width: 1600,
      height: 1067,
      format: "jpeg",
      hasAlpha: false,
      pages: 1,
    })
    expect((await native.metadata(dawn, options)).dominantColor).toBeUndefined()
    expect(await native.metadata(icon, options)).toMatchObject({ format: "png", hasAlpha: true })
    // (the same as sharp's: examples/gallery's photo page)
    expect(await native.metadata(dawn, { ...options, dominantColor: true })).toMatchObject({
      width: 1600,
      dominantColor: "#e88858",
    })
  })

  it("tells whether every pixel is opaque (sharp's stats().isOpaque)", async () => {
    const opaque = path.join(dir, "opaque-rgba.png")
    fs.writeFileSync(
      opaque,
      rgbaPng(16, 16, () => [200, 100, 50, 255]),
    )
    const onePixel = path.join(dir, "one-transparent-pixel.png")
    fs.writeFileSync(
      onePixel,
      rgbaPng(16, 16, (x, y) => [200, 100, 50, x === 15 && y === 15 ? 254 : 255]),
    )
    const opaqueOf = async (file: string) =>
      (await native.metadata(file, { ...options, opaque: true })).opaque
    expect(await opaqueOf(dawn)).toBe(true)
    expect(await opaqueOf(opaque)).toBe(true)
    expect(await opaqueOf(onePixel)).toBe(false)
    expect(await opaqueOf(icon)).toBe(false)
    expect((await native.metadata(opaque, options)).opaque).toBeUndefined()
    // with the dominant color too (both decode the image)
    expect(
      await native.metadata(onePixel, { ...options, opaque: true, dominantColor: true }),
    ).toMatchObject({ hasAlpha: true, opaque: false, dominantColor: "#c86838" })
  })

  it("applies the EXIF orientation (upright sizes and output)", async () => {
    const rotated = path.join(dir, "rotated.jpg")
    fs.writeFileSync(rotated, withOrientation(dawn, 6))
    expect(await native.metadata(rotated, options)).toMatchObject({
      width: 1067,
      height: 1600,
      orientation: 6,
    })
    const [out] = await native.processImage(rotated, [{ format: "jpg", width: 300 }], options)
    expect(out).toMatchObject({ width: 300, height: 450 })
  })

  it("writes several outputs of one image (formats, sizes, fit)", async () => {
    const ops = [
      { format: "jpg", width: 300, quality: 50, jpegProgressive: true },
      { format: "webp", width: 200, height: 200, quality: 50 },
      { format: "png", width: 100, pngCompressionLevel: 9, pngPalette: true, quality: 50 },
      // (gatsby's sizes never ask for more than the source: the addon enlarges as told)
      { format: "jpg", width: 3200 },
      { format: "jpg", width: 300, height: 300, fit: "inside" },
      { format: "jpg", width: 300, height: 300, fit: "fill" },
    ] as const
    const outs = await native.processImage(
      dawn,
      ops.map((op, i) => ({ ...op, outputPath: path.join(dir, `out-${i}.${op.format}`) })),
      options,
    )
    expect(outs.map(({ width, height, format }) => [width, height, format])).toEqual([
      [300, 200, "jpeg"],
      [200, 200, "webp"],
      [100, 67, "png"],
      [3200, 2134, "jpeg"],
      [300, 200, "jpeg"],
      [300, 300, "jpeg"],
    ])
    for (let i = 0; i < ops.length; i++) {
      const file = path.join(dir, `out-${i}.${ops[i]!.format}`)
      expect(fs.statSync(file).size).toBe(outs[i]!.size)
      const meta = await native.metadata(file, options)
      expect([meta.width, meta.height]).toEqual([outs[i]!.width, outs[i]!.height])
    }
    expect((await native.metadata(path.join(dir, "out-1.webp"), options)).format).toBe("webp")
  })

  it.skipIf(!hasNative() || !loadNative().info().formats.includes("avif"))(
    "writes AVIF",
    async () => {
      const [out] = await native.processImage(
        dawn,
        [{ format: "avif", width: 240, quality: 50 }],
        options,
      )
      expect(out).toMatchObject({ width: 240, height: 160, format: "avif" })
      expect(out!.data!.subarray(4, 12).toString("latin1")).toBe("ftypavif")
    },
  )

  it.skipIf(!hasNative() || !loadNative().info().formats.includes("avif"))(
    "keeps libvips' warnings off stderr (also under Bun, where process.env doesn't reach it)",
    () => {
      // reading an AVIF of libheif's: "heifload: ignoring nclx profile"
      const avif = path.join(dir, "warning.avif")
      const native = pathToFileURL(path.resolve(import.meta.dirname, "../dist/node/native.js"))
      const script = `const n = (await import(${JSON.stringify(native.href)})).loadNative()
const options = ${JSON.stringify(options)}
await n.processImage(${JSON.stringify(dawn)}, [{ format: "avif", width: 120, outputPath: ${JSON.stringify(avif)} }], options)
await n.processImage(${JSON.stringify(avif)}, [{ format: "jpg", width: 60 }], options)
console.log("done")`
      const env = { ...process.env }
      delete env.VIPS_WARNING
      const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
        env,
        encoding: "utf8",
      })
      expect(result.stdout.trim()).toBe("done")
      expect(result.stderr).toBe("")
    },
  )

  it("returns the data without an output path", async () => {
    const [out] = await native.processImage(dawn, [{ format: "png", width: 20 }], options)
    expect(out!.data!.subarray(1, 4).toString("latin1")).toBe("PNG")
    expect(out!.size).toBe(out!.data!.length)
  })

  it("letterboxes with the background, crops by position, grayscale, rotate, duotone", async () => {
    const color = async (op: object) => {
      const file = path.join(dir, `color-${Math.random().toString(36).slice(2)}.png`)
      await native.processImage(dawn, [{ format: "png", ...op, outputPath: file }], options)
      const meta = await native.metadata(file, { ...options, dominantColor: true })
      return { meta, color: rgb(meta.dominantColor!) }
    }
    const boxed = await color({
      width: 100,
      height: 400,
      fit: "contain",
      background: [255, 0, 0, 1],
    })
    expect(boxed.color[0]).toBeGreaterThan(200)
    expect(boxed.color[1]).toBeLessThan(60)
    const [r, g, b] = (await color({ width: 100, grayscale: true })).color
    expect(r).toBe(g)
    expect(g).toBe(b)
    // (rotated before it is resized, as sharp does)
    expect((await color({ width: 100, rotate: 90 })).meta).toMatchObject({
      width: 100,
      height: 150,
    })
    const duotone = await color({
      width: 100,
      duotone: { highlight: [0, 0, 255], shadow: [0, 0, 128] },
    })
    expect(duotone.color[0]).toBeLessThan(20)
    expect(duotone.color[2]).toBeGreaterThan(120)
    const north = await native.processImage(
      dawn,
      [{ format: "jpg", width: 100, height: 20, position: "north" }],
      options,
    )
    expect(north[0]).toMatchObject({ width: 100, height: 20 })
  })

  it("fails on truncated images unless failOn is none", async () => {
    const truncated = path.join(dir, "truncated.jpg")
    const bytes = fs.readFileSync(dawn)
    fs.writeFileSync(truncated, bytes.subarray(0, Math.floor(bytes.length / 2)))
    await expect(
      native.processImage(truncated, [{ format: "jpg", width: 100 }], options),
    ).rejects.toThrow()
    const [out] = await native.processImage(truncated, [{ format: "jpg", width: 100 }], {
      ...options,
      failOn: "none",
    })
    expect(out).toMatchObject({ width: 100, height: 67 })
    await expect(native.metadata(path.join(dir, "missing.jpg"), options)).rejects.toThrow()
  })
})
