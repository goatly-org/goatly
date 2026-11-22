import { type DateLocale, type LocaleDate, FORMATTING_TOKENS, utcDate } from "./date-locale"

/**
 * moment-compatible formatting of a UTC instant: format tokens, fromNow and diff. This is a port
 * of the parts of moment (the date library Gatsby uses) that `@dateformat` exposes, so queries
 * written for Gatsby render the same strings. Unlike moment, fromNow and diff compute calendar
 * months in UTC, not in the build machine's time zone, so the output does not depend on it.
 */

const LOCAL_FORMATTING_TOKENS = /(\[[^[]*\])|(\\)?(LTS|LT|LL?L?L?|l{1,4})/g

const isLeapYear = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0
const daysInYear = (y: number) => (isLeapYear(y) ? 366 : 365)
function daysInMonth(year: number, month: number): number {
  const modMonth = ((month % 12) + 12) % 12
  year += (month - modMonth) / 12
  return modMonth === 1 ? (isLeapYear(year) ? 29 : 28) : 31 - ((modMonth % 7) % 2)
}

function zeroFill(number: number, targetLength: number, forceSign = false): string {
  const abs = String(Math.abs(number))
  const sign = number >= 0 ? (forceSign ? "+" : "") : "-"
  return sign + "0".repeat(Math.max(0, targetLength - abs.length)) + abs
}

/** moment's absFloor: rounds toward zero, never returns -0. */
const absFloor = (n: number) => (n < 0 ? Math.ceil(n) || 0 : Math.floor(n))

// ---- weeks (moment's week-of-year helpers; dow = first weekday, doy = dow + 7 - Jan date) ------

function firstWeekOffset(year: number, dow: number, doy: number): number {
  const fwd = 7 + dow - doy
  const fwdlw = (7 + utcDate(year, 0, fwd).getUTCDay() - dow) % 7
  return -fwdlw + fwd - 1
}

function weeksInYear(year: number, dow: number, doy: number): number {
  return (
    (daysInYear(year) - firstWeekOffset(year, dow, doy) + firstWeekOffset(year + 1, dow, doy)) / 7
  )
}

function weekOfYear(year: number, dayOfYear: number, dow: number, doy: number) {
  const week = Math.floor((dayOfYear - firstWeekOffset(year, dow, doy) - 1) / 7) + 1
  if (week < 1) return { week: week + weeksInYear(year - 1, dow, doy), year: year - 1 }
  const weeks = weeksInYear(year, dow, doy)
  if (week > weeks) return { week: week - weeks, year: year + 1 }
  return { week, year }
}

/** Day of year of an ISO week date (week/weekday start at 1). */
export function dayOfYearFromWeeks(year: number, week: number, weekday: number) {
  const dow = 1
  const doy = 4
  const dayOfYear = 1 + 7 * (week - 1) + ((7 + weekday - dow) % 7) + firstWeekOffset(year, dow, doy)
  if (dayOfYear <= 0) return { year: year - 1, dayOfYear: daysInYear(year - 1) + dayOfYear }
  if (dayOfYear > daysInYear(year))
    return { year: year + 1, dayOfYear: dayOfYear - daysInYear(year) }
  return { year, dayOfYear }
}

export const isoWeeksInYear = (year: number) => weeksInYear(year, 1, 4)

// ---- the formatted date --------------------------------------------------------------------

/** A UTC instant with the getters moment's format tokens and locale functions use. */
class UtcMoment implements LocaleDate {
  private readonly d: Date
  constructor(
    readonly value: number,
    readonly locale: DateLocale,
  ) {
    this.d = new Date(value)
  }
  year() {
    return this.d.getUTCFullYear()
  }
  month() {
    return this.d.getUTCMonth()
  }
  date() {
    return this.d.getUTCDate()
  }
  day() {
    return this.d.getUTCDay()
  }
  hours() {
    return this.d.getUTCHours()
  }
  minutes() {
    return this.d.getUTCMinutes()
  }
  seconds() {
    return this.d.getUTCSeconds()
  }
  millisecond() {
    return this.d.getUTCMilliseconds()
  }
  dayOfYear() {
    const y = this.year()
    return (
      Math.round((utcDate(y, this.month(), this.date()).getTime() - utcDate(y).getTime()) / 864e5) +
      1
    )
  }
  weekday() {
    return (this.day() + 7 - this.locale._week.dow) % 7
  }
  isoWeekday() {
    return this.day() || 7
  }
  localeWeek() {
    return weekOfYear(this.year(), this.dayOfYear(), this.locale._week.dow, this.locale._week.doy)
  }
  isoWeek() {
    return weekOfYear(this.year(), this.dayOfYear(), 1, 4)
  }
  era() {
    const val = utcDate(this.year(), this.month(), this.date()).getTime()
    return this.locale
      .eras()
      .find((e) => (e.since <= val && val <= e.until) || (e.until <= val && val <= e.since))
  }
  eraYear() {
    const era = this.era()
    if (!era) return this.year()
    const dir = era.since <= era.until ? 1 : -1
    return (this.year() - new Date(era.since).getUTCFullYear()) * dir + era.offset
  }
}

type TokenFn = (m: UtcMoment, format: string) => string | number

const tokens: Record<string, TokenFn> = {}

/** moment's addFormatToken: a token, its zero-padded variant and its ordinal variant. */
function addToken(
  token: string | 0,
  padded: [string, number, boolean?] | 0,
  ordinal: string | 0,
  fn: TokenFn,
) {
  if (token) tokens[token] = fn
  if (padded) tokens[padded[0]] = (m, f) => zeroFill(Number(fn(m, f)), padded[1], padded[2])
  if (ordinal) tokens[ordinal] = (m, f) => m.locale.ordinal(fn(m, f), token || "")
}

addToken("M", ["MM", 2], "Mo", (m) => m.month() + 1)
addToken("MMM", 0, 0, (m, f) => m.locale.monthsShort(m, f))
addToken("MMMM", 0, 0, (m, f) => m.locale.months(m, f))
addToken("Q", 0, "Qo", (m) => Math.ceil((m.month() + 1) / 3))
addToken("D", ["DD", 2], "Do", (m) => m.date())
addToken("DDD", ["DDDD", 3], "DDDo", (m) => m.dayOfYear())
addToken("d", 0, "do", (m) => m.day())
addToken("dd", 0, 0, (m, f) => m.locale.weekdaysMin(m, f))
addToken("ddd", 0, 0, (m, f) => m.locale.weekdaysShort(m, f))
addToken("dddd", 0, 0, (m, f) => m.locale.weekdays(m, f))
addToken("e", 0, 0, (m) => m.weekday())
addToken("E", 0, 0, (m) => m.isoWeekday())
addToken("eHHmm", 0, 0, (m) => `${m.weekday()}${zeroFill(m.hours(), 2)}${zeroFill(m.minutes(), 2)}`)
addToken("w", ["ww", 2], "wo", (m) => m.localeWeek().week)
addToken("W", ["WW", 2], "Wo", (m) => m.isoWeek().week)
addToken("Y", 0, 0, (m) => (m.year() <= 9999 ? zeroFill(m.year(), 4) : `+${m.year()}`))
addToken(0, ["YY", 2], 0, (m) => m.year() % 100)
addToken(0, ["YYYY", 4], 0, (m) => m.year())
addToken(0, ["YYYYY", 5], 0, (m) => m.year())
addToken(0, ["YYYYYY", 6, true], 0, (m) => m.year())
addToken(0, ["gg", 2], 0, (m) => m.localeWeek().year % 100)
addToken(0, ["gggg", 4], 0, (m) => m.localeWeek().year)
addToken(0, ["ggggg", 5], 0, (m) => m.localeWeek().year)
addToken(0, ["GG", 2], 0, (m) => m.isoWeek().year % 100)
addToken(0, ["GGGG", 4], 0, (m) => m.isoWeek().year)
addToken(0, ["GGGGG", 5], 0, (m) => m.isoWeek().year)
addToken("N", 0, 0, (m) => m.era()?.abbr ?? "")
addToken("NN", 0, 0, (m) => m.era()?.abbr ?? "")
addToken("NNN", 0, 0, (m) => m.era()?.abbr ?? "")
addToken("NNNN", 0, 0, (m) => m.era()?.name ?? "")
addToken("NNNNN", 0, 0, (m) => m.era()?.narrow ?? "")
addToken("y", 0, "yo", (m) => m.eraYear())
addToken(0, ["yy", 2], 0, (m) => m.eraYear())
addToken(0, ["yyy", 3], 0, (m) => m.eraYear())
addToken(0, ["yyyy", 4], 0, (m) => m.eraYear())
addToken("A", 0, 0, (m) => m.locale.meridiem(m.hours(), m.minutes(), false))
addToken("a", 0, 0, (m) => m.locale.meridiem(m.hours(), m.minutes(), true))
const h12 = (m: UtcMoment) => m.hours() % 12 || 12
addToken("H", ["HH", 2], 0, (m) => m.hours())
addToken("h", ["hh", 2], 0, h12)
addToken("k", ["kk", 2], 0, (m) => m.hours() || 24)
addToken("hmm", 0, 0, (m) => `${h12(m)}${zeroFill(m.minutes(), 2)}`)
addToken("hmmss", 0, 0, (m) => `${h12(m)}${zeroFill(m.minutes(), 2)}${zeroFill(m.seconds(), 2)}`)
addToken("Hmm", 0, 0, (m) => `${m.hours()}${zeroFill(m.minutes(), 2)}`)
addToken("Hmmss", 0, 0, (m) => `${m.hours()}${zeroFill(m.minutes(), 2)}${zeroFill(m.seconds(), 2)}`)
addToken("m", ["mm", 2], 0, (m) => m.minutes())
addToken("s", ["ss", 2], 0, (m) => m.seconds())
addToken("S", 0, 0, (m) => Math.trunc(m.millisecond() / 100))
addToken(0, ["SS", 2], 0, (m) => Math.trunc(m.millisecond() / 10))
for (let n = 3; n <= 9; n++)
  addToken(0, ["S".repeat(n), n], 0, (m) => m.millisecond() * 10 ** (n - 3))
// dates are always displayed in UTC
addToken("z", 0, 0, () => "UTC")
addToken("zz", 0, 0, () => "Coordinated Universal Time")
addToken("Z", 0, 0, () => "+00:00")
addToken("ZZ", 0, 0, () => "+0000")
addToken("X", 0, 0, (m) => Math.floor(m.value / 1000))
addToken("x", 0, 0, (m) => m.value)

/** Replaces LT, LTS, L…LLLL and l…llll with the locale's formats (which may nest them). */
function expandFormat(format: string, locale: DateLocale): string {
  const replace = (input: string) => locale.longDateFormat(input) || input
  for (let i = 5; i >= 0; i--) {
    LOCAL_FORMATTING_TOKENS.lastIndex = 0
    if (!LOCAL_FORMATTING_TOKENS.test(format)) break
    format = format.replace(LOCAL_FORMATTING_TOKENS, replace)
  }
  return format
}

const compiled = new Map<string, Array<string | TokenFn>>()

function compile(format: string): Array<string | TokenFn> {
  let parts = compiled.get(format)
  if (!parts) {
    parts = (format.match(FORMATTING_TOKENS) ?? []).map(
      (token) =>
        tokens[token] ??
        // literal text: [escaped] or \e
        (/\[[\s\S]/.test(token) ? token.replace(/^\[|\]$/g, "") : token.replace(/\\/g, "")),
    )
    if (compiled.size >= 1000) compiled.clear()
    compiled.set(format, parts)
  }
  return parts
}

/** moment's format(): `value` is a UTC timestamp, NaN for an invalid date. */
export function format(value: number, formatString: string, locale: DateLocale): string {
  if (Number.isNaN(value)) return locale.postformat(locale.invalidDate())
  const m = new UtcMoment(value, locale)
  const expanded = expandFormat(formatString, locale)
  let output = ""
  for (const part of compile(expanded))
    output += typeof part === "string" ? part : part(m, expanded)
  return locale.postformat(output)
}

// ---- fromNow / diff --------------------------------------------------------------------------

/** Adds calendar months like moment (the day is clamped to the target month's length). */
function addMonths(value: number, months: number): number {
  const d = new Date(value)
  const month = d.getUTCMonth() + months
  const date = d.getUTCDate()
  d.setUTCMonth(month, date < 29 ? date : Math.min(date, daysInMonth(d.getUTCFullYear(), month)))
  return d.getTime()
}

/** moment's positiveMomentsDifference: whole months plus the remaining milliseconds. */
function positiveDifference(base: number, other: number) {
  const b = new Date(base)
  const o = new Date(other)
  let months = o.getUTCMonth() - b.getUTCMonth() + (o.getUTCFullYear() - b.getUTCFullYear()) * 12
  if (addMonths(base, months) > other) months--
  return { months, milliseconds: other - addMonths(base, months) }
}

const daysToMonths = (days: number) => (days * 4800) / 146097
const monthsToDays = (months: number) => (months * 146097) / 4800

/** moment's from(now): humanizes the time between now and `value` (relative-time thresholds included). */
export function fromNow(value: number, locale: DateLocale, now = Date.now()): string {
  if (Number.isNaN(value)) return locale.invalidDate()
  const isFuture = value > now
  const diff = isFuture ? positiveDifference(now, value) : positiveDifference(value, now)
  const days = Math.round(monthsToDays(diff.months))
  const ms = diff.milliseconds
  const seconds = Math.round(days * 86400 + ms / 1000)
  const minutes = Math.round(days * 1440 + ms / 6e4)
  const hours = Math.round(days * 24 + ms / 36e5)
  const asDays = Math.round(days + ms / 864e5)
  const asMonths = diff.months + daysToMonths(ms / 864e5)
  const months = Math.round(asMonths)
  const years = Math.round(asMonths / 12)
  const [key, number]: [string, number?] =
    seconds <= 44
      ? ["s", seconds]
      : seconds < 45
        ? ["ss", seconds]
        : minutes <= 1
          ? ["m"]
          : minutes < 45
            ? ["mm", minutes]
            : hours <= 1
              ? ["h"]
              : hours < 22
                ? ["hh", hours]
                : asDays <= 1
                  ? ["d"]
                  : asDays < 26
                    ? ["dd", asDays]
                    : months <= 1
                      ? ["M"]
                      : months < 11
                        ? ["MM", months]
                        : years <= 1
                          ? ["y"]
                          : ["yy", years]
  const output = locale.relativeTime(number || 1, false, key, isFuture)
  return locale.postformat(locale.pastFuture(isFuture ? 1 : -1, output))
}

const UNIT_ALIASES: Record<string, string> = {
  D: "date",
  dates: "date",
  date: "date",
  d: "day",
  days: "day",
  day: "day",
  e: "weekday",
  weekdays: "weekday",
  weekday: "weekday",
  E: "isoWeekday",
  isoweekdays: "isoWeekday",
  isoweekday: "isoWeekday",
  DDD: "dayOfYear",
  dayofyears: "dayOfYear",
  dayofyear: "dayOfYear",
  h: "hour",
  hours: "hour",
  hour: "hour",
  ms: "millisecond",
  milliseconds: "millisecond",
  millisecond: "millisecond",
  m: "minute",
  minutes: "minute",
  minute: "minute",
  M: "month",
  months: "month",
  month: "month",
  Q: "quarter",
  quarters: "quarter",
  quarter: "quarter",
  s: "second",
  seconds: "second",
  second: "second",
  gg: "weekYear",
  weekyears: "weekYear",
  weekyear: "weekYear",
  GG: "isoWeekYear",
  isoweekyears: "isoWeekYear",
  isoweekyear: "isoWeekYear",
  w: "week",
  weeks: "week",
  week: "week",
  W: "isoWeek",
  isoweeks: "isoWeek",
  isoweek: "isoWeek",
  y: "year",
  years: "year",
  year: "year",
}

/** moment's monthDiff: fractional months from `a` to `b`, negated. */
function monthDiff(a: number, b: number): number {
  const da = new Date(a)
  const db = new Date(b)
  if (da.getUTCDate() < db.getUTCDate()) return -monthDiff(b, a)
  const whole =
    (db.getUTCFullYear() - da.getUTCFullYear()) * 12 + (db.getUTCMonth() - da.getUTCMonth())
  const anchor = addMonths(a, whole)
  const adjust =
    b - anchor < 0
      ? (b - anchor) / (anchor - addMonths(a, whole - 1))
      : (b - anchor) / (addMonths(a, whole + 1) - anchor)
  return -(whole + adjust) || 0
}

/** moment().diff(value, unit): whole units from `value` to now; unknown units count milliseconds. */
export function diff(value: number, unit: string, now = Date.now()): number {
  if (Number.isNaN(value)) return NaN
  const alias = (u: string) => (Object.hasOwn(UNIT_ALIASES, u) ? UNIT_ALIASES[u] : undefined)
  const units = alias(unit) ?? alias(unit.toLowerCase())
  const delta = now - value
  switch (units) {
    case "year":
      return absFloor(monthDiff(now, value) / 12)
    case "month":
      return absFloor(monthDiff(now, value))
    case "quarter":
      return absFloor(monthDiff(now, value) / 3)
    case "second":
      return absFloor(delta / 1e3)
    case "minute":
      return absFloor(delta / 6e4)
    case "hour":
      return absFloor(delta / 36e5)
    case "day":
      return absFloor(delta / 864e5)
    case "week":
      return absFloor(delta / 6048e5)
    default:
      return absFloor(delta)
  }
}
