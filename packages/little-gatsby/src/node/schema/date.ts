import { createRequire } from "node:module"
import dayjs from "dayjs"
import advancedFormat from "dayjs/plugin/advancedFormat.js"
import isoWeek from "dayjs/plugin/isoWeek.js"
import localizedFormat from "dayjs/plugin/localizedFormat.js"
import relativeTime from "dayjs/plugin/relativeTime.js"
import timezone from "dayjs/plugin/timezone.js"
import utc from "dayjs/plugin/utc.js"
import weekOfYear from "dayjs/plugin/weekOfYear.js"
import weekYear from "dayjs/plugin/weekYear.js"
import { GraphQLScalarType, Kind } from "../gql"

dayjs.extend(utc)
dayjs.extend(advancedFormat)
dayjs.extend(localizedFormat)
dayjs.extend(relativeTime)
// advancedFormat's w/W/gggg/GGGG and z/zzz tokens throw without these
dayjs.extend(weekOfYear)
dayjs.extend(isoWeek)
dayjs.extend(weekYear)
dayjs.extend(timezone)

// Gatsby's exact ISO 8601 format list (gatsby 5.16 schema/types/date.ts). Gatsby parses dates
// with moment, strictly against this list. parseDate below accepts exactly the same strings, so
// little-gatsby infers Date fields and tells valid from invalid dates exactly like Gatsby.
const ISO_8601_FORMAT = [
  "YYYY",
  "YYYY-MM",
  "YYYY-MM-DD",
  "YYYYMMDD",
  // Local Time
  "YYYY-MM-DDTHH",
  "YYYY-MM-DDTHH:mm",
  "YYYY-MM-DDTHHmm",
  "YYYY-MM-DDTHH:mm:ss",
  "YYYY-MM-DDTHHmmss",
  "YYYY-MM-DDTHH:mm:ss.SSS",
  "YYYY-MM-DDTHHmmss.SSS",
  "YYYY-MM-DDTHH:mm:ss.SSSSSS",
  "YYYY-MM-DDTHHmmss.SSSSSS",
  // Local Time (Omit T)
  "YYYY-MM-DD HH",
  "YYYY-MM-DD HH:mm",
  "YYYY-MM-DD HHmm",
  "YYYY-MM-DD HH:mm:ss",
  "YYYY-MM-DD HHmmss",
  "YYYY-MM-DD HH:mm:ss.SSS",
  "YYYY-MM-DD HHmmss.SSS",
  "YYYY-MM-DD HH:mm:ss.SSSSSS",
  "YYYY-MM-DD HHmmss.SSSSSS",
  // Coordinated Universal Time (UTC)
  "YYYY-MM-DDTHHZ",
  "YYYY-MM-DDTHH:mmZ",
  "YYYY-MM-DDTHHmmZ",
  "YYYY-MM-DDTHH:mm:ssZ",
  "YYYY-MM-DDTHHmmssZ",
  "YYYY-MM-DDTHH:mm:ss.SSSZ",
  "YYYY-MM-DDTHHmmss.SSSZ",
  "YYYY-MM-DDTHH:mm:ss.SSSSSSZ",
  "YYYY-MM-DDTHHmmss.SSSSSSZ",
  // Coordinated Universal Time (UTC) (Omit T)
  "YYYY-MM-DD HHZ",
  "YYYY-MM-DD HH:mmZ",
  "YYYY-MM-DD HHmmZ",
  "YYYY-MM-DD HH:mm:ssZ",
  "YYYY-MM-DD HHmmssZ",
  "YYYY-MM-DD HH:mm:ss.SSSZ",
  "YYYY-MM-DD HHmmss.SSSZ",
  "YYYY-MM-DD HH:mm:ss.SSSSSSZ",
  "YYYY-MM-DD HHmmss.SSSSSSZ",
  // Coordinated Universal Time (UTC) (Omit T, Extra Space before Z)
  "YYYY-MM-DD HH Z",
  "YYYY-MM-DD HH:mm Z",
  "YYYY-MM-DD HHmm Z",
  "YYYY-MM-DD HH:mm:ss Z",
  "YYYY-MM-DD HHmmss Z",
  "YYYY-MM-DD HH:mm:ss.SSS Z",
  "YYYY-MM-DD HHmmss.SSS Z",
  "YYYY-MM-DD HH:mm:ss.SSSSSS Z",
  "YYYY-MM-DD HHmmss.SSSSSS Z",
  "YYYY-[W]WW",
  "YYYY[W]WW",
  "YYYY-[W]WW-E",
  "YYYY[W]WWE",
  "YYYY-DDDD",
  "YYYYDDDD",
]

