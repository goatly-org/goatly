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
    expect(readWorkerNeed(dir)).toBe(383)
  })

  it("ignores a broken file and keeps a value within the least budget and 4 GB", () => {
    const dir = tmp()
    const file = path.join(dir, WORKER_NEED_FILE)
    fs.writeFileSync(file, "{")
    expect(readWorkerNeed(dir)).toBeUndefined()
    fs.writeFileSync(file, JSON.stringify({ needMb: "big" }))
    expect(readWorkerNeed(dir)).toBeUndefined()
    fs.writeFileSync(file, JSON.stringify({ needMb: 0 }))
    expect(readWorkerNeed(dir)).toBeUndefined()
    fs.writeFileSync(file, JSON.stringify({ needMb: 100 }))
    expect(readWorkerNeed(dir)).toBe(256)
    fs.writeFileSync(file, JSON.stringify({ needMb: 99999 }))
    expect(readWorkerNeed(dir)).toBe(4096)
  })
})
