import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { patches as classComponents } from "./redact-patches/class-components"
import { patches as controlledInputs } from "./redact-patches/controlled-inputs"
import { patches as documentMetadata } from "./redact-patches/document-metadata"
import { patches as effectsOrder } from "./redact-patches/effects-order"
import { patches as hydration } from "./redact-patches/hydration"
import { patches as portalEvents } from "./redact-patches/portal-events"

/**
 * Fixes for gaps of TanStack Redact (0.3) compared to React, applied to Redact's published files
 * wherever they are loaded: by Vite (browser bundle, SSR bundle, dev client), and by the renderer's
 * Node hooks on Node and Bun (dev SSR, Node code; see renderer.ts and vite.ts) – like Redact's own
 * Vite plugin rewrites its runtime for React 18.
 *
 * Each patch is a list of exact edits of one file. A patch is applied only if every edit's text
 * occurs exactly once; otherwise (another Redact version) it is skipped with a warning, and the
 * file is used as it is. Patched code is self-contained per file, so a skipped patch never breaks
 * another file.
 */
export interface RedactPatch {
  /** what it fixes, for the warning */
  name: string
  /** file in the @tanstack/redact package */
  file: string
  edits: Array<[from: string, to: string]>
  /**
   * Patches that only work together (e.g. a server half and the browser half that hydrates its
   * output) share a group: they are applied all or none.
   */
  group?: string
}

/** React's check for `javascript:` URLs (react-dom-bindings sanitizeURL), as a JS source snippet */
const SANITIZE_URL = `const LG_URL_PROPS = /^(href|src|action|formAction|xlinkHref)$/;
const LG_JAVASCRIPT_URL = /^[\\u0000-\\u001F ]*j[\\r\\n\\t]*a[\\r\\n\\t]*v[\\r\\n\\t]*a[\\r\\n\\t]*s[\\r\\n\\t]*c[\\r\\n\\t]*r[\\r\\n\\t]*i[\\r\\n\\t]*p[\\r\\n\\t]*t[\\r\\n\\t]*:/i;
function lgSanitizeURL(name, value) {
  return value != null && typeof value !== "boolean" && typeof value !== "function" && typeof value !== "symbol" && LG_URL_PROPS.test(name) && LG_JAVASCRIPT_URL.test("" + value) ? "javascript:throw new Error('React has blocked a javascript: URL as a security precaution.')" : value;
}
`

/** SVG presentation attributes React writes hyphenated (react-dom-bindings getAttributeAlias) */
const SVG_HYPHENATED = [
  "accentHeight",
  "alignmentBaseline",
  "arabicForm",
  "baselineShift",
  "capHeight",
  "clipPath",
  "clipRule",
  "colorInterpolation",
  "colorInterpolationFilters",
  "colorProfile",
  "colorRendering",
  "dominantBaseline",
  "enableBackground",
  "fillOpacity",
  "fillRule",
  "floodColor",
  "floodOpacity",
  "fontFamily",
  "fontSize",
  "fontSizeAdjust",
  "fontStretch",
  "fontStyle",
  "fontVariant",
  "fontWeight",
  "glyphName",
  "glyphOrientationHorizontal",
  "glyphOrientationVertical",
  "horizAdvX",
  "horizOriginX",
  "imageRendering",
  "letterSpacing",
  "lightingColor",
  "markerEnd",
  "markerMid",
  "markerStart",
  "overlinePosition",
  "overlineThickness",
  "paintOrder",
  "pointerEvents",
  "renderingIntent",
  "shapeRendering",
  "stopColor",
  "stopOpacity",
  "strikethroughPosition",
  "strikethroughThickness",
  "strokeDasharray",
  "strokeDashoffset",
  "strokeLinecap",
  "strokeLinejoin",
  "strokeMiterlimit",
  "strokeOpacity",
  "strokeWidth",
  "textAnchor",
  "textDecoration",
  "textRendering",
  "transformOrigin",
  "underlinePosition",
  "underlineThickness",
  "unicodeBidi",
  "unicodeRange",
  "unitsPerEm",
  "vAlphabetic",
  "vHanging",
  "vIdeographic",
  "vMathematical",
  "vectorEffect",
  "vertAdvY",
  "vertOriginX",
  "vertOriginY",
  "wordSpacing",
  "writingMode",
  "xHeight",
]