// ---- date inference (verbatim from gatsby 5.16 schema/types/date.ts) --------------------------
// looksLikeADate is a cheap shape check; it decides whether a string field becomes a Date in the
// schema. It deliberately does not validate ranges (e.g. 2020-13-01 is "date-shaped"); real
// validity is only enforced when the value is later formatted.
const momentFormattingTokens =
  /(\[[^[]*\])|(\\)?([Hh]mm(ss)?|Mo|MM?M?M?|Do|DDDo|DD?D?D?|ddd?d?|do?|w[o|w]?|W[o|W]?|Qo?|YYYYYY|YYYYY|YYYY|YY|gg(ggg?)?|GG(GGG?)?|e|E|a|A|hh?|HH?|kk?|mm?|ss?|S{1,9}|x|X|zz?|ZZ?|.)/g
const momentFormattingRegexes: Record<string, string> = {
  YYYY: "\\d{4}",
  MM: "\\d{2}",
  DD: "\\d{2}",
  DDDD: "\\d{4}",
  HH: "\\d{2}",
  mm: "\\d{2}",
  ss: "\\d{2}",
  SSS: "\\d{3}",
  SSSSSS: "\\d{6}",
  E: "\\d",
  W: "\\d",
  WW: "\\d{2}",
  "[W]": "W",
  ".": "\\.",
  Z: "(Z|[+-]\\d\\d(?::?\\d\\d)?)",
}
const ISO_8601_FORMAT_AS_REGEX = ISO_8601_FORMAT.map((format) => {
  const matchedFormat = format.match(momentFormattingTokens)
  if (matchedFormat === null) return ""
  return [...matchedFormat].map((token) => momentFormattingRegexes[token] ?? token).join("")
}).join("|")
// a string shorter or longer than every format cannot be valid
const ISO_8601_FORMAT_LENGTHS = [
  ...new Set(
    ISO_8601_FORMAT.reduce<number[]>((acc, val) => {
      if (!val.endsWith("Z")) return acc.concat(val.length)
      // account for the +01 and +01:00 offset suffixes
      return acc.concat([val.length, val.length + 3, val.length + 5])
    }, []),
  ),
]
const quickDateValidateRegex = new RegExp(`^(${ISO_8601_FORMAT_AS_REGEX})$`)
const looksLikeDateStartRegex = /^\d{4}/
const looksLikeDateEndRegex = /(\d|Z)$/

/** Gatsby's `isDate`: a strict parse against the ISO 8601 list (numbers are never dates). */
function strictIsDate(value: unknown): boolean {
  return typeof value !== "number" && !Number.isNaN(parseDate(String(value)))
}

/** Gatsby's `looksLikeADate`: a shape check (not a strict validity check) used for inference. */
export function looksLikeADate(value?: string): boolean {
  if (
    !value ||
    (value.length && !ISO_8601_FORMAT_LENGTHS.includes(value.length)) ||
    !looksLikeDateStartRegex.test(value) ||
    !looksLikeDateEndRegex.test(value)
  )
    return false
  if (typeof value === "string" && quickDateValidateRegex.test(value)) return true
  return strictIsDate(value)
}

/**
 * Whether a value should be inferred as a Date. Matches Gatsby, whose inference uses
 * `looksLikeADate` (a shape check); Date objects are accepted when they hold a valid time.
 */
export function isDate(value: unknown): boolean {
  if (value instanceof Date) return !Number.isNaN(value.getTime())
  return looksLikeADate(value as string | undefined)
}

// ---- parsing -------------------------------------------------------------------------------
// Equivalent to Gatsby's moment.utc(value, ISO_8601_FORMAT, true): the first format of the list
// that matches the whole string (with moment's strict token rules) wins, and out-of-range values
// (month 13, Feb 30, ISO week 54, offsets beyond +14:00/-12:00, …) are invalid. 24:00:00 is the
// start of the next day.

interface ParseState {
  /** year, month (0-11), date, hour, minute, second, millisecond */
  a: Array<number | undefined>
  week?: number
  weekday?: number
  dayOfYear?: number
  /** offset in minutes, NaN when out of range */
  tzm?: number
}

const int = (s: string) => Math.trunc(Number(s)) || 0
const parseMs = (s: string) => Math.trunc(Number(`0.${s}`) * 1000)

function offsetMinutes(s: string): number {
  const parts = s.match(/([+-]|\d\d)/g)
  if (!parts) return 0 // "Z"
  const extra = int(parts[2] ?? "0")
  const minutes = Number(parts[1]) * 60 + extra
  if (extra > 59 || minutes > (parts[0] === "+" ? 14 : 12) * 60) return NaN
  return minutes === 0 ? 0 : parts[0] === "+" ? minutes : -minutes
}

// What each token of ISO_8601_FORMAT matches in moment's strict mode, and where it goes.
const PARSE_TOKENS: Record<string, [RegExp, (input: string, state: ParseState) => void]> = {
  YYYY: [/\d{4}/y, (s, st) => void (st.a[0] = int(s))],
  MM: [/\d\d/y, (s, st) => void (st.a[1] = int(s) - 1)],
  DD: [/\d\d/y, (s, st) => void (st.a[2] = int(s))],
  HH: [/\d\d/y, (s, st) => void (st.a[3] = int(s))],
  mm: [/\d\d/y, (s, st) => void (st.a[4] = int(s))],
  ss: [/\d\d/y, (s, st) => void (st.a[5] = int(s))],
  SSS: [/\d{3}/y, (s, st) => void (st.a[6] = parseMs(s))],
  SSSSSS: [/\d+/y, (s, st) => void (st.a[6] = parseMs(s))],
  Z: [/Z|[+-]\d\d(?::?\d\d)?/iy, (s, st) => void (st.tzm = offsetMinutes(s))],
  WW: [/\d\d/y, (s, st) => void (st.week = int(s))],
  E: [/\d\d?/y, (s, st) => void (st.weekday = int(s))],
  DDDD: [/\d{3}/y, (s, st) => void (st.dayOfYear = int(s))],
}

type Step = string | (typeof PARSE_TOKENS)[string]
const COMPILED_FORMATS: Step[][] = ISO_8601_FORMAT.map((fmt) =>
  (fmt.match(/\[[^\]]*\]|YYYY|SSSSSS|SSS|DDDD|MM|DD|HH|mm|ss|WW|E|Z|./g) ?? []).map((token) =>
    Object.hasOwn(PARSE_TOKENS, token)
      ? PARSE_TOKENS[token]!
      : token.startsWith("[")
        ? token.slice(1, -1)
        : token,
  ),
)

