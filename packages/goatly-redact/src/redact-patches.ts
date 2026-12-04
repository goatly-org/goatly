import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { patches as classComponents } from "./redact-patches/class-components"
import { patches as controlledInputs } from "./redact-patches/controlled-inputs"
import { patches as documentMetadata } from "./redact-patches/document-metadata"
import { patches as effectsOrder } from "./redact-patches/effects-order"
import { patches as hydration } from "./redact-patches/hydration"
import { patches as portalEvents } from "./redact-patches/portal-events"
import { patches as useId } from "./redact-patches/use-id"

/**
 * Fixes for gaps of TanStack Redact (0.3) compared to React, applied to Redact's published files
 * wherever they are loaded: by Vite (browser bundle, SSR bundle, dev client), and by the renderer's
 * Node hooks on Node and Bun (dev SSR, Node code; see renderer.ts and vite.ts) – like Redact's own
 * Vite plugin rewrites its runtime for React 18.
 *
 * Each patch is a list of exact edits of one file. A patch is applied only if every edit's text
 * occurs exactly once; otherwise (another Redact version) it is skipped with a warning, and the
 * file is used as it is. Patched code is self-contained per file: a skipped patch leaves code that
 * still parses and links. It is not always independent in behaviour, though: when the browser
 * hydrates the server's HTML, a server half and a browser half of a fix only work together. Those
 * share a `group`, and which patches apply is decided for the whole Redact package (all its patched
 * files are checked, see `applicablePatches`): when one patch of a group cannot be applied, the
 * other patches of the group are left out too, in every file.
 */
export interface RedactPatch {
  /** what it fixes, for the warning */
  name: string
  /** file in the @tanstack/redact package */
  file: string
  edits: Array<[from: string, to: string]>
  /**
   * Patches that only work together (e.g. a server half and the browser half that hydrates its
   * output) share a group (any name): they are applied all or none, for the whole package.
   */
  group?: string
}

