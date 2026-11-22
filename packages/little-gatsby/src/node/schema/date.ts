import { createRequire } from "node:module"
import dayjs, { type Dayjs } from "dayjs"
import advancedFormat from "dayjs/plugin/advancedFormat.js"
import dayOfYear from "dayjs/plugin/dayOfYear.js"
import isoWeek from "dayjs/plugin/isoWeek.js"
import localizedFormat from "dayjs/plugin/localizedFormat.js"
import preParsePostFormat from "dayjs/plugin/preParsePostFormat.js"
import relativeTime from "dayjs/plugin/relativeTime.js"
import utc from "dayjs/plugin/utc.js"
import weekOfYear from "dayjs/plugin/weekOfYear.js"
import weekYear from "dayjs/plugin/weekYear.js"
import { GraphQLScalarType, Kind } from "../gql"

dayjs.extend(utc)
dayjs.extend(advancedFormat)
dayjs.extend(localizedFormat)
dayjs.extend(relativeTime)
dayjs.extend(weekOfYear)
dayjs.extend(isoWeek)
dayjs.extend(weekYear)
dayjs.extend(dayOfYear)
dayjs.extend(preParsePostFormat)

// Gatsby's exact ISO 8601 format list (gatsby 5.16 schema/types/date.ts). Gatsby parses dates
// with moment, strictly against this list. parseDate below accepts exactly the same strings, so
// little-gatsby infers Date fields and reports "Invalid date" exactly like Gatsby.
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

const isLeap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0
const daysInMonth = (y: number, m: number) =>
  new Date(Date.UTC(2000, m + 1, 0)).getUTCDate() - (m === 1 && !isLeap(y) ? 1 : 0)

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
    if (dayOfYear < 1 || dayOfYear > (isLeap(a[0]!) ? 366 : 365)) return NaN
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

// The canonical shapes (YYYY-MM-DD, …THH:mm, …:ss, ….SSS, optionally with Z) skip the format list.
const FAST_ISO = /^(\d{4})-(\d\d)-(\d\d)(?:T(\d\d):(\d\d)(?::(\d\d)(?:\.(\d{3}))?)?(Z)?)?$/

