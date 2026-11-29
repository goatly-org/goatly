import { createRoot, hydrateRoot } from "react-dom/client"
import type { RendererClient } from "./types"

// (react-dom 18 has no onCaughtError / onUncaughtError and ignores them)
export const mount: RendererClient["mount"] = (
  element,
  container,
  { onRecoverableError, onCaughtError, onUncaughtError },
) => {
  if (container.hasChildNodes())
    hydrateRoot(container, element, { onRecoverableError, onCaughtError, onUncaughtError })
  else createRoot(container, { onCaughtError, onUncaughtError }).render(element)
}
