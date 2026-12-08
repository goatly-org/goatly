/**
 * JSON for an inline `<script>`: `<` escaped (no `</script>` inside it), and `%` (develop runs
 * Vite's HTML transform over the document, which replaces `%NAME%` with an env variable's value).
 * They can only be in strings, where `<` and `%` are the same characters.
 */
export function inlineJson(value: unknown): string {
  return JSON.stringify(value).replace(/[<%]/g, (c) => (c === "<" ? "\\u003c" : "\\u0025"))
}
