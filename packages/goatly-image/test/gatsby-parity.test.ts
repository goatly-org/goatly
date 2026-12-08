import fs from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import * as sizes from "../src/node/sizes"
import * as runtime from "../src/runtime/index"

/**
 * The same results as Gatsby's own packages (installed for examples/gallery): gatsby-plugin-sharp's
 * image sizes, and gatsby-plugin-image's helpers and server-rendered GatsbyImage.
 */
const gallery = path.resolve(import.meta.dirname, "../../../examples/gallery/package.json")
const require = createRequire(gallery)
const load = (spec: string) => {
  try {
    return fs.existsSync(gallery) ? require(spec) : undefined
  } catch {
    return undefined
  }
}
const sharpUtils = load("gatsby-plugin-sharp/utils")
const gatsbyImage = load("gatsby-plugin-image")

const reporter = { warn() {} }
const LAYOUTS = ["fixed", "constrained", "fullWidth"] as const
const DIMENSIONS = [
  { width: 1600, height: 1067 },
  { width: 300, height: 900 },
]
const ARGS = [
  {},
  { width: 600 },
  { width: 2000 },
  { height: 200 },
  { width: 400, height: 400 },
  { width: 500, aspectRatio: 2 },
  { height: 300, aspectRatio: 0.5 },
  { width: 600, outputPixelDensities: [1, 3] },
  { breakpoints: [200, 500, 5000] },
  { width: 700, height: 100, fit: "inside" },
  { width: 700, height: 100, fit: "contain" },
]

describe.skipIf(!sharpUtils)("gatsby-plugin-sharp's image sizes", () => {
  it("gives the same sizes for every layout and argument", () => {
    for (const layout of LAYOUTS)
      for (const imgDimensions of DIMENSIONS)
        for (const { fit, ...args } of ARGS) {
          const input = {
            filename: "a.jpg",
            file: { absolutePath: "a.jpg" },
            imgDimensions,
            layout,
            reporter,
            transformOptions: { fit: fit ?? "cover" },
            ...args,
          }
          const label = JSON.stringify({ layout, imgDimensions, args, fit })
          expect(sizes.calculateImageSizes(input as any), label).toEqual(
            sharpUtils.calculateImageSizes(input),
          )
          if (layout !== "fullWidth" || !("width" in args)) {
            expect(
              sizes.getDimensionsAndAspectRatio(imgDimensions, {
                width: args.width,
                height: args.height,
                fit: fit ?? "cover",
              } as any),
              label,
            ).toEqual(
              sharpUtils.getDimensionsAndAspectRatio(imgDimensions, {
                width: args.width,
                height: args.height,
                fit: fit ?? "cover",
              }),
            )
          }
        }
  })
})

describe.skipIf(!gatsbyImage)("gatsby-plugin-image", () => {
  const generateImageSource = (
    filename: string,
    width: number,
    height: number,
    format: string,
  ) => ({
    src: `/${filename}?w=${width}&h=${height}&fm=${format}`,
    width,
    height,
    format,
  })

  it("generateImageData, getImageData and getLowResolutionImageURL give the same data", () => {
    for (const layout of LAYOUTS)
      for (const sourceMetadata of DIMENSIONS)
        for (const { fit, ...args } of ARGS) {
          for (const formats of [["auto", "webp"], ["avif", "png"], ["jpg"]]) {
            const input = {
              pluginName: "test",
              filename: "img.jpg",
              generateImageSource,
              sourceMetadata: { ...sourceMetadata, format: "jpg" },
              layout,
              fit,
              formats,
              placeholderURL: "data:image/png;base64,AA",
              backgroundColor: "red",
              reporter,
              ...args,
            }
            const label = JSON.stringify({ layout, sourceMetadata, args, formats, fit })
            expect(runtime.generateImageData(input as any), label).toEqual(
              gatsbyImage.generateImageData(input),
            )
            expect(runtime.getLowResolutionImageURL(input as any), label).toBe(
              gatsbyImage.getLowResolutionImageURL(input),
            )
          }
          const cdn = {
            baseUrl: "https://cdn.example.com/a.jpg",
            sourceWidth: sourceMetadata.width,
            sourceHeight: sourceMetadata.height,
            layout,
            urlBuilder: ({ width, height, format }: any) => `?w=${width}&h=${height}&fm=${format}`,
            ...args,
          }
          expect(runtime.getImageData(cdn as any)).toEqual(gatsbyImage.getImageData(cdn))
        }
  })

  const image = (layout: "fixed" | "constrained" | "fullWidth") =>
    gatsbyImage.generateImageData({
      pluginName: "test",
      filename: "img.jpg",
      generateImageSource,
      sourceMetadata: { width: 1600, height: 1067, format: "jpg" },
      layout,
      width: layout === "fullWidth" ? undefined : 500,
      formats: ["auto", "avif", "webp"],
      placeholderURL: "data:image/jpeg;base64,AAAA",
      backgroundColor: "#e88858",
    })

  it("getImage, getSrc, getSrcSet and withArtDirection give the same results", () => {
    const data = image("constrained")
    for (const node of [
      data,
      { gatsbyImageData: data },
      { childImageSharp: { gatsbyImageData: data } },
      { gatsbyImage: data },
      null,
      {},
    ]) {
      expect(runtime.getImage(node as any)).toEqual(gatsbyImage.getImage(node))
    }
    expect(runtime.getSrc(data)).toBe(gatsbyImage.getSrc(data))
    expect(runtime.getSrcSet(data)).toBe(gatsbyImage.getSrcSet(data))
    const art = [{ media: "(max-width: 600px)", image: image("constrained") }]
    expect(runtime.withArtDirection(image("constrained"), art)).toEqual(
      gatsbyImage.withArtDirection(image("constrained"), art),
    )
  })

  it.each([false, true])(
    "server-renders GatsbyImage to the same HTML (plugin styles in the head: %s)",
    (installed) => {
      const global = globalThis as { GATSBY___IMAGE?: boolean }
      if (installed) global.GATSBY___IMAGE = true
      try {
        for (const layout of LAYOUTS)
          for (const props of [
            {},
            {
              loading: "eager",
              className: "photo",
              imgClassName: "img",
              objectFit: "contain",
              objectPosition: "top",
              backgroundColor: "blue",
              style: { margin: 4 },
              imgStyle: { borderRadius: 2 },
              as: "section",
              title: "t",
            },
          ]) {
            const element = (GatsbyImage: any) =>
              createElement(GatsbyImage, { image: image(layout), alt: "A photo", ...props })
            expect(
              renderToStaticMarkup(element(runtime.GatsbyImage)),
              `${layout} ${JSON.stringify(props)}`,
            ).toBe(
              renderToStaticMarkup(element(gatsbyImage.GatsbyImage))
                // (the same script, minified by hand)
                .replace(
                  /<script type="module">.*?<\/script>/,
                  `<script type="module">${runtimeScript()}</script>`,
                ),
            )
          }
      } finally {
        delete global.GATSBY___IMAGE
      }
    },
  )
})

function runtimeScript() {
  return renderToStaticMarkup(
    createElement(runtime.GatsbyImage, {
      image: { layout: "fixed", width: 1, height: 1, images: { fallback: { src: "/a" } } },
      alt: "",
    }),
  ).match(/<script type="module">(.*?)<\/script>/)![1]
}
