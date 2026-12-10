import type { RendererClient } from "goatly/node"
import { hydrate, render, type ComponentChild } from "preact"

/**
 * Hydrates the server markup with Preact, or renders into an empty container. Preact has no root
 * options: hydration mismatches are fixed silently (text is corrected, attributes are kept as the
 * server wrote them), so `onRecoverableError` is never called, and errors an error boundary catches
 * are not reported to `onCaughtError`. An error no boundary catches while the page hydrates or first
 * renders goes to `onUncaughtError` when a plugin implements it.
 */
export const mount: RendererClient["mount"] = (element, container, { onUncaughtError }) => {
  try {
    if (container.hasChildNodes()) hydrate(element as ComponentChild, container)
    else render(element as ComponentChild, container)
  } catch (error) {
    if (!onUncaughtError) throw error
    onUncaughtError(error, { componentStack: null })
  }
}
