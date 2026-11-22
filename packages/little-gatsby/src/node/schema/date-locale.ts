import { localeLoaders } from "./date-locales/index"

/**
 * Locale data for `@dateformat`, compatible with moment's locale configurations (which Gatsby
 * uses). The configurations themselves are vendored from moment in ./date-locales; this file is
 * a port of the parts of moment's Locale class that formatting reads.
 */

type LocaleConfig = Record<string, any>

/** What moment's locale functions read from the date they format. */
export interface LocaleDate {
  month(): number
  day(): number
  hours(): number
}

export interface Era {
  since: number
  until: number
  offset: number
  name: string
  narrow: string
  abbr: string
}

const MONTHS_IN_FORMAT = /D[oD]?(\[[^[\]]*\]|\s)+MMMM?/
export const FORMATTING_TOKENS =
  /(\[[^[]*\])|(\\e)|(\\)?(eHHmm|[Hh]mm(ss)?|Mo|MM?M?M?|Do|DDDo|DD?D?D?|ddd?d?|do?|w[o|w]?|W[o|W]?|Qo?|N{1,5}|YYYYYY|YYYYY|YYYY|YY|y{2,4}|yo?|gg(ggg?)?|GG(GGG?)?|e|E|a|A|hh?|HH?|kk?|mm?|ss?|S{1,9}|x|X|zz?|ZZ?|.)/g

// moment's baseConfig (minus calendar and parsing data)
const BASE_CONFIG: LocaleConfig = {
  longDateFormat: {
    LTS: "h:mm:ss A",
    LT: "h:mm A",
    L: "MM/DD/YYYY",
    LL: "MMMM D, YYYY",
    LLL: "MMMM D, YYYY h:mm A",
    LLLL: "dddd, MMMM D, YYYY h:mm A",
  },
  invalidDate: "Invalid date",
  ordinal: "%d",
  relativeTime: {
    future: "in %s",
    past: "%s ago",
    s: "a few seconds",
    ss: "%d seconds",
    m: "a minute",
    mm: "%d minutes",
    h: "an hour",
    hh: "%d hours",
    d: "a day",
    dd: "%d days",
    w: "a week",
    ww: "%d weeks",
    M: "a month",
    MM: "%d months",
    y: "a year",
    yy: "%d years",
  },
  months:
    "January_February_March_April_May_June_July_August_September_October_November_December".split(
      "_",
    ),
  monthsShort: "Jan_Feb_Mar_Apr_May_Jun_Jul_Aug_Sep_Oct_Nov_Dec".split("_"),
  week: { dow: 0, doy: 6 },
  weekdays: "Sunday_Monday_Tuesday_Wednesday_Thursday_Friday_Saturday".split("_"),
  weekdaysMin: "Su_Mo_Tu_We_Th_Fr_Sa".split("_"),
  weekdaysShort: "Sun_Mon_Tue_Wed_Thu_Fri_Sat".split("_"),
}

// moment's built-in "en" locale
const EN_CONFIG: LocaleConfig = {
  eras: [
    {
      since: "0001-01-01",
      until: Infinity,
      offset: 1,
      name: "Anno Domini",
      narrow: "AD",
      abbr: "AD",
    },
    {
      since: "0000-12-31",
      until: -Infinity,
      offset: 1,
      name: "Before Christ",
      narrow: "BC",
      abbr: "BC",
    },
  ],
  ordinal(number: number) {
    const b = number % 10
    const output =
      Math.trunc((number % 100) / 10) === 1
        ? "th"
        : b === 1
          ? "st"
          : b === 2
            ? "nd"
            : b === 3
              ? "rd"
              : "th"
    return number + output
  },
}

const isPlainObject = (v: unknown) => Object.prototype.toString.call(v) === "[object Object]"

/** moment's mergeConfigs: child keys win, plain-object values are merged one level deep. */
function mergeConfigs(parent: LocaleConfig, child: LocaleConfig): LocaleConfig {
  const res: LocaleConfig = { ...parent }
  for (const key of Object.keys(child)) {
    if (isPlainObject(parent[key]) && isPlainObject(child[key]))
      res[key] = { ...parent[key], ...child[key] }
    else if (child[key] != null) res[key] = child[key]
    else delete res[key]
  }
  return res
}

/** "YYYY-MM-DD" at UTC midnight, as moment's eras use it. */
function eraDate(value: number | string): number {
  if (typeof value === "number") return value
  const [y, m, d] = value.split("-").map(Number)
  return utcDate(y!, m! - 1, d!).getTime()
}

/** Date.UTC that keeps years 0-99 instead of mapping them to 1900-1999 (moment's createUTCDate). */
export function utcDate(y: number, m = 0, d = 1, h = 0, min = 0, s = 0, ms = 0): Date {
  if (y < 100 && y >= 0) {
    const date = new Date(Date.UTC(y + 400, m, d, h, min, s, ms))
    if (Number.isFinite(date.getUTCFullYear())) date.setUTCFullYear(y)
    return date
  }
  return new Date(Date.UTC(y, m, d, h, min, s, ms))
}

/**
 * Port of moment's Locale. As in moment, a function in the configuration replaces the method of
 * the same name and any other value is stored under `_<key>`, which is where moment's locale
 * functions (e.g. "el" reading this._monthsGenitiveEl) expect it.
 */
export class DateLocale {
  [key: string]: any
  readonly name: string
  private erasCache?: Era[]

  constructor(name: string, config: LocaleConfig) {
    this.name = name
    for (const key of Object.keys(config)) {
      if (typeof config[key] === "function") this[key] = config[key]
      else this[`_${key}`] = config[key]
    }
  }

  months(m: LocaleDate, format: string): string {
    const months = this._months
    if (Array.isArray(months)) return months[m.month()]
    const isFormat = (months.isFormat || MONTHS_IN_FORMAT).test(format)
    return months[isFormat ? "format" : "standalone"][m.month()]
  }

  monthsShort(m: LocaleDate, format: string): string {
    const months = this._monthsShort
    if (Array.isArray(months)) return months[m.month()]
    return months[MONTHS_IN_FORMAT.test(format) ? "format" : "standalone"][m.month()]
  }

  weekdays(m: LocaleDate, format: string): string {
    const weekdays = this._weekdays
    if (Array.isArray(weekdays)) return weekdays[m.day()]
    return weekdays[weekdays.isFormat.test(format) ? "format" : "standalone"][m.day()]
  }

  weekdaysShort(m: LocaleDate, _format?: string): string {
    return this._weekdaysShort[m.day()]
  }

  weekdaysMin(m: LocaleDate, _format?: string): string {
    return this._weekdaysMin[m.day()]
  }

  meridiem(hours: number, _minutes: number, isLower: boolean): string {
    if (hours > 11) return isLower ? "pm" : "PM"
    return isLower ? "am" : "AM"
  }

  ordinal(number: number | string, _period: string): string {
    return this._ordinal.replace("%d", number)
  }

  /** LT, LTS, L…LLLL; the lowercase l…llll are derived from their uppercase forms. */
  longDateFormat(key: string): string | undefined {
    const formats = this._longDateFormat
    const format = formats[key]
    const formatUpper = formats[key.toUpperCase()]
    if (format || !formatUpper) return format
    const derived = (formatUpper.match(FORMATTING_TOKENS) as string[])
      .map((tok) =>
        tok === "MMMM" || tok === "MM" || tok === "DD" || tok === "dddd" ? tok.slice(1) : tok,
      )
      .join("")
    // cached in a copy: _longDateFormat may be shared with BASE_CONFIG
    this._longDateFormat = { ...formats, [key]: derived }
    return derived
  }

  invalidDate(): string {
    return this._invalidDate
  }

  /** moment's relativeTimeWithoutPostformat */
  relativeTime(number: number, withoutSuffix: boolean, key: string, isFuture: boolean): string {
    const output = this._relativeTime[key]
    return typeof output === "function"
      ? output(number, withoutSuffix, key, isFuture)
      : output.replace(/%d/i, number)
  }

  /** moment's pastFutureWithoutPostformat */
  pastFuture(diff: number, output: string): string {
    const format = this._relativeTime[diff > 0 ? "future" : "past"]
    return typeof format === "function" ? format(output) : format.replace(/%s/i, output)
  }

  /** Locales with native digits (ar, hi, …) convert the formatted string here. */
  postformat(output: string): string {
    return output
  }

  eras(): Era[] {
    if (!this.erasCache) {
      // locales without eras use English's, as in moment
      const eras: any[] = this._eras ?? EN._eras
      this.erasCache = eras.map((era) => ({
        ...era,
        since: eraDate(era.since),
        until: era.until === undefined ? Infinity : eraDate(era.until),
      }))
    }
    return this.erasCache
  }
}

export const EN = new DateLocale("en", mergeConfigs(BASE_CONFIG, EN_CONFIG))

const loaded = new Map<string, DateLocale>([["en", EN]])
const loading = new Map<string, Promise<DateLocale>>()

// Only locale-shaped names are considered ("_" as in de_DE and 1-letter prefixes as in x-pseudo
// are valid). Names are only ever looked up in the static list of vendored locales, so a GraphQL
// `locale` argument can never reach a file path.
const LOCALE_RE = /^[a-z]{1,3}([-_][a-z0-9]{1,8})*$/i

const has = (name: string) => name === "en" || Object.hasOwn(localeLoaders, name)

/**
 * Resolves a `locale` argument like moment does: lowercased, the first "_" read as "-", then the
 * longest known prefix ("de-DE" → "de", "en-US" → "en"). Unknown locales fall back to English.
 */
export function resolveLocaleName(locale: string | undefined): string {
  if (typeof locale !== "string" || !LOCALE_RE.test(locale)) return "en"
  if (has(locale)) return locale
  const parts = locale.toLowerCase().replace("_", "-").split("-")
  for (let j = parts.length; j > 0; j--) {
    const name = parts.slice(0, j).join("-")
    if (has(name)) return name
  }
  return "en"
}

/** The locale for a `locale` argument: synchronously when already loaded, else a promise. */
export function getLocale(locale: string | undefined): DateLocale | Promise<DateLocale> {
  const name = resolveLocaleName(locale)
  const cached = loaded.get(name)
  if (cached) return cached
  let promise = loading.get(name)
  if (!promise) {
    promise = localeLoaders[name]!().then((mod) => {
      const instance = new DateLocale(name, mergeConfigs(BASE_CONFIG, mod.default))
      loaded.set(name, instance)
      loading.delete(name)
      return instance
    })
    loading.set(name, promise)
  }
  return promise
}
