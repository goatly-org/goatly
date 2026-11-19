import type { RendererClient } from "little-gatsby/node"
// (React specifiers: Redact's browser plugin resolves them, with the preset and features of redact())
import { createRoot, hydrateRoot } from "react-dom/client"
import { hydrationIssueKind } from "./hydration-kind"

export const mount: RendererClient["mount"] = (
  element,
  container,
  { onRecoverableError, onCaughtError, onUncaughtError },
) => {
  if (container.hasChildNodes())
    hydrateRoot(container, element as any, {
      onRecoverableError: (error: unknown, info?: { componentStack?: string }) =>
        onRecoverableError(error, { ...info, kind: hydrationIssueKind(error) }),
      onCaughtError,
      onUncaughtError,
    })
  else createRoot(container, { onCaughtError, onUncaughtError }).render(element as any)
}