/** Matches `input` against one format; every character must be consumed. */
function matchFormat(input: string, steps: Step[]): ParseState | undefined {
  const state: ParseState = { a: [] }
  let pos = 0
  for (const step of steps) {
    if (typeof step === "string") {
      if (!input.startsWith(step, pos)) return undefined
      pos += step.length
      continue
    }
    const [re, set] = step
    re.lastIndex = pos
    const m = re.exec(input)
    if (!m) return undefined
    set(m[0], state)
    pos += m[0].length
  }
  return pos === input.length ? state : undefined
}

/** Date.UTC, but years 0-99 stay years 0-99 instead of becoming 1900-1999. */
function utcDate(y: number, m = 0, d = 1, h = 0, min = 0, s = 0, ms = 0): Date {
  const date = new Date(Date.UTC(y, m, d, h, min, s, ms))
  if (y >= 0 && y < 100) date.setUTCFullYear(y, m, d)
  return date
}

const daysInMonth = (y: number, m: number) => utcDate(y, m + 1, 0).getUTCDate()

/** The UTC timestamp of the parsed fields, or NaN when one of them is out of range. */
function toTimestamp({ a, week, weekday, dayOfYear, tzm }: ParseState): number {
  if (Number.isNaN(tzm)) return NaN
  if (week != null || weekday != null) {
    // ISO week date: YYYY is the ISO week year, whose week 1 contains January 4th
    const year = a[0]!
    const jan4 = utcDate(year, 0, 4)
    const week1 = jan4.getTime() - ((jan4.getUTCDay() + 6) % 7) * 864e5
    const weeks = (utcDate(year + 1, 0, 4).getTime() - week1) / 6048e5 >= 53 ? 53 : 52
    if (week! < 1 || week! > weeks || (weekday != null && (weekday < 1 || weekday > 7))) return NaN
    const date = new Date(week1 + ((week! - 1) * 7 + (weekday ?? 1) - 1) * 864e5)
    a = [date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()]
  } else if (dayOfYear != null) {
    if (dayOfYear < 1 || dayOfYear > (daysInMonth(a[0]!, 1) === 29 ? 366 : 365)) return NaN
    const date = utcDate(a[0]!, 0, dayOfYear)
    a = [date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()]
  }
  const [y, M = 0, D = 1, h = 0, m = 0, s = 0, ms = 0] = a as number[]
  const nextDay = h === 24 && m === 0 && s === 0 && ms === 0
  if (M < 0 || M > 11 || D < 1 || D > daysInMonth(y, M) || (h > 23 && !nextDay) || m > 59 || s > 59)
    return NaN
  return (
    utcDate(y, M, D, nextDay ? 0 : h, m, s, ms).getTime() -
    (tzm ?? 0) * 60_000 +
    (nextDay ? 864e5 : 0)
  )
}

