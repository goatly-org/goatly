import type { RedactPatch } from "../redact-patches"

/** Hydration like React 19: attribute, style and dangerouslySetInnerHTML differences keep the server DOM instead of re-creating the page; suppressHydrationWarning also covers text. */
export const patches: RedactPatch[] = []
