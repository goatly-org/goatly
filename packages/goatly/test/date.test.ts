import { afterEach, describe, expect, it, vi } from "vitest"
import { formatDate, isDate, looksLikeADate, parseDate } from "../src/node/schema/date"

/**
 * Which values are dates (schema inference) and which date strings are valid must match Gatsby,
 * which uses moment.utc(value, ISO_8601_FORMAT, true). The formatted text itself comes from dayjs
 * and is not required to match moment's.
 */
describe("date inference parity with Gatsby looksLikeADate / isDate", () => {
  // Gatsby infers these as dates (shape check, no range validation)
  const dates = [
    "2020-01-05",
    "2020-01-05T10",
    "2020-01-05T10:20:30+01",
    "2020-13-01",
    "2020-01-32",
    "2020",
    "2020-07",
    "20200704",
    "2012-035",
    "2012-W05-1",
    "2020-01-05T25:00:00Z",
  ]
  const notDates = ["hello", "", "2020/01/05", "+002020-01-05", "-002020-01-05", "2020-01-05extra"]
  it.each(dates)("infers %s as a date", (v) => expect(looksLikeADate(v)).toBe(true))
  it.each(notDates)("does not infer %s as a date", (v) => expect(looksLikeADate(v)).toBe(false))
  it("isDate accepts valid Date objects and rejects numbers/invalid dates", () => {
    expect(isDate(new Date())).toBe(true)
    expect(isDate(new Date("nope"))).toBe(false)
    expect(isDate(1620000000000)).toBe(false)
    expect(isDate("2020-01-05")).toBe(true)
  })
})

describe("parseDate – Gatsby's strict ISO 8601 parse", () => {
  const utc = (iso: string) => Date.parse(iso)
  const valid: Array<[string, string]> = [
    ["2020", "2020-01-01T00:00:00Z"],
    ["2020-07", "2020-07-01T00:00:00Z"],
    ["20200704", "2020-07-04T00:00:00Z"],
    ["2020-01-05T10:20:30.123Z", "2020-01-05T10:20:30.123Z"],
    ["2020-01-05 10:20 +01:30", "2020-01-05T08:50:00Z"],
    ["2020-01-05T10:20:30.5", "2020-01-05T10:20:30.500Z"],
    ["2020-01-05T10:00+14:00", "2020-01-04T20:00:00Z"],
    ["2020-01-05T10:00-12:00", "2020-01-05T22:00:00Z"],
    ["2020-01-05T24:00", "2020-01-06T00:00:00Z"], // 24:00 is the start of the next day
    ["2012-035", "2012-02-04T00:00:00Z"], // ordinal date
    ["2012-W05-1", "2012-01-30T00:00:00Z"], // ISO week date
    ["2020W531", "2020-12-28T00:00:00Z"],
    ["2024-02-29", "2024-02-29T00:00:00Z"],
  ]
  it.each(valid)("parses %s", (input, iso) => expect(parseDate(input)).toBe(utc(iso)))

  const invalid = [
    "2020-13-45",
    "2020-00-10",
    "2023-02-29",
    "2020-01-05T24:01",
    "2020-01-05T10:60",
    "2020-01-05T10:00+14:01",
    "2020-01-05T10:00-12:01",
    "2020-01-05T10:00+00:60",
    "2021-W53-1",
    "2020-W01-8",
    "2021-366",
    "2020-000",
    "not-a-date",
    "2020-01-05T10:20:30.123Zx",
  ]
  it.each(invalid)("rejects %s", (input) => expect(parseDate(input)).toBeNaN())
})

describe("formatDate", () => {
  it("formats valid dates with dayjs", () => {
    expect(formatDate("2020-01-05T10:20:30.123Z", { formatString: "YYYY-MM-DD HH:mm:ss" })).toBe(
      "2020-01-05 10:20:30",
    )
    expect(formatDate("2012-W05-1", { formatString: "YYYY-MM-DD" })).toBe("2012-01-30")
    expect(formatDate(new Date("2020-03-15T10:20:30Z"), { formatString: "YYYY-MM-DD" })).toBe(
      "2020-03-15",
    )
    expect(formatDate(["2020-01-05", "2021-07-04"], { formatString: "YYYY" })).toEqual([
      "2020",
      "2021",
    ])
  })
  it("returns the raw value when no formatting args are given", () => {
    expect(formatDate("2020-03-15", {})).toBe("2020-03-15")
    expect(formatDate(new Date("2020-03-15T00:00:00Z"), {})).toBe("2020-03-15T00:00:00.000Z")
    expect(formatDate(null, { formatString: "YYYY" })).toBe(null)
  })
  it("does not throw on any moment token or invalid input", () => {
    // every token of moment's format grammar, which Gatsby documents for formatString
    const tokens =
      "M Mo MM MMM MMMM Q Qo D Do DD DDD DDDo DDDD d do dd ddd dddd e E w wo ww W Wo WW YY YYYY Y gg gggg GG GGGG N y yo A a H HH h hh k kk m mm s ss S SS SSS SSSS z zz zzz Z ZZ X x LT LTS L LL LLL LLLL l ll lll llll"
    for (const date of ["2020-03-15T14:05:09.123Z", "not-a-date", new Date("nope")])
      for (const locale of [undefined, "de", "ja", "ar"])
        expect(() => formatDate(date, { formatString: tokens, locale })).not.toThrow()
    expect(formatDate([new Date("nope")], {})).toEqual([null])
    expect(() => formatDate("not-a-date", { fromNow: true })).not.toThrow()
    expect(formatDate("not-a-date", { difference: "days" })).toBeNaN()
  })
  it("loads dayjs locales on demand and falls back to English", () => {
    expect(formatDate("2020-03-15", { formatString: "MMMM", locale: "de" })).toBe("März")
    expect(formatDate("2020-03-15", { formatString: "MMMM", locale: "pt-BR" })).toBe("março")
    expect(formatDate("2020-03-15", { formatString: "MMMM", locale: "qq-unknown" })).toBe("March")
  })
})

describe("formatDate – fromNow / difference (frozen now)", () => {
  afterEach(() => vi.useRealTimers())
  const ago = (days: number) =>
    new Date(Date.parse("2024-06-15T12:00:00.000Z") - days * 86400_000).toISOString()
  it("computes relative times and differences", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2024-06-15T12:00:00.000Z"))
    expect(formatDate(ago(1), { fromNow: true })).toBe("a day ago")
    expect(formatDate(ago(400), { fromNow: true, locale: "de" })).toBe("vor einem Jahr")
    expect(formatDate(ago(400), { difference: "days" })).toBe(400)
    expect(formatDate(ago(400), { difference: "months" })).toBe(13)
    expect(formatDate(ago(400), { difference: "years" })).toBe(1)
  })
})

describe("locale argument is sanitized (no path traversal / arbitrary require)", () => {
  // a malicious GraphQL `locale` arg must never reach locale file resolution; it falls back to en.
  const malicious = [
    "../../../../etc/passwd",
    "../" + "x".repeat(20),
    "en;rm -rf",
    "en/../../x",
    "zz$(whoami)",
    "de_DE/../../x",
    "x_..",
    "__proto__",
    "constructor",
  ]
  it.each(malicious)("rejects %s and formats in English", (locale) => {
    expect(formatDate("2020-03-15", { formatString: "MMMM", locale })).toBe("March")
  })
})
