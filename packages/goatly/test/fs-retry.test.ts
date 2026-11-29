import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import {
  isTransientFsError,
  rename,
  renameSync,
  retryAsync,
  retryDelays,
  retrySync,
} from "../src/node/utils/fs-retry"

const fsError = (code: string) => Object.assign(new Error(`${code}: fake`), { code })

/** an operation that fails with `code` the first `failures` times */
function flaky(failures: number, code = "EPERM") {
  const calls = { n: 0 }
  const op = () => {
    if (calls.n++ < failures) throw fsError(code)
    return "done"
  }
  return { op, calls }
}

describe("fs retry (Windows rename/replace)", () => {
  it("backs off for about 1.5 s in all", () => {
    const delays = retryDelays()
    const total = delays.reduce((a, b) => a + b, 0)
    expect(total).toBeGreaterThan(1000)
    expect(total).toBeLessThanOrEqual(1500)
    expect(delays[0]).toBeLessThan(delays[1])
    expect(retryDelays(0)).toEqual([])
  })

  it("on win32 retries EPERM, EACCES and EBUSY until the operation succeeds", async () => {
    for (const code of ["EPERM", "EACCES", "EBUSY"]) {
      const sync = flaky(3, code)
      expect(retrySync(sync.op, { platform: "win32" })).toBe("done")
      expect(sync.calls.n).toBe(4)
      const async = flaky(3, code)
      await expect(retryAsync(async () => async.op(), { platform: "win32" })).resolves.toBe("done")
      expect(async.calls.n).toBe(4)
    }
  })

  it("on win32 throws the last error once the time is up", async () => {
    const sync = flaky(Infinity)
    expect(() => retrySync(sync.op, { platform: "win32", totalMs: 40 })).toThrow("EPERM")
    // (every delay, then one last attempt)
    expect(sync.calls.n).toBe(retryDelays(40).length + 1)
    const async = flaky(Infinity)
    await expect(
      retryAsync(async () => async.op(), { platform: "win32", totalMs: 40 }),
    ).rejects.toThrow("EPERM")
    expect(async.calls.n).toBe(retryDelays(40).length + 1)
  })

  it("does not retry other errors", async () => {
    const sync = flaky(1, "ENOENT")
    expect(() => retrySync(sync.op, { platform: "win32" })).toThrow("ENOENT")
    expect(sync.calls.n).toBe(1)
    const async = flaky(1, "EXDEV")
    await expect(retryAsync(async () => async.op(), { platform: "win32" })).rejects.toThrow("EXDEV")
    expect(async.calls.n).toBe(1)
    expect(isTransientFsError(fsError("EBUSY"))).toBe(true)
    expect(isTransientFsError(fsError("ENOENT"))).toBe(false)
    expect(isTransientFsError(undefined)).toBe(false)
  })

  it("elsewhere is exactly the plain call: one attempt, the error as it is", async () => {
    for (const platform of ["linux", "darwin"] as const) {
      const sync = flaky(1)
      expect(() => retrySync(sync.op, { platform })).toThrow("EPERM")
      expect(sync.calls.n).toBe(1)
      const async = flaky(1)
      await expect(retryAsync(async () => async.op(), { platform })).rejects.toThrow("EPERM")
      expect(async.calls.n).toBe(1)
    }
  })

  it("renames, replacing the target (sync and async)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-fs-retry-"))
    try {
      const target = path.join(dir, "index")
      fs.writeFileSync(target, "old")
      fs.writeFileSync(path.join(dir, "a.tmp"), "new")
      renameSync(path.join(dir, "a.tmp"), target, { platform: "win32" })
      expect(fs.readFileSync(target, "utf8")).toBe("new")
      fs.writeFileSync(path.join(dir, "b.tmp"), "newer")
      await rename(path.join(dir, "b.tmp"), target)
      expect(fs.readFileSync(target, "utf8")).toBe("newer")
      expect(fs.readdirSync(dir)).toEqual(["index"])
      expect(() => renameSync(path.join(dir, "missing"), target, { platform: "win32" })).toThrow(
        /ENOENT/,
      )
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
