import moment from "moment"
import { GraphQLScalarType, Kind } from "../gql"

// Gatsby's exact ISO 8601 format list (gatsby 5.16 schema/types/date.ts). moment parses dates
// strictly against this list, so little-gatsby infers and formats dates identically to Gatsby.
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
  return typeof value !== "number" && moment.utc(value as any, ISO_8601_FORMAT, true).isValid()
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

// ---- formatting ------------------------------------------------------------------------------

// Allow-list for the GraphQL `locale` argument. moment already guards its locale loader with
// isLocaleNameSane, but we reject anything non-locale-shaped up front so no attacker-controlled
// string (e.g. a path-traversal "../../x") can ever reach locale resolution.
// ("_" as in de_DE and 1-letter prefixes as in x-pseudo are valid: moment normalizes "_" to "-")
const LOCALE_RE = /^[a-z]{1,3}([-_][a-z0-9]{1,8})*$/i
function safeLocale(locale: string | undefined): string {
  return typeof locale === "string" && LOCALE_RE.test(locale) ? locale : "en"
}

// Fast path for the common canonical ISO shapes. moment.utc(s, oneFormat, true) is identical to
// moment.utc(s, ISO_8601_FORMAT, true) because the strict parser uses the first matching format,
// and only one of the list matches a given canonical string. This avoids trying all ~57 formats
// per call (~250 µs each) on the hot per-node-field path, which little-gatsby does not cache.
const FAST_SHAPES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD"],
  [/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, "YYYY-MM-DDTHH:mm:ss.SSSZ"],
  [/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/, "YYYY-MM-DDTHH:mm:ssZ"],
  [/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/, "YYYY-MM-DDTHH:mm:ss"],
  [/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, "YYYY-MM-DDTHH:mm"],
  [/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}$/, "YYYY-MM-DDTHH:mm:ss.SSS"],
  [/^\d{4}-\d{2}$/, "YYYY-MM"],
  [/^\d{4}$/, "YYYY"],
]
function parse(value: string): moment.Moment {
  if (value.charCodeAt(0) >= 48 && value.charCodeAt(0) <= 57)
    for (const [re, fmt] of FAST_SHAPES) if (re.test(value)) return moment.utc(value, fmt, true)
  return moment.utc(value, ISO_8601_FORMAT, true)
}

export interface DateFormatArgs {
  formatString?: string
  fromNow?: boolean
  difference?: string
  locale?: string
}

/** moment-compatible date formatting used by the `@dateformat` extension. */
export function formatDate(
  date: unknown,
  { formatString, fromNow, difference, locale = "en" }: DateFormatArgs,
): unknown {
  if (date == null) return date
  if (Array.isArray(date))
    return date.map((d) => formatDate(d, { formatString, fromNow, difference, locale }))
  const normalized = date instanceof Date ? date.toISOString() : date
  if (!formatString && !fromNow && !difference) return normalized
  const m = parse(String(normalized)).locale(safeLocale(locale))
  if (formatString) return m.format(formatString)
  if (fromNow) return m.fromNow()
  if (difference) return moment().diff(m, difference as moment.unitOfTime.Diff)
  return normalized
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
