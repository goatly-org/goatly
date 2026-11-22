import { GraphQLScalarType, Kind } from "../gql"
import { dayOfYearFromWeeks, diff, format, fromNow, isoWeeksInYear } from "./date-format"
import { type DateLocale, FORMATTING_TOKENS, getLocale, utcDate } from "./date-locale"

// Gatsby's exact ISO 8601 format list (gatsby 5.16 schema/types/date.ts). Gatsby parses dates
// with moment, strictly against this list; parseDate below does the same without moment, so
// little-gatsby infers and formats dates identically to Gatsby.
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
// A port of moment.utc(value, ISO_8601_FORMAT, true): the first format of the list that matches
// the whole string with moment's strict token rules wins, and the result is checked for overflow
// (month 13, Feb 30, ISO week 54, …) like moment does. 24:00:00 is the start of the next day.

interface ParseState {
  /** year, month (0-11), date, hour, minute, second, millisecond */
  a: Array<number | undefined>
  week?: number
  weekday?: number
  dayOfYear?: number
  /** offset in minutes */
  tzm?: number
}

// moment's toInt for the digit strings matched here
const int = (s: string) => Math.trunc(Number(s)) || 0
const parseMs = (s: string) => Math.trunc(Number(`0.${s}`) * 1000)

/** Offset in minutes; NaN beyond +14:00 / -12:00 or with minutes over 59 (moment rejects those). */
function offsetMinutes(s: string): number {
  const parts = s.match(/([+-]|\d\d)/g)
  if (!parts) return 0 // "Z"
  const extra = int(parts[2] ?? "0")
  const minutes = Number(parts[1]) * 60 + extra
  if (extra > 59 || minutes > (parts[0] === "+" ? 14 : 12) * 60) return NaN
  return minutes === 0 ? 0 : parts[0] === "+" ? minutes : -minutes
}

// moment's strict regexes for the tokens of ISO_8601_FORMAT ("y": match at the current position)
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
  (fmt.match(FORMATTING_TOKENS) ?? []).map((token) => {
    if (Object.hasOwn(PARSE_TOKENS, token)) return PARSE_TOKENS[token]!
    if (/^\[[^\]]*\]$/.test(token)) return token.slice(1, -1)
    if (token.length === 1 && !/[MDdewWQaAhHkmsSxXzZYyNgG]/.test(token)) return token // "-", "T", …
    throw new Error(`date.ts: no parser for token ${token} of ${fmt}`)
  }),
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

const isLeap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0
const daysInMonth = (y: number, m: number) => (m === 1 ? (isLeap(y) ? 29 : 28) : 31 - ((m % 7) % 2))

/** moment's configFromArray + checkOverflow: the UTC timestamp, or NaN when out of range. */
function toTimestamp(state: ParseState): number {
  const a = state.a
  const year = a[0]!
  let overflowDayOfYear = false
  let overflowWeeks = false
  let overflowWeekday = false
  let dayOfYear = state.dayOfYear
  // ISO week dates (YYYY-Www[-D]): the year is the ISO week year
  if ((state.week != null || state.weekday != null) && a[1] == null && a[2] == null) {
    const week = state.week ?? 1
    const weekday = state.weekday ?? 1
    if (week < 1 || week > isoWeeksInYear(year)) overflowWeeks = true
    else if (weekday < 1 || weekday > 7) overflowWeekday = true
    else ({ year: a[0], dayOfYear } = dayOfYearFromWeeks(year, week, weekday))
  }
  if (dayOfYear != null) {
    if (dayOfYear > (isLeap(a[0]!) ? 366 : 365) || dayOfYear === 0) overflowDayOfYear = true
    const date = utcDate(a[0]!, 0, dayOfYear)
    a[1] = date.getUTCMonth()
    a[2] = date.getUTCDate()
  }
  const [y, M = 0, D = 1, h = 0, m = 0, s = 0, ms = 0] = a as number[]
  const nextDay = h === 24 && m === 0 && s === 0 && ms === 0
  let overflow =
    M < 0 || M > 11
      ? 1
      : D < 1 || D > daysInMonth(y, M)
        ? 2
        : h < 0 || h > 24 || (h === 24 && !nextDay)
          ? 3
          : m < 0 || m > 59
            ? 4
            : s < 0 || s > 59
              ? 5
              : ms < 0 || ms > 999
                ? 6
                : -1
  if (overflowDayOfYear && (overflow < 0 || overflow > 2)) overflow = 2
  if ((overflowWeeks || overflowWeekday) && overflow === -1) overflow = 7
  if (overflow !== -1 || Number.isNaN(state.tzm)) return NaN
  let time = utcDate(y, M, D, nextDay ? 0 : h, m, s, ms).getTime()
  if (state.tzm) time -= state.tzm * 60_000
  if (nextDay) time += 864e5
  return time
}

// The canonical shapes (YYYY-MM-DD, …THH:mm, …:ss, ….SSS, optionally with Z) skip the format list.
const FAST_ISO = /^(\d{4})-(\d\d)-(\d\d)(?:T(\d\d):(\d\d)(?::(\d\d)(?:\.(\d{3}))?)?(Z)?)?$/

/** UTC timestamp of a Gatsby-valid ISO 8601 date string, NaN when it is not one. */
export function parseDate(input: string): number {
  const fast = FAST_ISO.exec(input)
  if (fast) {
    const [, y, M, D, h, m, s, ms] = fast
    const a = [int(y!), int(M!) - 1, int(D!)]
    if (h) a.push(int(h), int(m!), s ? int(s) : 0, ms ? int(ms) : 0)
    return toTimestamp({ a })
  }
  for (const steps of COMPILED_FORMATS) {
    const state = matchFormat(input, steps)
    if (state) {
      const time = toTimestamp(state)
      if (!Number.isNaN(time)) return time
    }
  }
  return NaN
}

// ---- formatting ------------------------------------------------------------------------------

export interface DateFormatArgs {
  formatString?: string
  fromNow?: boolean
  difference?: string
  locale?: string
}

function formatWith(date: unknown, args: DateFormatArgs, locale: DateLocale): unknown {
  if (date == null) return date
  if (Array.isArray(date)) return date.map((d) => formatWith(d, args, locale))
  const value = parseDate(date instanceof Date ? date.toISOString() : String(date))
  if (args.formatString) return format(value, args.formatString, locale)
  if (args.fromNow) return fromNow(value, locale)
  return diff(value, args.difference!)
}

const normalize = (date: unknown): unknown =>
  Array.isArray(date) ? date.map(normalize) : date instanceof Date ? date.toISOString() : date

/**
 * The `@dateformat` extension: formats like moment (Gatsby's `formatString` tokens, `fromNow`,
 * `difference`, `locale`). Returns a promise only the first time a locale is used.
 */
export function formatDate(date: unknown, args: DateFormatArgs): unknown {
  if (date == null) return date
  if (!args.formatString && !args.fromNow && !args.difference) return normalize(date)
  const locale = getLocale(args.locale)
  return locale instanceof Promise
    ? locale.then((l) => formatWith(date, args, l))
    : formatWith(date, args, locale)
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
