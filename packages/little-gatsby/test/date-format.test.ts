import dayjs from "dayjs"
import { describe, expect, it } from "vitest"
import { formatCompiled, formatDate, parseCanonical, parseDate } from "../src/node/schema/date"

/**
 * formatDate compiles English format strings instead of running dayjs' three format passes, and
 * parseDate reads the canonical ISO shapes without a regex. Both must give exactly what the dayjs
 * pipeline and the previous parser gave: these tests compare them on seeded random inputs.
 */

// (date.ts extended the shared dayjs with its plugins: this is the pipeline it falls back to)
const reference = (time: number, format: string, locale = "en") =>
  dayjs.utc(time).locale(locale).format(format)

function random(seed: number) {
  return (n: number) => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n)
  }
}

const MIN_TIME = Date.UTC(1000, 0, 1)
const MAX_TIME = Date.UTC(10000, 0, 1)

// every token of each pass: localizedFormat, advancedFormat (but z/zzz), the core format
const LOCALIZED = ["LT", "LTS", "L", "LL", "LLL", "LLLL", "l", "ll", "lll", "llll"]
const ADVANCED = ["Q", "Do", "wo", "w", "ww", "W", "WW", "gggg", "GGGG", "k", "kk", "X", "x"]
const CORE = ["YY", "YYYY", "M", "MM", "MMM", "MMMM", "D", "DD", "d", "dd", "ddd", "dddd"]
const CORE_TIME = ["H", "HH", "h", "hh", "a", "A", "m", "mm", "s", "ss", "S", "SS", "SSS"]
const TOKENS = [...LOCALIZED, ...ADVANCED, ...CORE, ...CORE_TIME, "Z", "ZZ", "ZZZ", "Y", "YYYYY"]
// literal text, brackets (also unbalanced: they interact with the inserted "[1st]" ordinals) and
// letters that are tokens of no pass
const LITERALS = [" ", ", ", "-", "/", ":", ".", "T", "[", "]", "[at]", "[Do]", "[[", "]]", "[]"]
const OTHER = ["e", "E", "N", "o", "y", "Mo", "Qo", "DDD", "DDDD", "DDDo", "\\", "LLLLL", "LTSS"]
const GATSBY_DOCS = [
  "MMMM DD, YYYY",
  "YYYY-MM-DD",
  "DD MMMM, YYYY",
  "dddd, MMMM Do YYYY, h:mm:ss a",
  "ddd, hA",
  "[Today is] dddd",
  "YYYY [escaped] YYYY",
  "LL",
  "LLL",
  "MMM Do, YYYY",
  "YYYY-MM-DDTHH:mm:ssZ",
]
const TRICKY = ["[a Do", "[[Do]]", "[Do] Do [", "Do[", "]Do[", "[]Do", "[ wo ]wo[", "[LT", "L[T]"]

function randomFormats(rnd: (n: number) => number, count: number): string[] {
  const pools = [TOKENS, TOKENS, LITERALS, OTHER]
  return Array.from({ length: count }, () => {
    let format = ""
    for (let n = 1 + rnd(6); n > 0; n--) {
      const pool = pools[rnd(pools.length)]!
      format += pool[rnd(pool.length)]
    }
    return format
  })
}

/**
 * Random times from year 1000 to 9999, and the days around new year (where week numbers and week
 * years turn) and the end of February, at hours 0, 11, 12 and 23 (a/A, h, k).
 */
function times(rnd: (n: number) => number): number[] {
  const out = [MIN_TIME, MAX_TIME - 1, 0, -1, 1]
  for (let i = 0; i < 2000; i++)
    out.push(
      MIN_TIME +
        Math.floor(((rnd(2 ** 30) * 2 ** 23 + rnd(2 ** 23)) / 2 ** 53) * (MAX_TIME - MIN_TIME)),
    )
  const days = [
    [1, 28],
    [1, 29],
    [2, 1],
  ]
  for (let D = 0; D < 8; D++) days.push([0, D + 1], [11, D + 24])
  for (let y = 1000 + rnd(30); y < 10000; y += 1 + rnd(60))
    for (const [M, D] of days)
      for (const H of [0, 11, 12, 23]) out.push(Date.UTC(y, M!, D, H, rnd(60), rnd(60), rnd(1000)))
  return out
}

