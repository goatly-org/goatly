import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { readWorkerNeed, WORKER_NEED_FILE, writeWorkerNeed } from "../src/node/build/query-workers"

describe("what the site's query workers needed (worker-need.json)", () => {
  const dirs: string[] = []
  const tmp = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-worker-need-"))
    dirs.push(dir)
    return dir
  }
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
  })

  it("is kept for the next build", () => {
    const dir = tmp()
    expect(readWorkerNeed(dir)).toBeUndefined()
    writeWorkerNeed(dir, 383.4)
    expect(JSON.parse(fs.readFileSync(path.join(dir, WORKER_NEED_FILE), "utf8"))).toEqual({
      version: 2,
      needMb: 383,
    })
    expect(readWorkerNeed(dir)).toBe(383)
  })

  it("reads the file of an earlier version, which held a budget: 1.25 × the need", () => {
    const dir = tmp()
    const file = path.join(dir, WORKER_NEED_FILE)
    fs.writeFileSync(file, JSON.stringify({ needMb: 640 }))
    expect(readWorkerNeed(dir)).toBe(512)
    // (the least budget then, 256 MB: a need whose seat is no larger – 1.25 × 204 ≤ 256)
    fs.writeFileSync(file, JSON.stringify({ needMb: 256 }))
    expect(readWorkerNeed(dir)).toBe(204)
    // a version it does not know tells nothing
    fs.writeFileSync(file, JSON.stringify({ version: 3, needMb: 640 }))
    expect(readWorkerNeed(dir)).toBeUndefined()
  })

  it("ignores a broken file and trusts no value above 4 GB", () => {
    const dir = tmp()
    const file = path.join(dir, WORKER_NEED_FILE)
    fs.writeFileSync(file, "{")
    expect(readWorkerNeed(dir)).toBeUndefined()
    fs.writeFileSync(file, JSON.stringify({ version: 2, needMb: "big" }))
    expect(readWorkerNeed(dir)).toBeUndefined()
    fs.writeFileSync(file, JSON.stringify({ version: 2, needMb: 0 }))
    expect(readWorkerNeed(dir)).toBeUndefined()
    fs.writeFileSync(file, JSON.stringify({ version: 2, needMb: 100 }))
    expect(readWorkerNeed(dir)).toBe(100)
    fs.writeFileSync(file, JSON.stringify({ version: 2, needMb: 99999 }))
    expect(readWorkerNeed(dir)).toBe(4096)
  })
})