/** React's check for `javascript:` URLs (react-dom-bindings sanitizeURL), as a JS source snippet */
// (React sanitizes `data` only on <object>, the one element it is an attribute of; neither file
// knows the tag here, and blocking a javascript: URL in `data` elsewhere does no harm. data-* stays
// as it is.)
const SANITIZE_URL = `const GOATLY_URL_PROPS = /^(href|src|action|formAction|xlinkHref|data)$/;
const GOATLY_JAVASCRIPT_URL = /^[\\u0000-\\u001F ]*j[\\r\\n\\t]*a[\\r\\n\\t]*v[\\r\\n\\t]*a[\\r\\n\\t]*s[\\r\\n\\t]*c[\\r\\n\\t]*r[\\r\\n\\t]*i[\\r\\n\\t]*p[\\r\\n\\t]*t[\\r\\n\\t]*:/i;
function goatlySanitizeURL(name, value) {
  return value != null && typeof value !== "boolean" && typeof value !== "function" && typeof value !== "symbol" && GOATLY_URL_PROPS.test(name) && GOATLY_JAVASCRIPT_URL.test("" + value) ? "javascript:throw new Error('React has blocked a javascript: URL as a security precaution.')" : value;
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
        `${SANITIZE_URL}function attributeValue(name, value, attr) {\n  value = goatlySanitizeURL(name, value);\n`,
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
        "  value = goatlySanitizeURL(name, value);\n  const htmlName = attributeName(name, isSvg);\n",
      ],
    ],
  },
  {
    name: "SVG attribute names (stopColor → stop-color, xlinkHref → xlink:href, …)",
    file: "dist/core/attributes.js",
    edits: [
      [
        "function attributeName(name, isSvg) {\n",
        `const GOATLY_SVG_HYPHENATED = new Set(${JSON.stringify(SVG_HYPHENATED)});
const GOATLY_NAMED_ATTRIBUTES = ${JSON.stringify(NAMED_ATTRIBUTES)};
function attributeName(name, isSvg) {
  if (Object.hasOwn(GOATLY_NAMED_ATTRIBUTES, name))
    return GOATLY_NAMED_ATTRIBUTES[name];
  if (isSvg && GOATLY_SVG_HYPHENATED.has(name))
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
  const goatlyNs = attr.startsWith("xlink:") ? "http://www.w3.org/1999/xlink" : attr.startsWith("xml:") ? "http://www.w3.org/XML/1998/namespace" : attr.startsWith("xmlns:") ? "http://www.w3.org/2000/xmlns/" : null;
  if (value === null)
    goatlyNs ? el.removeAttributeNS(goatlyNs, attr.slice(attr.indexOf(":") + 1)) : el.removeAttribute(attr);
  else
    goatlyNs ? el.setAttributeNS(goatlyNs, attr, value) : el.setAttribute(attr, value);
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
  const goatlyEscaped = value.replace(/<\\/(script|style)/gi, "<\\\\/$1");
  return /<script/i.test(goatlyEscaped) ? goatlyEscaped.replace(/<!--/g, "<\\\\!--") : goatlyEscaped;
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
    const goatlyDiv = owner.createElement("div");
    goatlyDiv.innerHTML = "<script><\\/script>";
    return goatlyDiv.removeChild(goatlyDiv.firstChild);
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
  ...useId,
]

/** a file of the @tanstack/redact package: its directory and the file in it (`dist/…`) */
const REDACT_FILE = /^([^?]*[\\/]@tanstack[\\/]redact)[\\/](dist[\\/][^?#]+\.js)(?:[?#].*)?$/
/** Redact's files under a `@tanstack/redact` directory (as package managers install it) */
export const REDACT_FILE_FILTER = /[\\/]@tanstack[\\/]redact[\\/]dist[\\/][^?#]+\.js(?:[?#].*)?$/

/**
 * Redact packages in other directories (a linked or workspace checkout, e.g.
 * `"@tanstack/redact": "link:../redact/packages/redact"`), registered by `registerRedactEntry`:
 * the directory with `/` separators → the directory.
 */
const linkedRoots = new Map<string, string>()
const checkedEntryDirs = new Set<string>()

const slashes = (p: string) => p.replace(/\\/g, "/")

/**
 * A directory as a key: on Windows Vite spells a path `C:/…` and Node's file URLs give `C:\…` (or
 * `c:\…`), for the same package
 */
const pathKey = (p: string) => slashes(p).replace(/^[A-Z]:\//, (drive) => drive.toLowerCase())

/** the package directory and `dist/…` for a file of a Redact package (its path or file URL) */
function matchRedactFile(id: string): { root: string; file: string } | undefined {
  if (id.startsWith("file:"))
    try {
      id = fileURLToPath(id)
    } catch {
      return undefined
    }
  const m = REDACT_FILE.exec(id)
  if (m) return { root: m[1]!, file: slashes(m[2]!) }
  if (!linkedRoots.size) return undefined
  const clean = slashes(id.replace(/[?#].*$/, ""))
  if (!clean.endsWith(".js")) return undefined
  for (const [key, root] of linkedRoots)
    if (clean.startsWith(key + "/dist/")) return { root, file: clean.slice(key.length + 1) }
  return undefined
}

/** `dist/core/attributes.js` for a file of the @tanstack/redact package, else undefined */
export function redactPackageFile(id: string): string | undefined {
  return matchRedactFile(id)?.file
}

/** whether `id` (a path or file URL) is a file of a Redact package (loaders' filters) */
export function isRedactFile(id: string): boolean {
  return REDACT_FILE_FILTER.test(id) || (linkedRoots.size > 0 && matchRedactFile(id) !== undefined)
}

/**
 * A RegExp for Redact's files, for loaders that filter with one (Vite, Bun). It also covers the
 * linked Redact packages registered so far (call `redactFiles` first).
 */
export function redactFileFilter(): RegExp {
  if (!linkedRoots.size) return REDACT_FILE_FILTER
  const sep = String.raw`[\\/]`
  const roots = [...linkedRoots.keys()].map((root) =>
    root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\//g, sep),
  )
  return new RegExp(
    `${REDACT_FILE_FILTER.source}|^(?:${roots.join("|")})${sep}dist${sep}[^?#]+\\.js(?:[?#].*)?$`,
  )
}

/** the directory of the @tanstack/redact package that `dir` is in */
function redactPackageDirectory(dir: string): string | undefined {
  for (;;) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"))
      if (pkg?.name === "@tanstack/redact") return dir
    } catch {}
    const parent = path.dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

/** (per thread, and per Redact package for the warnings about a patch) */
const warned = new Set<string>()

/** reports a fix that cannot be applied (the renderer passes goatly's reporter) */
export type Warn = (message: string) => void

function warnOnce(warn: Warn, key: string, message: string) {
  if (warned.has(key)) return
  warned.add(key)
  warn(message)
}

/**
 * For the real path of each of Redact's entry points (see `redactFiles`): the files of a Redact
 * package that is not in a `@tanstack/redact` directory are recognised by its directory from then
 * on. Warns when an entry point is not recognised, as its fixes would be missing.
 */
export function registerRedactEntry(file: string, warn: Warn = console.warn): void {
  if (REDACT_FILE.test(file)) return
  const dir = path.dirname(file)
  if (checkedEntryDirs.has(dir)) return
  checkedEntryDirs.add(dir)
  const root = redactPackageDirectory(dir)
  if (root) linkedRoots.set(slashes(root), root)
  if (matchRedactFile(file)) return
  // (once per package, not per entry point: they are in several directories, dist/react, dist/dom, …)
  const pkg = root ?? /^(.*)[\\/]dist[\\/]/.exec(file)?.[1] ?? dir
  warnOnce(
    warn,
    `entry\0${pathKey(pkg)}`,
    `TanStack Redact at ${pkg}: @goatly/redact does not recognise the files of this package (${file}, …), so its fixes of Redact are not applied there and those differences to React are back.`,
  )
}

function redactVersion(root: string): string {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version ?? "?"
  } catch {
    return "?"
  }
}

const occurrences = (code: string, text: string) => code.split(text).length - 1
const fits = (code: string, patch: RedactPatch) =>
  patch.edits.every(([from]) => occurrences(code, from) === 1)

function applyEdits(code: string, patch: RedactPatch): string {
  let out = code
  for (const [from, to] of patch.edits) out = out.replace(from, () => to)
  return out
}

/** (by `pathKey` of the package directory) */
const applicableByRoot = new Map<string, Set<RedactPatch>>()

/**
 * The patches to apply to the Redact package in `root`: those whose edits fit its files (read from
 * disk and checked file by file, in the order `patchRedactFile` applies them), except every patch
 * of a group in which one does not fit – the server and browser halves of a fix only work
 * together. Warns once for each patch left out, and once for a group.
 */
function applicablePatches(root: string, warn: Warn): Set<RedactPatch> {
  const key = pathKey(root)
  const cached = applicableByRoot.get(key)
  if (cached) return cached
  const files = new Map<string, string | undefined>()
  for (const file of new Set(REDACT_PATCHES.map((p) => p.file)))
    try {
      files.set(file, fs.readFileSync(path.join(root, file), "utf8"))
    } catch {
      files.set(file, undefined)
    }
  /** the patches that fit, when those of the groups `off` are left out */
  const fitting = (off: ReadonlyMap<string, unknown>) => {
    const fit = new Set<RedactPatch>()
    for (const [file, original] of files) {
      let code = original
      if (code === undefined) continue
      for (const patch of REDACT_PATCHES) {
        if (patch.file !== file || (patch.group !== undefined && off.has(patch.group))) continue
        if (!fits(code, patch)) continue
        code = applyEdits(code, patch)
        fit.add(patch)
      }
    }
    return fit
  }
  // A group is turned off when one of its patches does not fit. The patches after the group's in
  // the same files are then checked again without its edits, until no other group is turned off.
  const fitWithAll = fitting(new Map())
  const off = new Map<string, RedactPatch[]>() // group → its patches that do not fit
  let applicable = fitWithAll
  for (;;) {
    const failed = new Map<string, RedactPatch[]>()
    for (const patch of REDACT_PATCHES)
      if (patch.group !== undefined && !off.has(patch.group) && !applicable.has(patch))
        failed.set(patch.group, [...(failed.get(patch.group) ?? []), patch])
    if (!failed.size) break
    for (const [group, patches] of failed) off.set(group, patches)
    applicable = fitting(off)
  }
  const version = redactVersion(root)
  const failure = (p: RedactPatch) =>
    `"${p.name}" (${
      files.get(p.file) === undefined
        ? `${p.file} is missing`
        : fitWithAll.has(p)
          ? `it builds on a fix in ${p.file} that is turned off`
          : `${p.file} has changed`
    })`
  for (const patch of REDACT_PATCHES)
    if (patch.group === undefined && !applicable.has(patch))
      warnOnce(
        warn,
        `${key}\0${patch.name}`,
        `TanStack Redact ${version}: @goatly/redact could not apply its fix ${failure(patch)}, so that difference to React is back.`,
      )
  for (const [group, failed] of off) {
    const others = REDACT_PATCHES.filter((p) => p.group === group && !failed.includes(p))
    warnOnce(
      warn,
      `${key}\0group\0${group}`,
      `TanStack Redact ${version}: @goatly/redact could not apply its ${failed.length > 1 ? "fixes" : "fix"} ${failed.map(failure).join(", ")}. Its fixes "${group}" only work together, so their server and browser halves are turned off together${others.length ? ` (also ${others.map((p) => `"${p.name}"`).join(", ")})` : ""}, and that difference to React is back.`,
    )
  }
  applicableByRoot.set(key, applicable)
  return applicable
}

/** the comment that links Redact's source map, which is of the original file */
export const SOURCE_MAP_COMMENT = /\n\/\/# sourceMappingURL=\S+\s*$/

/**
 * Redact's file with @goatly/redact's patches applied, and the edits made (in that order), or
 * undefined when no patch is for this file (`id`: its path or URL).
 */
export function applyRedactPatches(
  id: string,
  code: string,
  warn: Warn = console.warn,
): { code: string; edits: Array<[from: string, to: string]> } | undefined {
  const match = matchRedactFile(id)
  if (!match) return undefined
  const patches = REDACT_PATCHES.filter((p) => p.file === match.file)
  if (!patches.length) return undefined
  const applicable = applicablePatches(match.root, warn)
  let out = code
  const edits: Array<[from: string, to: string]> = []
  for (const patch of patches) {
    if (!applicable.has(patch)) continue
    // (the code can differ from the file on disk, e.g. when another plugin changed it)
    if (fits(out, patch)) {
      out = applyEdits(out, patch)
      edits.push(...patch.edits)
    } else
      warnOnce(
        warn,
        `${pathKey(match.root)}\0${patch.name}`,
        `TanStack Redact ${redactVersion(match.root)}: @goatly/redact could not apply its fix "${patch.name}" (${match.file} has changed), so that difference to React is back.`,
      )
  }
  return { code: out.replace(SOURCE_MAP_COMMENT, "\n"), edits }
}

/**
 * Redact's file with @goatly/redact's patches applied, or undefined when no patch is for this
 * file (`id`: its path or URL). `warn` reports a fix that cannot be applied (once).
 */
export function patchRedactFile(
  id: string,
  code: string,
  warn: Warn = console.warn,
): string | undefined {
  return applyRedactPatches(id, code, warn)?.code
}