/** attributes in a namespace (or with a digit), on any element */
const NAMED_ATTRIBUTES: Record<string, string> = {
  panose1: "panose-1",
  xlinkActuate: "xlink:actuate",
  xlinkArcrole: "xlink:arcrole",
  xlinkHref: "xlink:href",
  xlinkRole: "xlink:role",
  xlinkShow: "xlink:show",
  xlinkTitle: "xlink:title",
  xlinkType: "xlink:type",
  xmlBase: "xml:base",
  xmlLang: "xml:lang",
  xmlSpace: "xml:space",
  xmlnsXlink: "xmlns:xlink",
}

const BASE_PATCHES: RedactPatch[] = [
  {
    name: "block javascript: URLs (browser and hydration)",
    file: "dist/core/attributes.js",
    edits: [
      [
        "function attributeValue(name, value, attr) {\n",
        `${SANITIZE_URL}function attributeValue(name, value, attr) {\n  value = lgSanitizeURL(name, value);\n`,
      ],
    ],
  },
  {
    name: "block javascript: URLs (server)",
    file: "dist/server/escape.js",
    edits: [
      ["function escape(value, pattern) {\n", `${SANITIZE_URL}function escape(value, pattern) {\n`],
      [
        "  const htmlName = attributeName(name, isSvg);\n",
        "  value = lgSanitizeURL(name, value);\n  const htmlName = attributeName(name, isSvg);\n",
      ],
    ],
  },
  {
    name: "SVG attribute names (stopColor → stop-color, xlinkHref → xlink:href, …)",
    file: "dist/core/attributes.js",
    edits: [
      [
        "function attributeName(name, isSvg) {\n",
        `const LG_SVG_HYPHENATED = new Set(${JSON.stringify(SVG_HYPHENATED)});
const LG_NAMED_ATTRIBUTES = ${JSON.stringify(NAMED_ATTRIBUTES)};
function attributeName(name, isSvg) {
  if (Object.hasOwn(LG_NAMED_ATTRIBUTES, name))
    return LG_NAMED_ATTRIBUTES[name];
  if (isSvg && LG_SVG_HYPHENATED.has(name))
    return name.replace(/[A-Z]/g, (m) => "-" + m.toLowerCase());
`,
      ],
      [
        "  if (isSvg && /^(clip|fill|stroke)/.test(name) || /^(httpEquiv|acceptCharset|maskType)$/.test(name)) {\n",
        "  if (/^(httpEquiv|acceptCharset|maskType)$/.test(name)) {\n",
      ],
    ],
  },
  {
    name: "namespaced SVG attributes in the browser (xlink:href, xml:lang)",
    file: "dist/dom/dom.js",
    edits: [
      [
        `  const value = attributeValue(name, next, attr);
  if (value === null)
    el.removeAttribute(attr);
  else
    el.setAttribute(attr, value);
}`,
        `  const value = attributeValue(name, next, attr);
  const lgNs = attr.startsWith("xlink:") ? "http://www.w3.org/1999/xlink" : attr.startsWith("xml:") ? "http://www.w3.org/XML/1998/namespace" : attr.startsWith("xmlns:") ? "http://www.w3.org/2000/xmlns/" : null;
  if (value === null)
    lgNs ? el.removeAttributeNS(lgNs, attr.slice(attr.indexOf(":") + 1)) : el.removeAttribute(attr);
  else
    lgNs ? el.setAttributeNS(lgNs, attr, value) : el.setAttribute(attr, value);
}`,
      ],
    ],
  },
  {
    name: "style values on the server (no px for CSS custom properties, no empty or boolean values)",
    file: "dist/server/escape.js",
    edits: [
      [
        "    if (v == null || v === false)\n      continue;\n",
        '    if (v == null || typeof v === "boolean" || v === "")\n      continue;\n',
      ],
      [
        '    const value = typeof v === "number" && !UNITLESS_STYLE.test(key) && v !== 0 ? v + "px" : v;\n',
        '    const value = typeof v === "number" && !key.startsWith("--") && !UNITLESS_STYLE.test(key) && v !== 0 ? v + "px" : v;\n',
      ],
    ],
  },
  {
    name: "<!-- in inline scripts (escaped only next to <script, like the HTML parser needs)",
    file: "dist/server/escape.js",
    edits: [
      [
        `function escapeScript(value) {
  return value.replace(/<\\/(script|style)/gi, "<\\\\/$1").replace(/<!--/g, "<\\\\!--");
}`,
        `function escapeScript(value) {
  const lgEscaped = value.replace(/<\\/(script|style)/gi, "<\\\\/$1");
  return /<script/i.test(lgEscaped) ? lgEscaped.replace(/<!--/g, "<\\\\!--") : lgEscaped;
}`,
      ],
    ],
  },
  {
    name: "inline <script> elements created in the browser do not run (like React)",
    file: "dist/dom/dom.js",
    edits: [
      [
        "function createHostNode(type, isSvg, owner = document) {\n",
        `function createHostNode(type, isSvg, owner = document) {
  if (type === "script" && !isSvg) {
    const lgDiv = owner.createElement("div");
    lgDiv.innerHTML = "<script><\\/script>";
    return lgDiv.removeChild(lgDiv.firstChild);
  }
`,
      ],
    ],
  },
]

