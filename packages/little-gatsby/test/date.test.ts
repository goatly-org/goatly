import { afterEach, describe, expect, it, vi } from "vitest"
import { formatDate, isDate, looksLikeADate, parseDate } from "../src/node/schema/date"

/**
 * The `@dateformat` extension is a Gatsby compat surface: `formatString` must follow moment's
 * tokens and `locale` must follow moment's locales. little-gatsby does not depend on moment; it
 * ports moment's formatter and vendors its locale data. These tables pin the output to moment
 * 2.31.0 (what Gatsby 5 uses); every expected value below is moment's own output.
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
  it.each(cases)("%s → %s (%s)", async (date, formatString, locale, expected) => {
    expect(await formatDate(date, { formatString, locale })).toBe(expected)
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
  it.each(cases)("%s → %s (%s)", async (date, formatString, locale, expected) => {
    expect(await formatDate(date, { formatString, locale })).toBe(expected)
  })
})

describe("formatDate – locale-specific rules", () => {
  const cases: Array<[string, string, string, string]> = [
    // months in the genitive when a day precedes them
    ["2020-03-15", "D MMMM", "ru", "15 марта"],
    ["2020-03-15", "MMMM", "ru", "март"],
    ["2020-03-15", "D MMMM", "el", "15 Μαρτίου"],
    ["2020-03-15", "MMMM", "el", "Μάρτιος"],
    ["2020-03-15", "D MMMM", "pl", "15 marca"],
    ["2020-03-15", "MMMM", "pl", "marzec"],
    // eras
    ["2019-05-01", "NNNN yo", "ja", "令和 元年"],
    ["2020-03-15", "N y NNNN", "en", "AD 2020 Anno Domini"],
    ["0000-06-01", "N y yo", "en", "BC 1 1st"],
    // locale formats, meridiems and native digits
    ["2020-03-15", "LLLL", "ja", "2020年3月15日 日曜日 00:00"],
    ["2020-03-15T14:05", "LT A a", "hi", "दोपहर २:०५ बजे दोपहर दोपहर"],
    // week numbering follows the locale's first day of week
    ["2020-12-31", "w W gggg GGGG", "en", "1 53 2021 2020"],
    ["2020-12-31", "w W gggg GGGG", "de", "53 53 2020 2020"],
    ["2021-01-03", "wo Wo [week] e E", "fr", "53e 53e week 6 7"],
    // ordinals
    ["2020-03-15", "[Ordinal] Do", "nl", "Ordinal 15de"],
    ["2020-03-08", "Do", "nl", "8ste"],
    ["2020-03-01", "Do", "fr", "1er"],
  ]
  it.each(cases)("%s → %s (%s)", async (date, formatString, locale, expected) => {
    expect(await formatDate(date, { formatString, locale })).toBe(expected)
  })
})

describe("formatDate – locale loading", () => {
  it("formats English synchronously and loads other locales once, on first use", async () => {
    expect(formatDate("2020-03-15", { formatString: "MMMM" })).toBe("March")
    expect(formatDate("2020-03-15", { formatString: "MMMM", locale: "en-US" })).toBe("March")
    expect(formatDate("2020-03-15", { formatString: "MMMM", locale: "qq-unknown" })).toBe("March")
    const first = [
      formatDate("2020-03-15", { formatString: "MMMM", locale: "sv" }),
      formatDate(["2020-01-05", "2021-07-04"], { formatString: "MMMM", locale: "sv_SE" }),
    ]
    expect(first[0]).toBeInstanceOf(Promise)
    expect(await Promise.all(first)).toEqual(["mars", ["januari", "juli"]])
    expect(formatDate("2020-03-15", { formatString: "MMMM", locale: "sv" })).toBe("mars")
  })
  it("does not load a locale when there is nothing to format", () => {
    expect(formatDate(new Date("2020-03-15T00:00:00Z"), { locale: "ka" })).toBe(
      "2020-03-15T00:00:00.000Z",
    )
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
  it("reads 24:00 as the start of the next day and applies offsets", () => {
    expect(formatDate("2020-01-05T24:00", { formatString: "YYYY-MM-DD HH:mm" })).toBe(
      "2020-01-06 00:00",
    )
    expect(formatDate("2020-01-05T10:00+14:00", { formatString: "YYYY-MM-DD HH:mm" })).toBe(
      "2020-01-04 20:00",
    )
    expect(formatDate("2020-01-05T10:20:30.5", { formatString: "SSS" })).toBe("500")
  })
  it("rejects offsets beyond +14:00 / -12:00 and minutes over 59, like moment 2.31", () => {
    for (const offset of ["+14:01", "-12:01", "+00:60", "+99:99"])
      expect(formatDate(`2020-01-05T10:00${offset}`, { formatString: "YYYY" })).toBe("Invalid date")
    expect(parseDate("2020-01-05T10:00-12:00")).toBe(Date.parse("2020-01-05T22:00:00Z"))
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
  it("fromNow matches moment", async () => {
    freeze()
    expect(formatDate(ago(1), { fromNow: true })).toBe("a day ago")
    expect(formatDate(ago(46), { fromNow: true })).toBe("2 months ago")
    expect(await formatDate(ago(400), { fromNow: true, locale: "de" })).toBe("vor einem Jahr")
  })
  it("does not depend on the build machine's time zone", () => {
    freeze()
    const tz = process.env.TZ
    const results = () =>
      ["2024-03-31T23:30:00Z", "2024-01-31", "2023-10-29T01:30:00Z"].flatMap((d) => [
        formatDate(d, { fromNow: true }),
        formatDate(d, { difference: "months" }),
        formatDate(d, { difference: "days" }),
      ])
    try {
      process.env.TZ = "UTC"
      const utc = results()
      for (const zone of ["America/Los_Angeles", "Pacific/Kiritimati", "Europe/Berlin"]) {
        process.env.TZ = zone
        expect(results()).toEqual(utc)
      }
    } finally {
      if (tz === undefined) delete process.env.TZ
      else process.env.TZ = tz
    }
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
    // English is built in, so the result is synchronous (no locale module was looked up)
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
