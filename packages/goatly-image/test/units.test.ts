import { createElement, Fragment } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { hexToRgb, parseColor, rgbToHex } from "../src/node/colors"
import { healOptions, defaultPluginOptions, normalizeOptions } from "../src/node/options"
import { toNativeOperation } from "../src/node/processing"
import { fixedImageSizes, responsiveImageSizes } from "../src/node/sizes"
import { getMainProps, getPlaceholderProps } from "../src/runtime/hooks"
import { attributes, element, styleToString } from "../src/runtime/html"
import { renderImageToString } from "../src/runtime/lazy-hydrate"
import { getSizer } from "../src/runtime/layout-wrapper"
import { MainImage } from "../src/runtime/main-image"
import { Placeholder } from "../src/runtime/placeholder"
import type { IGatsbyImageData } from "../src/runtime/types"

describe("colors", () => {
  it("parses CSS colors (sharp's background option)", () => {
    expect(parseColor("#fff")).toEqual([255, 255, 255, 1])
    expect(parseColor("#11223380")).toEqual([17, 34, 51, 128 / 255])
    expect(parseColor("rebeccapurple")).toEqual([102, 51, 153, 1])
    expect(parseColor("rgba(10, 20, 30, 0.5)")).toEqual([10, 20, 30, 0.5])
    expect(parseColor("rgb(10 20 30 / 50%)")).toEqual([10, 20, 30, 0.5])
    expect(parseColor("hsl(120, 100%, 50%)")).toEqual([0, 255, 0, 1])
    expect(parseColor("transparent")).toEqual([0, 0, 0, 0])
    expect(parseColor("nope")).toBeUndefined()
    expect(hexToRgb("#f0e68c")).toEqual([240, 230, 140])
    expect(hexToRgb("#fff")).toBeUndefined()
    expect(rgbToHex(232, 136, 88)).toBe("#e88858")
  })
})

describe("image sizes (gatsby-plugin-sharp's)", () => {
  const base = {
    filename: "a.jpg",
    imgDimensions: { width: 1600, height: 1067 },
    reporter: { warn() {} },
  }
  it("fixed: 1x and 2x, not larger than the source", () => {
    expect(
      fixedImageSizes({ ...base, width: 600, layout: "fixed", outputPixelDensities: [1, 2] } as any)
        .sizes,
    ).toEqual([600, 1200])
    expect(
      fixedImageSizes({
        ...base,
        width: 1000,
        layout: "fixed",
        outputPixelDensities: [1, 2],
      } as any).sizes,
    ).toEqual([1000])
  })
  it("constrained and full width", () => {
    expect(
      responsiveImageSizes({
        ...base,
        width: 600,
        layout: "constrained",
        outputPixelDensities: [0.25, 0.5, 1, 2],
      } as any).sizes,
    ).toEqual([150, 300, 600, 1200])
    expect(
      responsiveImageSizes({
        ...base,
        layout: "fullWidth",
        breakpoints: [750, 1080, 1366, 1920],
      } as any).sizes,
    ).toEqual([750, 1080, 1366, 1600])
  })
})

describe("transform options", () => {
  it("fills in gatsby-plugin-sharp's defaults and maps them to the addon's operation", () => {
    const options = normalizeOptions({})
    const healed = healOptions(
      options,
      {
        width: 300,
        duotone: { highlight: "#ffffff", shadow: "#000000", opacity: 40 },
        cropFocus: 17,
      },
      "png",
    )
    expect(healed).toMatchObject({
      toFormat: "png",
      quality: 50,
      pngCompressionLevel: 9,
      width: 300,
    })
    expect(toNativeOperation(healed as any)).toEqual({
      format: "png",
      width: 300,
      height: undefined,
      fit: "cover",
      position: "attention",
      background: [0, 0, 0, 1],
      pngCompressionLevel: 9,
      pngPalette: true,
      quality: 50,
      duotone: { highlight: [255, 255, 255], shadow: [0, 0, 0], opacity: 40 },
    })
    expect(
      toNativeOperation({
        ...healOptions(defaultPluginOptions, { toFormat: "avif", speed: 6 }, "jpg"),
        lossless: true,
      } as any),
    ).toMatchObject({ format: "avif", avifEffort: 3, avifLossless: true, quality: 50 })
    expect(normalizeOptions({ failOnError: false }).failOn).toBe("none")
  })
})

describe("HTML of the browser's GatsbyImage (html.ts: what react-dom/server would render)", () => {
  it("serializes props like React", () => {
    expect(
      styleToString({
        opacity: 0,
        width: 20,
        lineHeight: 2,
        objectFit: "cover",
        WebkitTransform: "x",
      }),
    ).toBe("opacity:0;width:20px;line-height:2;object-fit:cover;-webkit-transform:x")
    expect(
      attributes({
        className: "a",
        "aria-hidden": true,
        "data-x": "",
        hidden: true,
        onLoad: () => {},
        srcSet: `a 1w,\nb 2w`,
        alt: `"<&>'`,
      }),
    ).toBe(
      ` class="a" aria-hidden="true" data-x="" hidden="" srcset="a 1w,\nb 2w" alt="&quot;&lt;&amp;&gt;&#x27;"`,
    )
    expect(element("img", { src: "a" })).toBe(`<img src="a">`)
  })

  const image: IGatsbyImageData = {
    layout: "constrained",
    width: 600,
    height: 400,
    backgroundColor: "#e88858",
    images: {
      fallback: {
        src: "/a.jpg",
        srcSet: "/a.jpg 300w,\n/b.jpg 600w",
        sizes: "(min-width: 600px) 600px, 100vw",
      },
      sources: [
        {
          srcSet: "/a.webp 300w,\n/b.webp 600w",
          type: "image/webp",
          sizes: "(min-width: 600px) 600px, 100vw",
        },
      ],
    },
    placeholder: { fallback: "data:image/jpeg;base64,AAAA" },
  }

  it.each([
    [false, false],
    [true, false],
    [true, true],
  ])(
    "renders the same markup as the React components (loading %s, loaded %s)",
    (isLoading, isLoaded) => {
      const reactHtml = renderToStaticMarkup(
        createElement(
          Fragment,
          null,
          createElement(
            Placeholder,
            getPlaceholderProps(
              image.placeholder,
              isLoaded,
              image.layout,
              image.width,
              image.height,
              image.backgroundColor,
              "cover",
              undefined,
            ),
          ),
          createElement(MainImage, {
            alt: "A photo",
            width: image.width,
            height: image.height,
            ...(getMainProps(isLoading, isLoaded, image.images, "lazy", {
              objectFit: "cover",
            }) as any),
          }),
        ),
      )
      const html = renderImageToString({ image, alt: "A photo", isLoading, isLoaded })
      const normalize = (s: string) =>
        s
          // (React writes void elements as <img/>, attribute names as given)
          .replace(/\/>/g, ">")
          .replace(/ (srcSet|decoding|loading)=/g, (_m, name: string) => ` ${name.toLowerCase()}=`)
      expect(normalize(html)).toBe(
        normalize(getSizer(image.layout, image.width, image.height) + reactHtml),
      )
    },
  )
})
