import { createRequire } from "node:module"
import dayjs from "dayjs"
import utc from "dayjs/plugin/utc.js"
import relativeTime from "dayjs/plugin/relativeTime.js"
import advancedFormat from "dayjs/plugin/advancedFormat.js"
import localizedFormat from "dayjs/plugin/localizedFormat.js"
import customParseFormat from "dayjs/plugin/customParseFormat.js"
import { GraphQLScalarType, Kind } from "../gql"

dayjs.extend(utc)
dayjs.extend(relativeTime)
dayjs.extend(advancedFormat)
dayjs.extend(localizedFormat)
dayjs.extend(customParseFormat)

const require = createRequire(import.meta.url)
const loadedLocales = new Set(["en"])

function ensureLocale(locale: string) {
  if (loadedLocales.has(locale)) return true
  try {
    require(`dayjs/locale/${locale.toLowerCase()}.js`)
    loadedLocales.add(locale)
    return true
  } catch {
    return false
  }
}

// ISO 8601 formats accepted by Gatsby (moment's strict ISO_8601 + a few extra formats)
const ISO_DATE = /^([+-]\d{6}|\d{4})(-?(\d{2})(-?(\d{2}))?)?$/
const ISO_DATE_TIME =
  /^([+-]\d{6}|\d{4})-?(\d{2})-?(\d{2})[T ](\d{2})(:?(\d{2})(:?(\d{2})([.,]\d+)?)?)?(Z|[+-]\d{2}(:?\d{2})?)?$/
const ISO_WEEK = /^\d{4}-?W\d{2}(-?\d)?$/
const ISO_ORDINAL = /^\d{4}-?\d{3}$/

/** Gatsby's `isDate` – only ISO 8601 strings are inferred as dates. */
export function looksLikeADate(value: unknown): boolean {
  if (typeof value !== "string" || value.length < 4 || value.length > 40) return false
  const c = value.charCodeAt(0)
  if (!(c === 43 || c === 45 || (c >= 48 && c <= 57))) return false
  if (ISO_DATE.test(value)) return isValidDateParts(value)
  if (ISO_DATE_TIME.test(value)) return !Number.isNaN(Date.parse(normalizeDateTime(value)))
  return ISO_WEEK.test(value) || ISO_ORDINAL.test(value)
}

function isValidDateParts(value: string) {
  const m = /^(\d{4})-?(\d{2})?-?(\d{2})?$/.exec(value)
  if (!m) return true
  const month = m[2] ? Number(m[2]) : 1
  const day = m[3] ? Number(m[3]) : 1
  if (month < 1 || month > 12) return false
  if (day < 1 || day > 31) return false
  return true
}

function normalizeDateTime(value: string) {
  return value.replace(" ", "T").replace(/([+-]\d{2})(\d{2})$/, "$1:$2")
}

export function isDate(value: unknown): boolean {
  if (value instanceof Date) return !Number.isNaN(value.getTime())
  return looksLikeADate(value)
}

function toDayjs(value: unknown) {
  if (value instanceof Date) return dayjs.utc(value)
  const v = String(value)
  if (/^\d{8}$/.test(v)) return dayjs.utc(v, "YYYYMMDD")
  if (/^\d{4}$/.test(v)) return dayjs.utc(`${v}-01-01`)
  if (/^\d{4}-\d{2}$/.test(v)) return dayjs.utc(`${v}-01`)
  return dayjs.utc(normalizeDateTime(v))
}

export interface DateFormatArgs {
  formatString?: string
  fromNow?: boolean
  difference?: string
  locale?: string
}

/** moment compatible date formatting used by the `@dateformat` extension. */
export function formatDate(
  date: unknown,
  { formatString, fromNow, difference, locale = "en" }: DateFormatArgs,
): unknown {
  if (date == null) return date
  if (Array.isArray(date))
    return date.map((d) => formatDate(d, { formatString, fromNow, difference, locale }))
  const normalized = date instanceof Date ? date.toISOString() : date
  if (!formatString && !fromNow && !difference) return normalized
  let d = toDayjs(normalized)
  if (!d.isValid()) return normalized
  if (locale && locale !== "en" && ensureLocale(locale)) d = d.locale(locale.toLowerCase())
  if (formatString) return d.format(formatString)
  if (fromNow) return d.fromNow()
  if (difference) return dayjs().diff(d, difference as any)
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