describe("compiled English formats match the dayjs pipeline", () => {
  const rnd = random(20240615)
  const allTimes = times(rnd)

  it.each([...TOKENS, ...OTHER, ...GATSBY_DOCS, ...TRICKY])("%s", (format) => {
    for (const time of allTimes.filter((_, i) => i % 7 === 0)) {
      const got = formatCompiled(time, format)
      expect(got).not.toBeUndefined()
      expect([time, got]).toEqual([time, reference(time, format)])
    }
  })

  it("random formats with literal text and brackets", () => {
    const formats = randomFormats(rnd, 1500)
    let compared = 0
    for (const format of formats)
      for (let k = 0; k < 20; k++) {
        const time = allTimes[rnd(allTimes.length)]!
        const got = formatCompiled(time, format)
        expect(got).not.toBeUndefined()
        expect([format, time, got]).toEqual([format, time, reference(time, format)])
        compared++
      }
    expect(compared).toBe(30_000)
  })

  it("week numbers and week years at every year boundary", () => {
    const format = "gggg-[w]ww wo w GGGG-[W]WW W Q x X k kk"
    for (const time of allTimes)
      expect([time, formatCompiled(time, format)]).toEqual([time, reference(time, format)])
  })
})

describe("formats the compiled path leaves to dayjs", () => {
  it("time zone names, other years and invalid dates", () => {
    // z/zzz name the process' time zone
    expect(formatCompiled(0, "z")).toBeUndefined()
    expect(formatCompiled(0, "YYYY zzz")).toBeUndefined()
    // dayjs pads or signs years outside 1000-9999
    const years = [Date.parse("0500-01-01T00:00:00Z"), Date.UTC(-5, 0, 1), Date.UTC(12000, 0, 1)]
    for (const time of [MIN_TIME - 1, MAX_TIME, ...years, NaN])
      expect(formatCompiled(time, "YYYY")).toBeUndefined()
    // (the placeholder the compiler uses)
    expect(formatCompiled(0, "YYYY\0")).toBeUndefined()
  })

  it("formatDate falls back to the dayjs pipeline for them", () => {
    const dates = [
      "0099-03-04",
      "0999-12-31T23:59",
      "2020-01-05T10:20:30Z",
      "not-a-date",
      "2020-02-30",
    ]
    for (const date of dates)
      for (const formatString of ["YYYY-MM-DD z", "YY YYYY Do", "LLLL zzz", "MMMM DD, YYYY"])
        for (const locale of [undefined, "en", "EN", "de", "ja", "qq-unknown"])
          expect(formatDate(date, { formatString, locale })).toBe(
            reference(
              parseDate(date),
              formatString,
              locale && locale !== "qq-unknown" ? locale.toLowerCase() : "en",
            ),
          )
    const far = new Date(Date.UTC(10000, 5, 1))
    expect(formatDate(far, { formatString: "YYYY-MM-DD" })).toBe(
      reference(far.getTime(), "YYYY-MM-DD"),
    )
    expect(formatDate(new Date(Date.UTC(-5, 0, 1)), { formatString: "YYYY" })).toBe(
      reference(Date.UTC(-5, 0, 1), "YYYY"),
    )
    expect(formatDate("2020-13-01", { formatString: "MMMM DD, YYYY" })).toBe("Invalid Date")
  })
})

describe("formatDate inputs", () => {
  const format = "dddd, MMMM Do YYYY, h:mm:ss.SSS a [Q]Q"
  // every ISO shape parseDate reads, valid and invalid
  const strings = [
    "2020",
    "2020-07",
    "2020-07-04",
    "20200704",
    "2020-07-04T10",
    "2020-07-04T10:20",
    "2020-07-04T1020",
    "2020-07-04T10:20:30",
    "2020-07-04T102030",
    "2020-07-04T10:20:30.123",
    "2020-07-04T102030.123",
    "2020-07-04T10:20:30.123456",
    "2020-07-04 10:20:30.123456",
    "2020-07-04T10Z",
    "2020-07-04T10:20Z",
    "2020-07-04T10:20:30Z",
    "2020-07-04T10:20:30.123Z",
    "2020-07-04T10:20:30.123+01:30",
    "2020-07-04 10:20:30 -0500",
    "2020-07-04T24:00",
    "2020-W27",
    "2020W275",
    "2020-186",
    "2020186",
    "2020-07-04t10:20",
    "2020-07-04T10:20:30.123z",
    "2020-02-30",
    "2020-07-04T25:00Z",
    "not-a-date",
    "",
  ]
  it.each(strings)("%s", (input) => {
    expect(formatDate(input, { formatString: format })).toBe(reference(parseDate(input), format))
  })

  it("Date objects, arrays, and no formatting arguments", () => {
    const date = new Date(Date.UTC(2024, 1, 29, 0, 5, 9, 7))
    expect(formatDate(date, { formatString: format })).toBe(reference(date.getTime(), format))
    expect(
      formatDate([date, "2021-12-31T23:59:59.999Z", [null, "2000"]], { formatString: "LLLL" }),
    ).toEqual([
      reference(date.getTime(), "LLLL"),
      reference(Date.UTC(2021, 11, 31, 23, 59, 59, 999), "LLLL"),
      [null, reference(Date.UTC(2000, 0, 1), "LLLL")],
    ])
    expect(formatDate([date, new Date(NaN), "2020-01-05"], {})).toEqual([
      date.toISOString(),
      null,
      "2020-01-05",
    ])
  })

  it("stays correct past the format cache's bound", () => {
    for (let i = 0; i < 1200; i++) {
      const formatString = `[#${i}] MMMM D, YYYY`
      expect(formatDate("2015-03-08T09:00:00.000Z", { formatString })).toBe(`#${i} March 8, 2015`)
    }
    expect(formatDate("2015-03-08T09:00:00.000Z", { formatString: "x".repeat(300) })).toBe(
      reference(Date.UTC(2015, 2, 8, 9), "x".repeat(300)),
    )
  })
})