/** UTC timestamp of a Gatsby-valid ISO 8601 date string, NaN when it is not one. */
export function parseDate(input: string): number {
  const fast = FAST_ISO.exec(input)
  if (fast) {
    const [, y, M, D, h, m, s, ms] = fast
    return toTimestamp({
      a: [int(y!), int(M!) - 1, int(D!), int(h ?? ""), int(m ?? ""), int(s ?? ""), int(ms ?? "")],
    })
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

// ---- locales -------------------------------------------------------------------------------

const require = createRequire(import.meta.url)
const DAYJS_LOCALES = new Set<string>(
  (require("dayjs/locale.json") as Array<{ key: string }>).map((l) => l.key),
)

// Only locale-shaped names are considered ("_" as in de_DE and 1-letter prefixes as in x-pseudo
// are valid), and only names from dayjs' own locale list are ever loaded, so a GraphQL `locale`
// argument can never reach an arbitrary file.
const LOCALE_RE = /^[a-z]{1,3}([-_][a-z0-9]{1,8})*$/i

/**
 * The dayjs locale for a `locale` argument, resolved like moment (which Gatsby uses) does:
 * lowercased, "_" read as "-", then the longest known prefix ("de-DE" → "de"); English otherwise.
 */
function resolveLocale(locale: string | undefined): string {
  if (typeof locale !== "string" || !LOCALE_RE.test(locale)) return "en"
  const parts = locale.toLowerCase().replace("_", "-").split("-")
  for (let j = parts.length; j > 0; j--) {
    const name = parts.slice(0, j).join("-")
    if (name === "en") return name
    if (DAYJS_LOCALES.has(name)) {
      if (!dayjs.Ls[name]) require(`dayjs/locale/${name}.js`)
      return name
    }
  }
  return "en"
}

// ---- formatting ------------------------------------------------------------------------------
// formatString uses moment's tokens (that is what Gatsby documents). dayjs implements most of
// them; the rest are filled in here as [literal] text before dayjs formats the string.

// moment's format tokenizer
const MOMENT_TOKENS =
  /(\[[^[]*\])|(\\)?(eHHmm|[Hh]mm(ss)?|Mo|MM?M?M?|Do|DDDo|DD?D?D?|ddd?d?|do?|w[o|w]?|W[o|W]?|Qo?|N{1,5}|YYYYYY|YYYYY|YYYY|YY|y{2,4}|yo?|gg(ggg?)?|GG(GGG?)?|e|E|a|A|hh?|HH?|kk?|mm?|ss?|S{1,9}|x|X|zz?|ZZ?|LTS|LT|LL?L?L?|l{1,4}|.)/g

const DAYJS_TOKENS = new Set(
  "YYYY M MM MMM MMMM D DD Do d dd ddd dddd H HH h hh k kk a A m mm s ss SSS Z ZZ Q w ww W WW X x LT LTS L LL LLL LLLL l ll lll llll".split(
    " ",
  ),
)

const pad = (n: number, width: number) =>
  (n < 0 ? "-" : "") + String(Math.abs(n)).padStart(width, "0")

function ordinal(d: Dayjs, n: number, period: string): string {
  // dayjs' types omit the period argument that its (moment-derived) locales accept
  const localeOrdinal = (dayjs.Ls[d.locale()] ?? dayjs.Ls.en)!.ordinal as (
    n: number,
    p: string,
  ) => string
  const out = String(localeOrdinal(n, period))
  return out.startsWith("[") ? out.slice(1, -1) : out
}

const era = (d: Dayjs) => (d.year() > 0 ? 1 : 0)

/** Values for the moment tokens dayjs does not have. */
const EXTRA_TOKENS: Record<string, (d: Dayjs) => string | number> = {
  Mo: (d) => ordinal(d, d.month() + 1, "M"),
  Qo: (d) => ordinal(d, Math.ceil((d.month() + 1) / 3), "Q"),
  DDD: (d) => d.dayOfYear(),
  DDDD: (d) => pad(d.dayOfYear(), 3),
  DDDo: (d) => ordinal(d, d.dayOfYear(), "DDD"),
  do: (d) => ordinal(d, d.day(), "d"),
  wo: (d) => ordinal(d, d.week(), "w"),
  Wo: (d) => ordinal(d, d.isoWeek(), "W"),
  e: (d) => (d.day() + 7 - (dayjs.Ls[d.locale()]?.weekStart ?? 0)) % 7,
  E: (d) => d.isoWeekday(),
  Y: (d) => (d.year() <= 9999 ? pad(d.year(), 4) : `+${d.year()}`),
  YYYYY: (d) => pad(d.year(), 5),
  YYYYYY: (d) => (d.year() >= 0 ? "+" : "") + pad(d.year(), 6),
  YY: (d) => pad(d.year() % 100, 2),
  gg: (d) => pad(d.weekYear() % 100, 2),
  gggg: (d) => pad(d.weekYear(), 4),
  GGGG: (d) => pad(d.isoWeekYear(), 4),
  ggggg: (d) => pad(d.weekYear(), 5),
  GG: (d) => pad(d.isoWeekYear() % 100, 2),
  GGGGG: (d) => pad(d.isoWeekYear(), 5),
  N: (d) => ["BC", "AD"][era(d)]!,
  NN: (d) => ["BC", "AD"][era(d)]!,
  NNN: (d) => ["BC", "AD"][era(d)]!,
  NNNN: (d) => ["Before Christ", "Anno Domini"][era(d)]!,
  NNNNN: (d) => ["BC", "AD"][era(d)]!,
  y: (d) => (era(d) ? d.year() : 1 - d.year()),
  yo: (d) => ordinal(d, era(d) ? d.year() : 1 - d.year(), "y"),
  yy: (d) => pad(era(d) ? d.year() : 1 - d.year(), 2),
  yyy: (d) => pad(era(d) ? d.year() : 1 - d.year(), 3),
  yyyy: (d) => pad(era(d) ? d.year() : 1 - d.year(), 4),
  hmm: (d) => `${d.hour() % 12 || 12}${pad(d.minute(), 2)}`,
  hmmss: (d) => `${d.hour() % 12 || 12}${pad(d.minute(), 2)}${pad(d.second(), 2)}`,
  Hmm: (d) => `${d.hour()}${pad(d.minute(), 2)}`,
  Hmmss: (d) => `${d.hour()}${pad(d.minute(), 2)}${pad(d.second(), 2)}`,
  eHHmm: (d) => `${EXTRA_TOKENS.e!(d)}${pad(d.hour(), 2)}${pad(d.minute(), 2)}`,
  S: (d) => Math.trunc(d.millisecond() / 100),
  SS: (d) => pad(Math.trunc(d.millisecond() / 10), 2),
  z: () => "UTC",
  zz: () => "Coordinated Universal Time",
}
for (let n = 4; n <= 9; n++)
  EXTRA_TOKENS["S".repeat(n)] = (d) => pad(d.millisecond() * 10 ** (n - 3), n)

/**
 * Rewrites a moment format string into one dayjs formats identically: moment-only tokens become
 * their value, and literal letters are escaped (other literal text is left as is, so that dayjs
 * locales still see e.g. "D MMMM" and pick the genitive month).
 */
function toDayjsFormat(formatString: string, d: Dayjs): string {
  let out = ""
  for (const [token] of formatString.matchAll(MOMENT_TOKENS)) {
    let text: string
    if (DAYJS_TOKENS.has(token)) {
      out += token
      continue
    } else if (Object.hasOwn(EXTRA_TOKENS, token)) text = String(EXTRA_TOKENS[token]!(d))
    else if (token.length > 1 && token.startsWith("[")) text = token.slice(1, -1)
    else text = token.replace(/\\/g, "")
    // "[" would start an escape and "]" cannot be escaped, so only runs of other characters are
    out += text.replace(/\[|[^[\]\s.,:;/-]+/g, (run) => (run === "[" ? "[[]" : `[${run}]`))
  }
  return out
}

export interface DateFormatArgs {
  formatString?: string
  fromNow?: boolean
  difference?: string
  locale?: string
}

function formatWith(date: unknown, args: DateFormatArgs, locale: string): unknown {
  if (date == null) return date
  if (Array.isArray(date)) return date.map((d) => formatWith(d, args, locale))
  const value = parseDate(date instanceof Date ? date.toISOString() : String(date))
  if (Number.isNaN(value)) return args.formatString || args.fromNow ? "Invalid date" : NaN
  const d = dayjs.utc(value).locale(locale)
  if (args.formatString) return d.format(toDayjsFormat(args.formatString, d))
  if (args.fromNow) return d.fromNow()
  return dayjs().diff(d, args.difference as dayjs.OpUnitType)
}

const normalize = (date: unknown): unknown =>
  Array.isArray(date) ? date.map(normalize) : date instanceof Date ? date.toISOString() : date

/** The `@dateformat` extension: Gatsby's `formatString` (moment tokens), `fromNow`, `difference` and `locale`. */
export function formatDate(date: unknown, args: DateFormatArgs): unknown {
  if (date == null) return date
  if (!args.formatString && !args.fromNow && !args.difference) return normalize(date)
  return formatWith(date, args, resolveLocale(args.locale))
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
