/**
 * GV: the value encoding between JS and the engine (crate/src/gv.rs has the table). Strings are
 * WTF-8, so JS strings with lone surrogates survive the round trip.
 */

export const UNDEF = 0
export const NULL = 1
export const FALSE = 2
export const TRUE = 3
export const F64 = 4
export const I32 = 5
export const STR = 6
export const LIST = 7
export const OBJ = 8
export const DATE = 9
export const HANDLE = 10
export const NODE = 11
export const SUB = 12
export const PROMISE = 13
export const ERROR = 14
export const JSON_TEXT = 15
export const OMIT = 16
export const BIGINT = 17
export const COLD = 18
export const RAW = 19
export const STRUCTS = 20

const encoder = new TextEncoder()
// (ignoreBOM: a leading U+FEFF is part of the string, not a mark to drop)
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

/** a growable output buffer */
export class Writer {
  buf = new Uint8Array(1024)
  view = new DataView(this.buf.buffer)
  pos = 0

  reset() {
    this.pos = 0
    // (a buffer that grew past 16 MiB for one large value is not kept)
    if (this.buf.length > 1 << 24) {
      this.buf = new Uint8Array(1024)
      this.view = new DataView(this.buf.buffer)
    }
  }

  ensure(n: number) {
    if (this.pos + n <= this.buf.length) return
    let size = this.buf.length * 2
    while (size < this.pos + n) size *= 2
    const next = new Uint8Array(size)
    next.set(this.buf.subarray(0, this.pos))
    this.buf = next
    this.view = new DataView(next.buffer)
  }

  bytes(): Uint8Array {
    return this.buf.subarray(0, this.pos)
  }

  tag(t: number) {
    this.ensure(1)
    this.buf[this.pos++] = t
  }

  /** bytes as they are */
  raw(b: Uint8Array) {
    this.ensure(b.length)
    this.buf.set(b, this.pos)
    this.pos += b.length
  }

  u32(v: number) {
    this.ensure(4)
    this.view.setUint32(this.pos, v, true)
    this.pos += 4
  }

  num(v: number) {
    if ((v | 0) === v && !Object.is(v, -0)) {
      this.ensure(5)
      this.buf[this.pos++] = I32
      this.view.setInt32(this.pos, v, true)
      this.pos += 4
    } else {
      this.ensure(9)
      this.buf[this.pos++] = F64
      this.view.setFloat64(this.pos, v, true)
      this.pos += 8
    }
  }

  date(t: number) {
    this.ensure(9)
    this.buf[this.pos++] = DATE
    this.view.setFloat64(this.pos, t, true)
    this.pos += 8
  }

  /** a string (`tag`: another tag with a string's layout, e.g. JSON_TEXT) */
  str(s: string, tag = STR) {
    const n = s.length
    // (at most 3 bytes per UTF-16 unit)
    this.ensure(5 + n * 3)
    this.buf[this.pos] = tag
    const start = this.pos + 5
    let len: number
    if (n > 32) {
      // (long strings: the native encoder; WTF-8 by hand for lone surrogates)
      len = s.isWellFormed()
        ? encoder.encodeInto(s, this.buf.subarray(start)).written
        : wtf8(s, 0, this.buf, start)
    } else {
      let i = 0
      for (; i < n; i++) {
        const c = s.charCodeAt(i)
        if (c > 0x7f) break
        this.buf[start + i] = c
      }
      len = i
      if (i < n) len = i + wtf8(s, i, this.buf, start + i)
    }
    this.view.setUint32(this.pos + 1, len, true)
    this.pos = start + len
  }

  /** a string's WTF-8 bytes alone (no tag, no length) */
  rawStr(s: string) {
    const at = this.pos
    this.str(s)
    const len = this.view.getUint32(at + 1, true)
    this.buf.copyWithin(at, at + 5, at + 5 + len)
    this.pos = at + len
  }

  list(n: number) {
    this.tag(LIST)
    this.u32(n)
  }