describe("parseCanonical matches the previous regex fast path", () => {
  // the previous fast path: a regex, then Date-based range checks (toTimestamp)
  const FAST_ISO = /^(\d{4})-(\d\d)-(\d\d)(?:T(\d\d):(\d\d)(?::(\d\d)(?:\.(\d{3}))?)?(Z)?)?$/
  function utcDate(y: number, m: number, d: number, h = 0, min = 0, s = 0, ms = 0) {
    const date = new Date(Date.UTC(y, m, d, h, min, s, ms))
    if (y >= 0 && y < 100) date.setUTCFullYear(y, m, d)
    return date
  }
  function previous(input: string): number | undefined {
    const match = FAST_ISO.exec(input)
    if (!match) return undefined
    const [y, M, D, h, m, s, ms] = match.slice(1, 8).map((v) => Number(v ?? 0)) as number[]
    const nextDay = h === 24 && m === 0 && s === 0 && ms === 0
    if (M! < 1 || M! > 12 || D! < 1 || D! > utcDate(y!, M!, 0).getUTCDate()) return NaN
    if ((h! > 23 && !nextDay) || m! > 59 || s! > 59) return NaN
    return utcDate(y!, M! - 1, D!, nextDay ? 0 : h, m, s, ms).getTime() + (nextDay ? 864e5 : 0)
  }
  const rnd = random(7)
  const pad = (n: number, width: number) => String(n).padStart(width, "0")
  /** A canonical shape with fields around (and past) their ranges. */
  function canonical(): string {
    const y = rnd(4) === 0 ? rnd(120) : rnd(4) === 0 ? 1000 + rnd(9000) : 1890 + rnd(240)
    const [h, m, sec, ms] =
      rnd(8) === 0 ? [24, 0, 0, 0] : [rnd(4) ? rnd(24) : 24 + rnd(2), rnd(62), rnd(62), rnd(1000)]
    let s = `${pad(y, 4)}-${pad(rnd(14), 2)}-${pad(rnd(33), 2)}`
    const shape = rnd(4)
    if (shape > 0) s += `T${pad(h, 2)}:${pad(m, 2)}`
    if (shape > 1) s += `:${pad(sec, 2)}`
    if (shape > 2) s += `.${pad(ms, 3)}`
    if (shape > 0 && rnd(2)) s += "Z"
    return s
  }
  // (with an Arabic-Indic and a fullwidth zero: digits, but not ASCII ones)
  const CHARS = [..."-:TtZz .09a+/\n", "\u0660", "\uff10"]
  /** A canonical string with one character replaced, inserted or removed. */
  function nearMiss(): string {
    const s = canonical()
    const at = rnd(s.length + 1)
    const c = CHARS[rnd(CHARS.length)]!
    const edit = rnd(3)
    return edit === 0
      ? s.slice(0, at) + c + s.slice(at + 1)
      : edit === 1
        ? s.slice(0, at) + c + s.slice(at)
        : s.slice(0, at) + s.slice(at + 1)
  }

  it("for canonical strings, with out-of-range fields and years 0-99", () => {
    let valid = 0
    for (let i = 0; i < 40_000; i++) {
      const input = canonical()
      const expected = previous(input)
      expect(expected).not.toBeUndefined()
      expect([input, parseCanonical(input)]).toEqual([input, expected])
      expect(parseDate(input)).toBe(expected)
      if (!Number.isNaN(expected)) valid++
    }
    expect(valid).toBeGreaterThan(10_000)
  })

  it("for near misses (other strings go to the format list)", () => {
    for (let i = 0; i < 40_000; i++) {
      const input = nearMiss()
      expect([input, parseCanonical(input)]).toEqual([input, previous(input)])
    }
    for (const input of ["", "2020", "2020-01-05Z", "2020-01-05T10:2Z", "2020-01-05T10:20:30.1234"])
      expect(parseCanonical(input)).toBeUndefined()
  })

  it("leap years and month ends from year 0 on", () => {
    for (let y = 0; y < 10000; y++)
      for (const md of ["02-28", "02-29", "03-01", "12-31", "04-31"]) {
        const input = `${pad(y, 4)}-${md}`
        expect([input, parseCanonical(input)]).toEqual([input, previous(input)])
      }
  })
})
