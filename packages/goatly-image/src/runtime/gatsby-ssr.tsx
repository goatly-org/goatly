import type { ReactNode } from "react"

/** the images' styles (GatsbyImage leaves them out when the plugin is in gatsby-config) */
const STYLE = `.gatsby-image-wrapper{position:relative;overflow:hidden}.gatsby-image-wrapper picture.object-fit-polyfill{position:static!important}.gatsby-image-wrapper img{bottom:0;height:100%;left:0;margin:0;max-width:none;padding:0;position:absolute;right:0;top:0;width:100%;object-fit:cover}.gatsby-image-wrapper [data-main-image]{opacity:0;transform:translateZ(0);transition:opacity .25s linear;will-change:opacity}.gatsby-image-wrapper-constrained{display:inline-block;vertical-align:top}`

const NOSCRIPT_STYLE = `<style>.gatsby-image-wrapper noscript [data-main-image]{opacity:1!important}.gatsby-image-wrapper [data-placeholder-image]{opacity:0!important}</style>`

/** fades in a server-rendered image the browser has loaded, before the page is hydrated */
const LOAD_SCRIPT = `const e="undefined"!=typeof HTMLImageElement&&"loading"in HTMLImageElement.prototype;e&&document.body.addEventListener("load",(function(e){const t=e.target;if(void 0===t.dataset.mainImage)return;if(void 0===t.dataset.gatsbyImageSsr)return;const a=t.closest("[data-gatsby-image-wrapper]");if(!a)return;const o=a.querySelector("[data-placeholder-image]"),r=new Image;r.src=t.currentSrc,r.decode().catch((()=>{})).then((()=>{t.style.opacity=1,o&&(o.style.opacity=0,o.style.transition="opacity 500ms linear")}))}),!0);`

export function onRenderBody({
  setHeadComponents,
}: {
  setHeadComponents: (components: ReactNode[]) => void
}): void {
  setHeadComponents([
    <style key="gatsby-image-style" dangerouslySetInnerHTML={{ __html: STYLE }} />,
    <noscript
      key="gatsby-image-style-noscript"
      dangerouslySetInnerHTML={{ __html: NOSCRIPT_STYLE }}
    />,
    <script
      key="gatsby-image-style-script"
      type="module"
      dangerouslySetInnerHTML={{ __html: LOAD_SCRIPT }}
    />,
  ])
}
