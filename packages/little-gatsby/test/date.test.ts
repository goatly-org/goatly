import { afterEach, describe, expect, it, vi } from "vitest"
import { formatDate, isDate, looksLikeADate } from "../src/node/schema/date"

/**
 * The `@dateformat` extension is a Gatsby compat surface: `formatString` must follow moment's
 * tokens and `locale` must follow moment's locales. These tables pin little-gatsby's output to
 * moment 2.31.0 (what Gatsby 5 uses); every expected value below is moment's own output.
 */
describe("formatDate – moment token parity", () => {
  // tokens that the previous dayjs implementation got wrong or threw on, plus common ones
  const cases: Array<[string, string, string, string]> = [
    ["2020-01-05", "Mo", "en", "1st"],
    ["2020-01-05", "Do", "en", "5th"],
    ["2020-01-05", "DDD", "en", "5"],
    ["2020-01-05", "DDDD", "en", "005"],
    ["2020-01-05", "Qo", "en", "1st"],
    ["2020-01-05", "w", "en", "2"],
    ["2020-01-05", "wo", "en", "2nd"],
    ["2020-01-05", "W", "en", "1"],
    ["2020-01-05", "Wo", "en", "1st"],
    ["2020-01-05", "GGGG", "en", "2020"],
    ["2020-01-05", "gggg", "en", "2020"],
    ["2020-01-05", "zz", "en", "Coordinated Universal Time"],
    ["2020-03-15", "LLLL", "en", "Sunday, March 15, 2020 12:00 AM"],
    ["2024-02-29", "MMMM Do", "en", "February 29th"],
    ["2020-01-05T10:20:30.123Z", "YYYY-MM-DD HH:mm:ss", "en", "2020-01-05 10:20:30"],
  ]
  it.each(cases)("%s → %s (%s)", (date, formatString, locale, expected) => {
    expect(formatDate(date, { formatString, locale })).toBe(expected)
  })
})

describe("formatDate – locale parity", () => {
  const cases: Array<[string, string, string, string]> = [
    ["2020-03-15", "MMMM", "de", "März"],
    ["2020-03-15", "MMMM", "de-DE", "März"], // locale variant falls back de-DE → de (was English)
    ["2020-03-15", "MMMM", "fr", "mars"],
    ["2020-03-15", "MMM", "pt-br", "mar"],
    ["2020-03-15", "YYYY", "ar", "٢٠٢٠"], // native digits
    ["2020-03-15", "D", "hi", "१५"],
    ["2020-03-15", "dddd", "ja", "日曜日"],
    ["2020-03-15", "LLL", "de", "15. März 2020 00:00"],
    // POSIX-style names and pseudo locales, which moment normalizes ("_" -> "-")
    ["2020-03-15", "MMMM", "de_DE", "März"],
    ["2020-03-15", "MMM", "pt_BR", "mar"],
    ["2020-03-15", "MMMM", "zh_CN", "三月"],
    ["2020-03-15", "MMMM", "x-pseudo", "~Márc~h"],
  ]
  it.each(cases)("%s → %s (%s)", (date, formatString, locale, expected) => {
    expect(formatDate(date, { formatString, locale })).toBe(expected)
  })
})

describe("formatDate – parsing edge cases (Gatsby strict ISO 8601)", () => {
  it("parses ISO ordinal dates", () => {
    expect(formatDate("2012-035", { formatString: "MMMM DD, YYYY" })).toBe("February 04, 2012")
  })
  it("parses ISO week dates", () => {
    expect(formatDate("2012-W05-1", { formatString: "GGGG-[W]WW-E" })).toBe("2012-W05-1")
  })
  it("returns 'Invalid date' for out-of-range values (not the raw string)", () => {
    expect(formatDate("2020-13-45", { formatString: "MMMM" })).toBe("Invalid date")
  })
  it("returns 'Invalid date' for unparseable input", () => {
    expect(formatDate("not-a-date", { formatString: "YYYY" })).toBe("Invalid date")
  })
  it("formats Date objects and maps arrays", () => {
    expect(
      formatDate(new Date("2020-03-15T10:20:30.500Z"), { formatString: "MMMM DD, YYYY" }),
    ).toBe("March 15, 2020")
    expect(formatDate(["2020-01-05", "2021-07-04"], { formatString: "YYYY" })).toEqual([
      "2020",
      "2021",
    ])
  })
  it("returns the raw value when no formatting args are given", () => {
    expect(formatDate("2020-03-15", {})).toBe("2020-03-15")
    expect(formatDate(null, { formatString: "YYYY" })).toBe(null)
  })
})

describe("formatDate – fromNow / difference (frozen now)", () => {
  afterEach(() => vi.useRealTimers())
  function freeze() {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2024-06-15T12:00:00.000Z"))
  }
  const ago = (days: number) =>
    new Date(Date.parse("2024-06-15T12:00:00.000Z") - days * 86400_000).toISOString()
  it("fromNow matches moment", () => {
    freeze()
    expect(formatDate(ago(1), { fromNow: true })).toBe("a day ago")
    expect(formatDate(ago(46), { fromNow: true })).toBe("2 months ago")
    expect(formatDate(ago(400), { fromNow: true, locale: "de" })).toBe("vor einem Jahr")
  })
  it("difference matches moment", () => {
    freeze()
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
  ]
  it.each(malicious)("rejects %s and formats in English", (locale) => {
    expect(formatDate("2020-03-15", { formatString: "MMMM", locale })).toBe("March")
  })
})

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
