// core's runtime modules, which goatly resolves for renderer runtime modules (a Vite alias)
declare module "goatly/runtime/head-markup" {
  export function escapeRawText(text: string, tag: "script" | "style"): string
}

// Prefresh's runtime (no types of its own): @prefresh/core sets up `self.__PREFRESH__`
declare module "@prefresh/core"
declare module "@prefresh/utils" {
  /** Swaps the components registered again since the last flush in the mounted Preact tree. */
  export function flush(): void
}
