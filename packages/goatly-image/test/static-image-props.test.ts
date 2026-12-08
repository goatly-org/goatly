import { createRequire } from "node:module"
import { describe, expect, it } from "vitest"
import { findStaticImages, normalizeProps } from "../src/node/static-image/evaluate"

// the plugin's parser (its plugin context's `parse`): oxc's, as compiled into Vite's rolldown
const { parseAst } = createRequire(createRequire(import.meta.url).resolve("vite/package.json"))(
  "rolldown/parseAst",
) as { parseAst: (code: string, options: object) => any }

const find = (code: string, lang = "tsx") =>
  findStaticImages(parseAst(code, { lang, sourceType: "module" }))

describe("StaticImage props (evaluated at build time, as gatsby-plugin-image's Babel plugin does)", () => {
  it("evaluates literals, templates, arrays, objects, arithmetic and const bindings", () => {
    const [image] = find(`
      import { StaticImage } from "gatsby-plugin-image"
      const dir = "../images"
      const size = 100
      const shared = { formats: ["AUTO", "WEBP"], quality: 80 }
      export function Page() {
        const height = size / 2
        return <StaticImage
          src={\`\${dir}/a.jpg\`}
          alt="A"
          width={size * 2}
          height={height}
          layout="FULL_WIDTH"
          placeholder="TRACED_SVG"
          transformOptions={{ grayscale: true, cropFocus: "north" }}
          breakpoints={[320, ...[640, 960]]}
          {...shared}
          backgroundColor={true ? "#fff" : "#000"}
        />
      }`)
    expect(image!.props).toEqual({
      src: "../images/a.jpg",
      width: 200,
      height: 50,
      layout: "fullWidth",
      placeholder: "tracedSVG",
      transformOptions: { grayscale: true, cropFocus: "north" },
      breakpoints: [320, 640, 960],
      formats: ["auto", "webp"],
      quality: 80,
      backgroundColor: "#fff",
    })
    expect(image!.unresolved).toEqual([])
  })

  it("reports the props whose values aren't known at build time", () => {
    const [image] = find(`
      import { StaticImage } from "gatsby-plugin-image"
      export function Page({ width }: { width: number }) {
        let quality = 50
        return <StaticImage src="a.png" alt="" width={width} quality={quality} onLoad={() => {}} />
      }`)
    expect(image!.props).toEqual({ src: "a.png" })
    expect(image!.unresolved.sort()).toEqual(["quality", "width"])
  })

  it("finds aliased, namespaced and @goatly/image imports, in .js files too", () => {
    expect(
      find(
        `import { StaticImage as Img } from "gatsby-plugin-image"
         export default () => <Img src="a.jpg" alt="" />`,
        "jsx",
      ).map((i) => i.props.src),
    ).toEqual(["a.jpg"])
    expect(
      find(`import * as Images from "@goatly/image"
            export default () => <><Images.StaticImage src="b.jpg" alt="" /><Images.GatsbyImage /></>`).map(
        (i) => i.props.src,
      ),
    ).toEqual(["b.jpg"])
  })

  it("ignores other StaticImage components", () => {
    expect(
      find(`import { StaticImage } from "./my-image"
            export default () => <StaticImage src="a.jpg" />`),
    ).toEqual([])
  })

  it("gives where the props go (after the element's name)", () => {
    const code = `import { StaticImage } from "gatsby-plugin-image"
export default () => <StaticImage src="a.jpg" alt="" />`
    const [image] = find(code)
    expect(code.slice(0, image!.insertAt).endsWith("<StaticImage")).toBe(true)
  })

  it("normalizes layout and placeholder to camelCase, keeping values already in it", () => {
    const props = (layout: string, placeholder: string) =>
      normalizeProps({ layout, placeholder, formats: ["AUTO", "WebP"] })
    expect(props("FULL_WIDTH", "DOMINANT_COLOR")).toEqual({
      layout: "fullWidth",
      placeholder: "dominantColor",
      formats: ["auto", "webp"],
    })
    expect(props("fullWidth", "dominantColor")).toMatchObject({
      layout: "fullWidth",
      placeholder: "dominantColor",
    })
    expect(props("full-width", "TRACED_SVG")).toMatchObject({
      layout: "fullWidth",
      placeholder: "tracedSVG",
    })
    expect(props("constrained", "tracedSVG").placeholder).toBe("tracedSVG")
    // (as the camelcase package, which gatsby-plugin-image uses)
    expect(props("Constrained", "Blurred")).toMatchObject({
      layout: "constrained",
      placeholder: "blurred",
    })
    expect(props("FullWidth", "DominantColor")).toMatchObject({
      layout: "fullWidth",
      placeholder: "dominantColor",
    })
  })
})