/** The number in input[from, from + length), -1 unless those are all ASCII digits. */
function digits(input: string, from: number, length: number): number {
  let n = 0
  for (let i = from; i < from + length; i++) {
    const c = input.charCodeAt(i) - 48
    if (!(c >= 0 && c <= 9)) return -1
    n = n * 10 + c
  }
  return n
}

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]

/**
 * Days since 1970-01-01 of a proleptic Gregorian date (month 1-12), like Date.UTC but for every
 * year from 0 on and without its cost (Howard Hinnant's days_from_civil).
 */
function daysFromCivil(y: number, M: number, D: number): number {
  const year = M <= 2 ? y - 1 : y
  const era = Math.floor(year / 400)
  const yearOfEra = year - era * 400
  const dayOfYear = Math.floor((153 * (M > 2 ? M - 3 : M + 9) + 2) / 5) + D - 1
  const dayOfEra =
    yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear
  return era * 146097 + dayOfEra - 719468
}

/**
 * @internal (exported for tests) The canonical shapes (YYYY-MM-DD, …THH:mm, …:ss, ….SSS, the
 * times optionally with Z) skip the format list: their timestamp (NaN when out of range, like
 * toTimestamp), undefined for any other string. Reads the characters, no regex or Date objects:
 * every formatted date string comes through here.
 */