  obj(n: number) {
    this.tag(OBJ)
    this.u32(n)
  }

  bool(v: boolean) {
    this.tag(v ? TRUE : FALSE)
  }

  bigint(v: bigint) {
    const s = v.toString()
    this.ensure(5 + s.length)
    this.buf[this.pos++] = BIGINT
    this.view.setUint32(this.pos, s.length, true)
    this.pos += 4
    for (let i = 0; i < s.length; i++) this.buf[this.pos++] = s.charCodeAt(i)
  }
}

/** WTF-8 of s[from..] into out[at..] (lone surrogates as 3-byte sequences): bytes written */
function wtf8(s: string, from: number, out: Uint8Array, at: number): number {
  let p = at
  for (let i = from; i < s.length; i++) {
    let c = s.charCodeAt(i)
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1)
      if (d >= 0xdc00 && d <= 0xdfff) {
        c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00)
        i++
      }
    }
    if (c < 0x80) out[p++] = c
    else if (c < 0x800) {
      out[p++] = 0xc0 | (c >> 6)
      out[p++] = 0x80 | (c & 63)
    } else if (c < 0x10000) {
      out[p++] = 0xe0 | (c >> 12)
      out[p++] = 0x80 | ((c >> 6) & 63)
      out[p++] = 0x80 | (c & 63)
    } else {
      out[p++] = 0xf0 | (c >> 18)
      out[p++] = 0x80 | ((c >> 12) & 63)
      out[p++] = 0x80 | ((c >> 6) & 63)
      out[p++] = 0x80 | (c & 63)
    }
  }
  return p - at
}

/** a string of WTF-8 bytes */
export function decodeString(b: Uint8Array, start: number, end: number): string {
  if (end - start < 24) {
    let s = ""
    let i = start
    for (; i < end; i++) {
      const c = b[i]!
      if (c > 0x7f) break
      s += String.fromCharCode(c)
    }
    if (i === end) return s
  }
  try {
    return decoder.decode(b.subarray(start, end))
  } catch {
    return decodeWtf8(b, start, end)
  }
}

function decodeWtf8(b: Uint8Array, start: number, end: number): string {
  const units: number[] = []
  let i = start
  while (i < end) {
    const c = b[i]!
    let cp: number
    if (c < 0x80) {
      cp = c
      i += 1
    } else if (c < 0xe0) {
      cp = ((c & 31) << 6) | (b[i + 1]! & 63)
      i += 2
    } else if (c < 0xf0) {
      cp = ((c & 15) << 12) | ((b[i + 1]! & 63) << 6) | (b[i + 2]! & 63)
      i += 3
    } else {
      cp = ((c & 7) << 18) | ((b[i + 1]! & 63) << 12) | ((b[i + 2]! & 63) << 6) | (b[i + 3]! & 63)
      i += 4
    }
    if (cp >= 0x10000) {
      cp -= 0x10000
      units.push(0xd800 + (cp >> 10), 0xdc00 + (cp & 1023))
    } else units.push(cp)
  }
  let s = ""
  for (let k = 0; k < units.length; k += 8192) s += String.fromCharCode(...units.slice(k, k + 8192))
  return s
}

/** a cursor over GV bytes */
export class Reader {
  view: DataView
  pos = 0
  constructor(public buf: Uint8Array) {
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  }
  get done() {
    return this.pos >= this.buf.length
  }
  u8(): number {
    return this.buf[this.pos++]!
  }
  u32(): number {
    const v = this.view.getUint32(this.pos, true)
    this.pos += 4
    return v
  }
  i32(): number {
    const v = this.view.getInt32(this.pos, true)
    this.pos += 4
    return v
  }
  f64(): number {
    const v = this.view.getFloat64(this.pos, true)
    this.pos += 8
    return v
  }
  rawString(): string {
    const n = this.u32()
    const s = decodeString(this.buf, this.pos, this.pos + n)
    this.pos += n
    return s
  }
  /** a string value (its tag included) */
  string(): string {
    this.pos++
    return this.rawString()
  }
}
