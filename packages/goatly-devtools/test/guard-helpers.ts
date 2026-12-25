// shared by the static guards (guard.test.ts, offline-guard.test.ts)

/** the code without comments (strings kept) */
export function stripComments(code: string) {
  let out = ""
  for (let i = 0; i < code.length; i++) {
    const c = code[i]!
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1
      while (j < code.length && code[j] !== c) j += code[j] === "\\" ? 2 : 1
      out += code.slice(i, j + 1)
      i = j
    } else if (c === "/" && code[i + 1] === "/") {
      while (i < code.length && code[i] !== "\n") i++
      out += "\n"
    } else if (c === "/" && code[i + 1] === "*") {
      const end = code.indexOf("*/", i + 2)
      out += code.slice(i, end === -1 ? code.length : end + 2).replace(/[^\n]/g, "")
      i = end === -1 ? code.length : end + 1
    } else out += c
  }
  return out
}

/**
 * The code (comments stripped) with the text of its strings and regular expressions blanked
 * (`${…}` in templates kept)
 */
export function blankStrings(code: string) {
  let out = ""
  for (let i = 0; i < code.length; i++) {
    const c = code[i]!
    // (a regular expression: after an operator, a bracket or `return`, not after a value)
    if (c === "/" && /(^|[(,=:[!&|?{};+\-*%<>~^]|\breturn)\s*$/.test(out.slice(-20))) {
      let j = i + 1
      let inClass = false
      for (; j < code.length && code[j] !== "\n"; j++) {
        if (code[j] === "\\") j++
        else if (code[j] === "[") inClass = true
        else if (code[j] === "]") inClass = false
        else if (code[j] === "/" && !inClass) break
      }
      out += `/${" ".repeat(Math.max(0, j - i - 1))}${code[j] === "/" ? "/" : ""}`
      i = code[j] === "/" ? j : j - 1
      continue
    }
    if (c !== '"' && c !== "'" && c !== "`") {
      out += c
      continue
    }
    out += c
    let j = i + 1
    while (j < code.length && code[j] !== c) {
      if (c === "`" && code[j] === "$" && code[j + 1] === "{") {
        let depth = 0
        const start = j
        for (; j < code.length; j++)
          if (code[j] === "{") depth++
          else if (code[j] === "}" && --depth === 0) break
        out += code.slice(start, j + 1)
        j++
        continue
      }
      const n = code[j] === "\\" ? 2 : 1
      out += code.slice(j, j + n).replace(/[^\n]/g, " ")
      j += n
    }
    out += code[j] ?? ""
    i = j
  }
  return out
}

/** the 1-based line of an index in the code */
export const lineOf = (code: string, index: number) => code.slice(0, index).split("\n").length

/** whether every name in `{ … }` is a `type` name */
const hasOnlyTypeNames = (names: string) =>
  /^\{[^}]*\}$/.test(names) &&
  names
    .slice(1, -1)
    .split(",")
    .map((name) => name.trim())
    .every((name) => !name || /^type\s+\w+(\s+as\s+\w+)?$/.test(name))

/** the static imports and re-exports (`export … from`) of the code (comments stripped) */
export const importsOf = (code: string) =>
  [
    ...code.matchAll(
      /^\s*(import|export)\s*(type\s+)?(?:([^"'`;]*?)\s*from\s*)?["'`]([^"'`]+)["'`]/gm,
    ),
  ].map((m) => {
    const [, kind, type, names = "", specifier = ""] = m
    return {
      index: m.index,
      text: names ? `${kind} ${names} from "${specifier}"` : `import "${specifier}"`,
      // (`import type`, or only `type` names)
      typeOnly: Boolean(type) || hasOnlyTypeNames(names),
      names,
      specifier,
      reexport: kind === "export",
    }
  })

/** fs other than `import fs from "node:fs"`, or a module that runs other code or processes */
export const forbiddenImport = ({ specifier, names, reexport }: ReturnType<typeof importsOf>[0]) =>
  (/^(node:)?fs(\/|$)/.test(specifier) &&
    (specifier !== "node:fs" || names !== "fs" || reexport)) ||
  /^(node:)?(child_process|worker_threads|cluster|module|vm)$/.test(specifier)

/**
 * Uses of fs other than `fs.member` (destructured, renamed, `fs[…]`, passed on) and the APIs that
 * reach fs or other modules around an import: createRequire, getBuiltinModule, process.binding.
 * `code` has its comments stripped.
 */
export function indirectFs(code: string): { index: number; what: string }[] {
  // (the import lines blanked: their binding is checked as an import)
  const scan = blankStrings(code).replace(
    /^[ \t]*(import|export)\s[^;"'`]*?\bfrom\s*["'`][^"'`]*["'`]/gm,
    (line) => " ".repeat(line.length),
  )
  const found: { index: number; what: string }[] = []
  for (const m of scan.matchAll(/(?<![\w$.])fs\b(?!\s*\.\s*[\w$])/g))
    found.push({ index: m.index, what: "fs other than fs.member" })
  for (const m of scan.matchAll(/\b(getBuiltinModule|createRequire)\b/g))
    found.push({ index: m.index, what: m[1]! })
  for (const m of scan.matchAll(/\bprocess\s*\.\s*(binding|_linkedBinding|dlopen)\b/g))
    found.push({ index: m.index, what: `process.${m[1]}` })
  for (const m of scan.matchAll(/\bReflect\s*\.\s*construct\b/g))
    found.push({ index: m.index, what: "Reflect.construct" })
  return found
}
