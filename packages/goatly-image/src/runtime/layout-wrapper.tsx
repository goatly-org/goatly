import type { FunctionComponent, PropsWithChildren } from "react"
import type { Layout } from "./image-utils"

export interface ILayoutWrapperProps {
  layout: Layout
  width: number
  height: number
}

/**
 * Server-rendered images get their src and srcset from data-src and data-srcset as soon as the
 * HTML is parsed, where the browser lazy-loads images itself (before the page hydrates)
 */
export const NATIVE_LOADING_SCRIPT = `if(typeof HTMLImageElement!=="undefined"&&"loading"in HTMLImageElement.prototype){for(const i of document.querySelectorAll("img[data-main-image]")){if(i.dataset.src){i.setAttribute("src",i.dataset.src);i.removeAttribute("data-src")}if(i.dataset.srcset){i.setAttribute("srcset",i.dataset.srcset);i.removeAttribute("data-srcset")}for(const s of i.parentNode.querySelectorAll("source[data-srcset]")){s.setAttribute("srcset",s.dataset.srcset);s.removeAttribute("data-srcset")}if(i.complete){i.style.opacity=1;const w=i.closest("[data-gatsby-image-wrapper]"),p=w&&w.querySelector("[data-placeholder-image]");if(p)p.style.opacity=0}}}`

const NativeScriptLoading: FunctionComponent = () => (
  <script type="module" dangerouslySetInnerHTML={{ __html: NATIVE_LOADING_SCRIPT }} />
)

const svgSizer = (width: number, height: number) =>
  `data:image/svg+xml;charset=utf-8,%3Csvg%20height='${height}'%20width='${width}'%20xmlns='http://www.w3.org/2000/svg'%20version='1.1'%3E%3C/svg%3E`

/** the element that gives the wrapper its size, as HTML */
export function getSizer(layout: Layout, width: number, height: number): string {
  if (layout === `fullWidth`) {
    return `<div aria-hidden="true" style="padding-top: ${(height / width) * 100}%;"></div>`
  }
  if (layout === `constrained`) {
    return `<div style="max-width: ${width}px; display: block;"><img alt="" role="presentation" aria-hidden="true" src="${svgSizer(width, height)}" style="max-width: 100%; display: block; position: static;"></div>`
  }
  return ``
}

const Sizer: FunctionComponent<ILayoutWrapperProps> = function Sizer({ layout, width, height }) {
  if (layout === `fullWidth`) {
    return <div aria-hidden style={{ paddingTop: `${(height / width) * 100}%` }} />
  }
  if (layout === `constrained`) {
    return (
      <div style={{ maxWidth: width, display: `block` }}>
        <img
          alt=""
          role="presentation"
          aria-hidden="true"
          src={svgSizer(width, height)}
          style={{ maxWidth: `100%`, display: `block`, position: `static` }}
        />
      </div>
    )
  }
  return null
}

/** (server rendering) */
export const LayoutWrapper: FunctionComponent<PropsWithChildren<ILayoutWrapperProps>> =
  function LayoutWrapper({ children, ...props }) {
    return (
      <>
        <Sizer {...props} />
        {children}
        <NativeScriptLoading />
      </>
    )
  }
