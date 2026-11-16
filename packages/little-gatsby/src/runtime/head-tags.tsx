import { createContext, useContext, useLayoutEffect, useEffect } from "react"

/**
 * `<html>` / `<body>` elements rendered inside a `Head` export are compiled to these
 * components: React 19 treats `<html>`/`<body>` as document singletons, and React 18 would render
 * real `<html>`/`<body>` elements inside the Head container. They also feed the server-side
 * collector.
 */
export interface HtmlAttributeCollector {
  html: Record<string, any>
  body: Record<string, any>
}

export const HtmlAttributeCollectorContext = createContext<HtmlAttributeCollector | null>(null)

const useIsoLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect

function toDomAttribute(name: string): string {
  if (name === "className") return "class"
  if (name === "htmlFor") return "for"
  return name
}

function useDocumentAttributes(target: "html" | "body", props: Record<string, any>) {
  const collector = useContext(HtmlAttributeCollectorContext)
  if (collector) Object.assign(collector[target], props)
  const serialized = JSON.stringify(props)
  useIsoLayoutEffect(() => {
    const el = target === "html" ? document.documentElement : document.body
    const applied: Array<[string, string | null]> = []
    for (const [key, value] of Object.entries(props)) {
      if (key === "children" || value === undefined || value === null || value === false) continue
      const attr = toDomAttribute(key)
      applied.push([attr, el.getAttribute(attr)])
      if (key === "style" && typeof value === "object") {
        el.setAttribute(
          "style",
          Object.entries(value)
            .map(([k, v]) => `${k.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}:${v}`)
            .join(";"),
        )
      } else el.setAttribute(attr, value === true ? "" : String(value))
    }
    return () => {
      for (const [attr, previous] of applied) {
        if (previous === null) el.removeAttribute(attr)
        else el.setAttribute(attr, previous)
      }
    }
  }, [serialized])
}

export function HtmlAttributes(props: Record<string, any>) {
  useDocumentAttributes("html", props)
  return null
}

export function BodyAttributes(props: Record<string, any>) {
  useDocumentAttributes("body", props)
  return null
}
