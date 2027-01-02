import type { RedactPatch } from "../redact-patches"

/**
 * Hydration like React 19: attribute, style and dangerouslySetInnerHTML differences keep the server
 * DOM instead of re-creating the page; suppressHydrationWarning also covers text.
 *
 * React 19 never patches up attributes: it keeps the server's element with the server's attribute
 * values, style and inner HTML, and only warns in development. Redact does this for attributes and
 * style, but re-creates the DOM from the nearest safe host (in practice the page) when
 * dangerouslySetInnerHTML differs. With this patch it keeps that too (reported in development through
 * onRecoverableError), and production builds skip the comparison, like React. One exception: a value with a `useId` id (`_R_…_`, or Redact's own `:R…`) still
 * re-creates the DOM: keeping the server's ids would leave the client's pointing to nothing.
 *
 * Text differences still re-create the DOM (React does too), except inside an element with
 * `suppressHydrationWarning` (also when it is the element's only content and the server rendered
 * none) or when the texts only differ in line endings or NUL characters (React's
 * checkForUnmatchedText): the server's text is kept. Structural differences (another tag, missing or
 * extra nodes) are not touched. The document shell and `<head>` keep Redact's in-place recovery with
 * the client's values.
 */
export const patches: RedactPatch[] = [
  {
    name: "hydration keeps the server's attributes, style and inner HTML (like React 19)",
    file: "dist/dom/features/hydration/full.js",
    edits: [
      // An id that differs means the tree differs (with the use-id patch; else Redact's ids count
      // in render order): those differences still re-create the DOM, else the client's ids would
      // point to nothing. An id on its own or in a value derived from it: React's form
      // (`_R_1_`, `_R_1H2_`, see use-id.ts) anywhere, or Redact's (`:R` and base 36, `:R1-label`,
      // `field-:R3`, `:R1 :R2`), not inside a word (`mailto:Robin@…`).
      [
        "let hydrationProbeDocument;\n",
        'let hydrationProbeDocument;\nconst goatlyHasHydrationId = (value) => typeof value === "string" && /_R_[0-9a-v]+(?:H[0-9a-v]+)?_|(?:^|[^0-9A-Za-z]):R[0-9a-z]+/.test(value);\n',
      ],
      // like React, production builds do not compare the other attributes (nothing would change)
      [
        "    if (event || props.suppressHydrationWarning)\n      continue;\n",
        '    if (event || props.suppressHydrationWarning || process.env.NODE_ENV === "production" && !recoverInPlace && !goatlyHasHydrationId(value))\n      continue;\n',
      ],
      // Redact keeps the server's attributes itself; not those with an id
      [
        '    if (mismatch && !recoverInPlace && !(k[0] === "o" && k[1] === "n") && k !== "dangerouslySetInnerHTML") {\n',
        '    if (mismatch && !recoverInPlace && !(k[0] === "o" && k[1] === "n") && k !== "dangerouslySetInnerHTML" && !goatlyHasHydrationId(value)) {\n',
      ],
      // report (onRecoverableError, development only), keep the server's value and go on hydrating
      [
        `      failHydration(fiber, process.env.NODE_ENV !== "production" ? new Error(\`Hydration mismatch on <\${tag}> for "\${k}".\`) : void 0, recoverInPlace);\n`,
        `      const goatlyKeep = !recoverInPlace && !goatlyHasHydrationId(value);
      failHydration(fiber, process.env.NODE_ENV !== "production" ? new Error(\`Hydration mismatch on <\${tag}> for "\${k}"\${goatlyKeep ? ": the server's value is kept, like React does (it is not patched up). Render values that differ in the browser in an effect, or add suppressHydrationWarning" : ""}.\`) : void 0, recoverInPlace || goatlyKeep);
`,
      ],
    ],
  },
  {
    name: "hydration keeps the server's text with suppressHydrationWarning (like React 19)",
    file: "dist/dom/features/hydration/full.js",
    edits: [
      [
        "function adoptTextDom(fiber, parent, text) {\n",
        `const goatlyNormalizeText = (text) => text.replace(/\\r\\n?/g, "\\n").replace(/\\u0000|\\uFFFD/g, "");
function goatlySuppressedHost(host) {
  const props = host.t === 0 ? host.v ?? host.m : null;
  return props?.suppressHydrationWarning === true ? props : null;
}
function adoptTextDom(fiber, parent, text) {
`,
      ],
      // the element's only child is this text and the server rendered none: keep it empty
      [
        "  if (candidate?.nodeType !== 3) {\n    onMismatch(fiber, candidate);\n",
        `  if (candidate?.nodeType !== 3) {
    const goatlyProps = candidate ? null : goatlySuppressedHost(findHostParent(parent));
    if (goatlyProps && /^(string|number|bigint)$/.test(typeof goatlyProps.children)) {
      fiber.n = cursor.p.ownerDocument.createTextNode("");
      return true;
    }
    onMismatch(fiber, candidate);
`,
      ],
      [
        "  if (candidate.data !== text) {\n",
        "  if (candidate.data !== text && !goatlySuppressedHost(findHostParent(parent)) && goatlyNormalizeText(candidate.data) !== goatlyNormalizeText(text)) {\n",
      ],
    ],
  },
  {
    name: "no suppressHydrationWarning attribute in the browser (like React)",
    file: "dist/dom/dom.js",
    edits: [
      [
        '  if (isReservedProp(name) || name === "autoFocus")\n',
        '  if (isReservedProp(name) || name === "autoFocus" || name === "suppressHydrationWarning" || name === "suppressContentEditableWarning")\n',
      ],
    ],
  },
]
