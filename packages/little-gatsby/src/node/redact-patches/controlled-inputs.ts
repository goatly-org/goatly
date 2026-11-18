import type { RedactPatch } from "../redact-patches"

/** Controlled inputs, textareas, selects and checkboxes are restored to their controlled value after an event whose handler did not accept the change (React's restoreControlledState). */
export const patches: RedactPatch[] = []
