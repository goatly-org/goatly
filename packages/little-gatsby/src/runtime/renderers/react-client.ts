import { createRoot, hydrateRoot } from "react-dom/client"
import type { RendererClient } from "./types"

export const mount: RendererClient["mount"] = (element, container, { onRecoverableError }) => {
  if (container.hasChildNodes()) hydrateRoot(container, element, { onRecoverableError })
  else createRoot(container).render(element)
}