/** applied in this order (a file's patches must not edit the same code) */
export const REDACT_PATCHES: RedactPatch[] = [
  ...BASE_PATCHES,
  ...controlledInputs,
  ...classComponents,
  ...hydration,
  ...portalEvents,
  ...effectsOrder,
  ...documentMetadata,
]

/** `dist/core/attributes.js` for a file of the @tanstack/redact package, else undefined */
const REDACT_FILE = /[\\/]@tanstack[\\/]redact[\\/](dist[\\/][^?#]+\.js)(?:[?#].*)?$/
export const REDACT_FILE_FILTER = /[\\/]@tanstack[\\/]redact[\\/]dist[\\/][^?#]+\.js(?:[?#].*)?$/

export function redactPackageFile(id: string): string | undefined {
  const m = REDACT_FILE.exec(id)
  return m ? m[1]!.replace(/\\/g, "/") : undefined
}

const warned = new Set<string>()

/** The directory of the @tanstack/redact package a file belongs to (`id`: its path or URL). */
function redactRoot(id: string): string | undefined {
  const filePath = id.startsWith("file:") ? fileURLToPath(id) : id.replace(/[?#].*$/, "")
  return /^(.*[\\/]@tanstack[\\/]redact)[\\/]dist[\\/]/.exec(filePath)?.[1]
}

function redactVersion(id: string): string {
  try {
    return JSON.parse(fs.readFileSync(path.join(redactRoot(id)!, "package.json"), "utf8")).version
  } catch {
    return "?"
  }
}

const occurrences = (code: string, text: string) => code.split(text).length - 1

const groupResults = new Map<string, boolean>()

/**
 * Whether every patch of a group applies to its (original) file of this Redact package: the
 * patches of a group are applied all or none, also when their files are loaded in different
 * processes.
 */
function groupApplies(group: string, id: string): boolean {
  const root = redactRoot(id)
  if (!root) return false
  const key = `${root}\0${group}`
  let applies = groupResults.get(key)
  if (applies === undefined) {
    applies = REDACT_PATCHES.filter((p) => p.group === group).every((patch) => {
      try {
        const original = fs.readFileSync(path.join(root, patch.file), "utf8")
        return patch.edits.every(([from]) => occurrences(original, from) === 1)
      } catch {
        return false
      }
    })
    groupResults.set(key, applies)
  }
  return applies
}

/**
 * Redact's file with little-gatsby's patches applied, or undefined when no patch is for this file
 * (`id`: its path or URL). `warn` reports a patch that does not apply (once per patch).
 */
export function patchRedactFile(
  id: string,
  code: string,
  warn: (message: string) => void = console.warn,
): string | undefined {
  const file = redactPackageFile(id)
  if (!file) return undefined
  const patches = REDACT_PATCHES.filter((p) => p.file === file)
  if (!patches.length) return undefined
  let out = code
  for (const patch of patches) {
    const matches = patch.edits.every(([from]) => occurrences(out, from) === 1)
    const groupOk = !patch.group || groupApplies(patch.group, id)
    if (matches && groupOk) {
      for (const [from, to] of patch.edits) out = out.replace(from, () => to)
    } else if (!warned.has(patch.name)) {
      warned.add(patch.name)
      const why = matches ? "another file of its group has changed" : `${file} has changed`
      warn(
        `TanStack Redact ${redactVersion(id)}: little-gatsby-redact could not apply its fix "${patch.name}" (${why}), so that difference to React is back.`,
      )
    }
  }
  // the source map is of the original file
  return out.replace(/\n\/\/# sourceMappingURL=\S+\s*$/, "\n")
}
