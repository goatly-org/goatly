// core's runtime modules, which little-gatsby resolves for renderer runtime modules (a Vite alias)
declare module "little-gatsby/runtime/preamble" {
  export function splitPreamble(html: string): { preamble: string; body: string }
}
