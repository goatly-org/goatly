// lodash compatible camelCase (as used by Gatsby for root field names: `allMarkdownRemark`)
const HAS_UNICODE_WORD = /[a-z][A-Z]|[A-Z]{2}[a-z]|[0-9][a-zA-Z]|[a-zA-Z][0-9]|[^a-zA-Z0-9 ]/
const UNICODE_WORDS =
  /[A-Z]?[a-z]+(?=[^a-zA-Z]|[A-Z]|$)|[A-Z]+(?=[^a-zA-Z]|[A-Z][a-z]|$)|[A-Z]?[a-z]+|[A-Z]+|\d+/g
// oxlint-disable-next-line no-control-regex
const ASCII_WORDS = /[^\x00-\x2f\x3a-\x40\x5b-\x60\x7b-\x7f]+/g

export function words(input: string): string[] {
  return (
    (HAS_UNICODE_WORD.test(input) ? input.match(UNICODE_WORDS) : input.match(ASCII_WORDS)) ?? []
  )
}

export function camelCase(input: string): string {
  return words(input.replace(/['’]/g, ""))
    .map((w, i) => {
      const lower = w.toLowerCase()
      return i === 0 ? lower : lower.charAt(0).toUpperCase() + lower.slice(1)
    })
    .join("")
}

export const fieldNames = {
  query: (typeName: string) => camelCase(typeName),
  queryAll: (typeName: string) => camelCase(`all ${typeName}`),
  convenienceChild: (typeName: string) => camelCase(`child ${typeName}`),
  convenienceChildren: (typeName: string) => camelCase(`children ${typeName}`),
}
