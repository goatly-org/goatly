import type { RedactPatch } from "../redact-patches"

/** Passive effects (useEffect) and their cleanups run child before parent, like React. */
export const patches: RedactPatch[] = []
