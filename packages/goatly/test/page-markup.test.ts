import { describe, expect, it } from "vitest"
import { transformAroundMarkup } from "../src/node/develop/page-markup"

/** a stand-in for Vite's HTML transform: rewrites srcsets and adds its client to the head */
const vite = async (html: string) =>
  html
    .replace(/srcset="([^"]*)"/g, (_, v: string) => `srcset="${v.replace(/\s*\n\s*/g, " ")}"`)
    .replace("</head>", `<script type="module" src="/@vite/client"></script></head>`)

const markup = `<img srcset="/a.png 1x,\n/b.png 2x"/>`
const head = `<link rel="preload" imagesrcset="/a.png 1x,\n/b.png 2x"/>`
const document = (body: string, h = "") =>
  `<!DOCTYPE html><html><head>${h}<link srcset="/c.png 1x,\n/d.png 2x"/></head><body><div id="___gatsby">${body}</div></body></html>`

describe("transformAroundMarkup (develop: Vite's HTML transform without the page's markup)", () => {
  it("transforms the document but not the markup", async () => {
    expect(await transformAroundMarkup(document(markup, head), [head, markup], vite)).toBe(
      `<!DOCTYPE html><html><head>${head}<link srcset="/c.png 1x, /d.png 2x"/><script type="module" src="/@vite/client"></script></head><body><div id="___gatsby">${markup}</div></body></html>`,
    )
  })

  it("leaves out the first copy of markup that is in the document twice", async () => {
    const html = document(markup) + `<template>${markup}</template>`
    const result = await transformAroundMarkup(html, [markup], vite)
    expect(result).toContain(`<div id="___gatsby">${markup}</div>`)
    expect(result).toContain(`<template><img srcset="/a.png 1x, /b.png 2x"/></template>`)
  })

  it("leaves out each part once, also when parts are alike", async () => {
    const html = `<head>${markup}</head><body>${markup}</body>`
    const result = await transformAroundMarkup(html, [markup, markup], vite)
    expect(result.match(/1x,\n/g)).toHaveLength(2)
  })

  it("transforms markup that isn't in the document as it is (a html.js changed it)", async () => {
    const html = document(markup.replace("<img", "<img data-changed"))
    expect(await transformAroundMarkup(html, [markup], vite)).toBe(await vite(html))
  })

  it("transforms the whole document without markup", async () => {
    const html = document("")
    expect(await transformAroundMarkup(html, [], vite)).toBe(await vite(html))
    expect(await transformAroundMarkup(html, [""], vite)).toBe(await vite(html))
  })

  it("transforms the whole document when the transform removes the placeholders", async () => {
    const stripComments = async (html: string) => (await vite(html)).replace(/<!--[\s\S]*?-->/g, "")
    const html = document(markup)
    const result = await transformAroundMarkup(html, [markup], stripComments)
    expect(result).toBe(await stripComments(html))
    expect(result).not.toContain("goatly-page-markup")
  })
})
