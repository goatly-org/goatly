import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { App } from "./app"
import "./style.css"

followParentTheme()

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)

// in the DevTools dock, follow the host's "dark" class (same origin); otherwise the system theme
function followParentTheme() {
  let host: HTMLElement
  try {
    if (window.parent === window) return
    host = window.parent.document.documentElement
  } catch {
    return
  }
  const sync = () => {
    const dark = host.classList.contains("dark")
    document.documentElement.classList.toggle("dark", dark)
    document.documentElement.classList.toggle("light", !dark && host.classList.contains("light"))
  }
  sync()
  new MutationObserver(sync).observe(host, { attributes: true, attributeFilter: ["class"] })
}
