// core's runtime modules, which goatly resolves for renderer runtime modules (a Vite alias)
declare module "goatly/runtime/preamble" {
  export function splitPreamble(html: string): { preamble: string; body: string }
}