export function parseCanonical(input: string): number | undefined {
  let end = input.length
  if (end > 16 && input.charCodeAt(end - 1) === 90 /* Z */) end--
  if (end !== 10 && end !== 16 && end !== 19 && end !== 23) return undefined
  if (input.charCodeAt(4) !== 45 /* - */ || input.charCodeAt(7) !== 45) return undefined
  const y = digits(input, 0, 4)
  const M = digits(input, 5, 2)
  const D = digits(input, 8, 2)
  let h = 0
  let m = 0
  let s = 0
  let ms = 0
  if (end > 10) {
    if (input.charCodeAt(10) !== 84 /* T */ || input.charCodeAt(13) !== 58 /* : */) return undefined
    h = digits(input, 11, 2)
    m = digits(input, 14, 2)
    if (end > 16) {
      if (input.charCodeAt(16) !== 58) return undefined
      s = digits(input, 17, 2)
      if (end > 19) {
        if (input.charCodeAt(19) !== 46 /* . */) return undefined
        ms = digits(input, 20, 3)
      }
    }
  }
  if ((y | M | D | h | m | s | ms) < 0) return undefined
  // toTimestamp's checks, with the month lengths of the proleptic Gregorian calendar
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0)
  const nextDay = h === 24 && m === 0 && s === 0 && ms === 0
  if (M < 1 || M > 12 || D < 1 || D > (M === 2 && leap ? 29 : DAYS_IN_MONTH[M - 1]!)) return NaN
  if ((h > 23 && !nextDay) || m > 59 || s > 59) return NaN
  // (24:00 is the start of the next day)
  return daysFromCivil(y, M, D) * 864e5 + ((h * 60 + m) * 60 + s) * 1000 + ms
}

/** UTC timestamp of a Gatsby-valid ISO 8601 date string, NaN when it is not one. */
export function parseDate(input: string): number {
  const canonical = parseCanonical(input)
  if (canonical !== undefined) return canonical
  for (const steps of COMPILED_FORMATS) {
    const state = matchFormat(input, steps)
    if (state) {
      const time = toTimestamp(state)
      if (!Number.isNaN(time)) return time
    }
  }
  return NaN
}

// ---- formatting ----------------------------------------------------------------------------

const require = createRequire(import.meta.url)
const DAYJS_LOCALES = new Set<string>(
  (require("dayjs/locale.json") as Array<{ key: string }>).map((l) => l.key),
)

/**
 * The dayjs locale for a `locale` argument; English when dayjs has no such locale. Only names
 * from dayjs' own locale list are loaded, so the argument can never reach an arbitrary file.
 */
function resolveLocale(locale: string | undefined): string {
  const name = typeof locale === "string" ? locale.toLowerCase() : "en"
  if (!DAYJS_LOCALES.has(name)) return "en"
  if (!dayjs.Ls[name]) require(`dayjs/locale/${name}.js`)
  return name
}

/** the dayjs locale `@dateformat` formats with for a `locale` argument (English: "en") */
export const dateFormatLocale = (locale: string | undefined) => resolveLocale(locale)

export interface DateFormatArgs {
  formatString?: string
  fromNow?: boolean
  difference?: string
  locale?: string
}

// ---- compiled English formats ----------------------------------------------------------------
// dayjs formats in three regex passes, each over the previous pass' output: localizedFormat
// expands L…/l…, advancedFormat replaces its tokens (Q, Do, w, …) with their values, the core
// format replaces the rest. That costs microseconds a call. In English, for a given format string,
// only the date fields differ between calls, so the passes run once per format string, with a
// placeholder for each value advancedFormat inserts, into a list of literals and field getters.
// A placeholder has the shape of the real text for the core pass: numbers contain no token letter
// and no bracket, ordinals are "[<number><suffix>]", which is bracketed text whatever surrounds it.
// Years outside 1000-9999 (padded or signed by dayjs), invalid dates, other locales and z/zzz (the
// process' time zone name) take the dayjs path.

const EN = dayjs.Ls.en!
const EN_FORMATS = EN.formats as Record<string, string>
const MONTHS = EN.months!
const WEEKDAYS = EN.weekdays!
// English has no short names: dayjs cuts the long ones
const MONTHS_SHORT = MONTHS.map((name) => name.slice(0, 3))
const WEEKDAYS_SHORT = WEEKDAYS.map((name) => name.slice(0, 3))
const WEEKDAYS_MIN = WEEKDAYS.map((name) => name.slice(0, 2))
// English ordinals are bracketed ("[1st]"), the text inside, for days and weeks (1-53)
const ORDINALS = Array.from({ length: 54 }, (_, n) => String(EN.ordinal!(n)).slice(1, -1))
const TWO_DIGITS = Array.from({ length: 100 }, (_, n) => String(n).padStart(2, "0"))
const pad3 = (n: number) => (n < 10 ? "00" : n < 100 ? "0" : "") + n

