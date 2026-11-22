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

/** the 1-based line of an index in the code */
export const lineOf = (code: string, index: number) => code.slice(0, index).split("\n").length
