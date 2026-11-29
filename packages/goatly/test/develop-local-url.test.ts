import { describe, expect, it } from "vitest"
import { localUrl } from "../src/node/develop/local-url"

describe("develop's local URL (printed, and Vite's resolvedUrls)", () => {
  it("names the host develop listens on", () => {
    expect(localUrl("localhost", 8000)).toBe("http://localhost:8000/")
    expect(localUrl("127.0.0.1", 9455)).toBe("http://127.0.0.1:9455/")
    expect(localUrl("example.test", 80)).toBe("http://example.test:80/")
  })

  it("prints all interfaces as localhost and IPv6 addresses in brackets", () => {
    for (const host of ["0.0.0.0", "::", "[::]", ""])
      expect(localUrl(host, 8001)).toBe("http://localhost:8001/")
    expect(localUrl("::1", 8000)).toBe("http://[::1]:8000/")
    expect(localUrl("[::1]", 8000)).toBe("http://[::1]:8000/")
  })
})