// dayjs' regexes of the three passes (localizedFormat, advancedFormat, the core format)
const LOCALIZED = /(\[[^\]]+])|(LTS?|l{1,4}|L{1,4})/g
const ADVANCED = /\[([^\]]+)]|Q|wo|ww|w|WW|W|zzz|z|gggg|GGGG|Do|X|x|k{1,2}|S/g
const CORE = /\[([^\]]+)]|YYYY|YY|M{1,4}|D{1,2}|d{1,4}|H{1,2}|h{1,2}|a|A|m{1,2}|s{1,2}|Z{1,2}|SSS/g
/** The placeholder of an inserted value (formats that contain it take the dayjs path). */
const FIELD = "\0"
const MIN_TIME = Date.UTC(1000, 0, 1)
const MAX_TIME = Date.UTC(10000, 0, 1)

// UTC fields of the timestamp being formatted (set by runFormat, read by the getters)
const f = { time: 0, days: 0, y: 0, M: 0, D: 0, W: 0, H: 0, m: 0, s: 0, ms: 0 }

const weekdayOf = (days: number) => (((days + 4) % 7) + 7) % 7
const yearOf = (days: number) => new Date(days * 864e5).getUTCFullYear()

/** weekOfYear in English (weeks start on Sunday, the one with January 1st is week 1). */
function weekNumber(): number {
  if (f.M === 11 && f.D > 25 && Date.UTC(f.y + 1, 0, 1) < (f.days - f.W + 7) * 864e5 - 1) return 1
  const jan1 = Date.UTC(f.y, 0, 1)
  const firstSunday = jan1 - weekdayOf(jan1 / 864e5) * 864e5
  return Math.ceil((f.time - (firstSunday - 1)) / 6048e5)
}

/** The days since 1970 of the Thursday of the ISO week (Monday to Sunday). */
const isoThursday = () => f.days + 4 - (f.W || 7)

function isoWeekNumber(): number {
  const thursday = isoThursday()
  const jan1 = Date.UTC(yearOf(thursday), 0, 1) / 864e5
  const jan1Weekday = weekdayOf(jan1) || 7
  const firstThursday = jan1 + 4 - jan1Weekday + (jan1Weekday > 4 ? 7 : 0)
  return (thursday - firstThursday) / 7 + 1
}

type Getter = () => string | number

const ADVANCED_FIELDS = new Map<string, Getter>([
  ["Q", () => Math.ceil((f.M + 1) / 3)],
  ["Do", () => ORDINALS[f.D]!],
  [
    "gggg",
    () => {
      const w = weekNumber()
      return w === 1 && f.M === 11 ? f.y + 1 : f.M === 0 && w >= 52 ? f.y - 1 : f.y
    },
  ],
  ["GGGG", () => yearOf(isoThursday())],
  ["wo", () => ORDINALS[weekNumber()]!],
  ["w", weekNumber],
  ["ww", () => TWO_DIGITS[weekNumber()]!],
  ["W", isoWeekNumber],
  ["WW", () => TWO_DIGITS[isoWeekNumber()]!],
  ["k", () => f.H || 24],
  ["kk", () => TWO_DIGITS[f.H || 24]!],
  ["X", () => Math.floor(f.time / 1000)],
  ["x", () => f.time],
])

// strings are the same for every UTC date
const CORE_FIELDS = new Map<string, Getter | string>([
  ["YY", () => TWO_DIGITS[f.y % 100]!],
  ["YYYY", () => f.y],
  ["M", () => f.M + 1],
  ["MM", () => TWO_DIGITS[f.M + 1]!],
  ["MMM", () => MONTHS_SHORT[f.M]!],
  ["MMMM", () => MONTHS[f.M]!],
  ["D", () => f.D],
  ["DD", () => TWO_DIGITS[f.D]!],
  ["d", () => f.W],
  ["dd", () => WEEKDAYS_MIN[f.W]!],
  ["ddd", () => WEEKDAYS_SHORT[f.W]!],
  ["dddd", () => WEEKDAYS[f.W]!],
  ["H", () => f.H],
  ["HH", () => TWO_DIGITS[f.H]!],
  ["h", () => f.H % 12 || 12],
  ["hh", () => TWO_DIGITS[f.H % 12 || 12]!],
  ["a", () => (f.H < 12 ? "am" : "pm")],
  ["A", () => (f.H < 12 ? "AM" : "PM")],
  ["m", () => f.m],
  ["mm", () => TWO_DIGITS[f.m]!],
  ["s", () => f.s],
  ["ss", () => TWO_DIGITS[f.s]!],
  ["SSS", () => pad3(f.ms)],
  ["Z", "+00:00"],
  ["ZZ", "+0000"],
])

/** Literals and getters, concatenated in order; null when the format needs the dayjs path. */
type Program = Array<string | Getter> | null

function compileFormat(format: string): Program {
  if (format.includes(FIELD)) return null
  const localized = format.replace(
    LOCALIZED,
    (_, text: string | undefined, token: string) =>
      text ||
      EN_FORMATS[token] ||
      EN_FORMATS[token.toUpperCase()]!.replace(
        /(\[[^\]]+])|(MMMM|MM|DD|dddd)/g,
        (_, text: string | undefined, long: string) => text || long.slice(1),
      ),
  )
  const inserted: Getter[] = []
  let timeZone = false
  const advanced = localized.replace(ADVANCED, (token) => {
    const get = ADVANCED_FIELDS.get(token)
    if (!get) {
      if (token === "z" || token === "zzz") timeZone = true
      return token
    }
    inserted.push(get)
    return token === "Do" || token === "wo" ? `[${FIELD}]` : FIELD
  })
  if (timeZone) return null

  const program: Array<string | Getter> = []
  let literal = ""
  const push = (get: Getter) => {
    if (literal) program.push(literal)
    program.push(get)
    literal = ""
  }
  // text of the core pass' output: the placeholders are the inserted values, in order
  const text = (s: string) => {
    const pieces = s.split(FIELD)
    literal += pieces[0]
    for (let i = 1; i < pieces.length; i++) {
      push(inserted.shift()!)
      literal += pieces[i]
    }
  }
  let last = 0
  for (const match of advanced.matchAll(CORE)) {
    text(advanced.slice(last, match.index))
    if (match[1] !== undefined) text(match[1]) // [escaped]
    else {
      const field = CORE_FIELDS.get(match[0])!
      if (typeof field === "string") literal += field
      else push(field)
    }
    last = match.index + match[0].length
  }
  text(advanced.slice(last))
  if (literal) program.push(literal)
  return program
}

const programs = new Map<string, Program>()

/** The compiled English format, cached (a few hundred formats at most, short ones only). */
function englishFormat(format: string): Program {
  let program = programs.get(format)
  if (program === undefined) {
    if (format.length > 200) return null
    program = compileFormat(format)
    if (programs.size >= 500) programs.clear()
    programs.set(format, program)
  }
  return program
}

/** the token name of each getter (`compileFormatTokens`) */
const GETTER_TOKENS = new Map<Getter, string>()
for (const [token, get] of [...ADVANCED_FIELDS, ...CORE_FIELDS])
  if (typeof get !== "string") GETTER_TOKENS.set(get, token)

/**
 * The compiled English program of a format string with the token name of each getter instead of
 * the getter (`{ t: "MMMM" }`), for the WASM data side; null where dayjs formats (see
 * `formatCompiled`: also for times outside years 1000-9999, which the caller handles).
 */
export function compileFormatTokens(format: string): Array<string | { t: string }> | null {
  const program = englishFormat(format)
  if (!program) return null
  const out: Array<string | { t: string }> = []
  for (const part of program) {
    if (typeof part === "string") out.push(part)
    else {
      const t = GETTER_TOKENS.get(part)
      if (t === undefined) return null
      out.push({ t })
    }
  }
  return out
}

/** @internal (exported for tests) the compiled English format, undefined where dayjs formats */
export function formatCompiled(time: number, format: string): string | undefined {
  const program = englishFormat(format)
  return program && time >= MIN_TIME && time < MAX_TIME ? runFormat(program, time) : undefined
}

function runFormat(program: Array<string | Getter>, time: number): string {
  // int32 arithmetic (fast in both engines, a float % is a libm call): from year 1000 to 9999 the
  // day count fits and every value below but `days` is non-negative, so | 0 floors
  const days = Math.floor(time / 864e5) | 0
  let t = (time - days * 864e5) | 0
  f.time = time
  f.days = days
  f.ms = t % 1000
  t = (t / 1000) | 0
  f.s = t % 60
  t = (t / 60) | 0
  f.m = t % 60
  f.H = (t / 60) | 0
  f.W = weekdayOf(days)
  // the civil date of the day count (the inverse of daysFromCivil), in years starting in March
  const z = (days + 719468) | 0
  const era = (z / 146097) | 0
  const dayOfEra = z - era * 146097
  const yearOfEra =
    ((dayOfEra - ((dayOfEra / 1460) | 0) + ((dayOfEra / 36524) | 0) - ((dayOfEra / 146096) | 0)) /
      365) |
    0
  const dayOfYear = dayOfEra - (365 * yearOfEra + ((yearOfEra / 4) | 0) - ((yearOfEra / 100) | 0))
  const mp = ((5 * dayOfYear + 2) / 153) | 0
  f.D = dayOfYear - (((153 * mp + 2) / 5) | 0) + 1
  f.M = mp < 10 ? mp + 2 : mp - 10
  f.y = yearOfEra + era * 400 + (mp < 10 ? 0 : 1)
  let out = ""
  for (let i = 0; i < program.length; i++) {
    const part = program[i]!
    out += typeof part === "string" ? part : part()
  }
  return out
}

function formatWith(
  date: unknown,
  args: DateFormatArgs,
  locale: string,
  program: Program,
): unknown {
  if (date == null) return date
  if (Array.isArray(date)) return date.map((d) => formatWith(d, args, locale, program))
  // strings are read like Gatsby reads them (invalid ones stay invalid instead of being guessed)
  const time = date instanceof Date ? date.getTime() : parseDate(String(date))
  if (program && time >= MIN_TIME && time < MAX_TIME) return runFormat(program, time)
  const d = dayjs.utc(time).locale(locale)
  if (args.formatString) return d.format(args.formatString)
  if (args.fromNow) return d.fromNow()
  return dayjs().diff(d, args.difference as dayjs.OpUnitType)
}

const normalize = (date: unknown): unknown =>
  Array.isArray(date)
    ? date.map(normalize)
    : date instanceof Date
      ? Number.isNaN(date.getTime())
        ? null
        : date.toISOString()
      : date

/** The `@dateformat` extension (`formatString`, `fromNow`, `difference`, `locale`), via dayjs. */
export function formatDate(date: unknown, args: DateFormatArgs): unknown {
  if (date == null) return date
  if (!args.formatString && !args.fromNow && !args.difference) return normalize(date)
  const locale = resolveLocale(args.locale)
  const program =
    locale === "en" && typeof args.formatString === "string" && args.formatString
      ? englishFormat(args.formatString)
      : null
  return formatWith(date, args, locale, program)
}

export const GraphQLDate = new GraphQLScalarType({
  name: "Date",
  description:
    "A date string, such as 2007-12-03, compliant with the ISO 8601 standard for representation of dates and times using the Gregorian calendar.",
  serialize: (value: unknown) => (value instanceof Date ? value.toISOString() : String(value)),
  parseValue: (value: unknown) => value,
  parseLiteral(ast) {
    return ast.kind === Kind.STRING ? ast.value : undefined
  },
})
