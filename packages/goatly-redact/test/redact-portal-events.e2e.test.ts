import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process"
import { parseAst } from "vite"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  chromium,
  coreBin,
  fixture,
  newPage,
  redactFixtureCopy,
  stopProcess,
  useRedactScript,
  waitForOutput,
  removeSite,
  freePort,
} from "./e2e-helpers"
import { patchRedactFile } from "../src/redact-patches"
import { patches } from "../src/redact-patches/portal-events"
import { redactFiles } from "../src/specifiers"

/**
 * Events inside createPortal content propagate through the React tree with @goatly/redact's
 * patch of Redact (src/redact-patches/portal-events.ts), like React's synthetic events: to the
 * portal's React ancestors (capture and bubbling, stopPropagation, onFocus/onBlur, keyboard), not
 * to DOM ancestors of the container that are not React ancestors, and onMouseEnter/onMouseLeave
 * and onPointerEnter/onPointerLeave follow the React tree too. The expected logs are what the
 * React 19 version of goatly logs for the same page and interactions.
 */

const SERVE = await freePort()
const DEVELOP = await freePort()

/** the test page: every handler logs "<id>:<phase>" into window.__log */
const PAGE = `import { useEffect, useRef, useState, type ReactNode } from "react"
import { createPortal } from "react-dom"

const w = () => window as any
const log = (s: string) => (w().__log ??= []).push(s)

/** handlers that log "<id>:<phase>" (and the currentTarget when it is another element) */
function h(id: string, name = "Click") {
  const own = id.replace(/-(blur|leave)$/, "")
  const make = (phase: string) => (e: any) => {
    const current = e.currentTarget && e.currentTarget.id
    log(id + ":" + phase + (current === own ? "" : ":" + current))
    if (id === "a-outer" && phase === "bubble") w().__target = e.target && e.target.id
    if (w().__stopAt === id + ":" + phase) e.stopPropagation()
    if (w().__throwAt === id && phase === "bubble") {
      w().__throwAt = null
      throw new Error("thrown by " + id)
    }
  }
  // React has no onMouseEnterCapture
  if (/Enter|Leave/.test(name)) return { ["on" + name]: make("bubble") }
  return { ["on" + name]: make("bubble"), ["on" + name + "Capture"]: make("capture") }
}

function useMounted() {
  const [mounted, setMounted] = useState(false)
  useEffect(() => setMounted(true), [])
  return mounted
}

function ToBody({ children }: { children: ReactNode }) {
  return useMounted() ? createPortal(children, document.body) : null
}

/** the container is inside the DOM of the portal's parent: native bubbling reaches it */
function InPage() {
  const [slot, setSlot] = useState<HTMLElement | null>(null)
  return (
    <div id="c-host" {...h("c-host")}>
      <div id="c-slot" ref={setSlot} />
      {slot && createPortal(<button id="c-btn" {...h("c-btn")}>C</button>, slot)}
    </div>
  )
}

/** the container is inside another element than the portal's parent */
function Sibling() {
  const [slot, setSlot] = useState<HTMLElement | null>(null)
  return (
    <>
      <header id="e-header" {...h("e-header")}>
        <div id="e-slot" ref={setSlot} {...h("e-slot")} />
      </header>
      <section id="e-main" {...h("e-main")}>
        {slot && createPortal(<button id="e-btn" {...h("e-btn")}>E</button>, slot)}
      </section>
    </>
  )
}

/** a portal whose container is inside the content of another portal */
function NestedInContent() {
  const [slot, setSlot] = useState<HTMLElement | null>(null)
  return (
    <div id="j-x" {...h("j-x")}>
      <div id="j-c2" ref={setSlot} {...h("j-c2")} />
      <span id="j-p2" {...h("j-p2")}>
        {slot && createPortal(<button id="j-btn" {...h("j-btn")}>J</button>, slot)}
      </span>
    </div>
  )
}

/** an input that removes itself while it has the focus */
function Removed() {
  const [shown, setShown] = useState(true)
  return (
    <div id="l-outer" {...h("l-outer", "Blur")}>
      <ToBody>
        <p id="l-portal" style={{ height: 30 }}>{shown && <input id="l-input" onKeyDown={() => setShown(false)} />}</p>
      </ToBody>
    </div>
  )
}

function Toggle() {
  const [open, setOpen] = useState(false)
  return (
    <div id="i-outer" {...h("i-outer")}>
      <button id="i-toggle" onClick={(e) => (e.stopPropagation(), setOpen((o) => !o))}>
        toggle
      </button>
      {open &&
        createPortal(
          <div id="i-modal" style={{ padding: 20 }} {...h("i-modal")}>
            <button id="i-close" onClick={() => setOpen(false)}>
              close
            </button>
          </div>,
          document.body,
        )}
    </div>
  )
}

/** like Radix's DismissableLayer: a pointerdown outside the layer's React tree dismisses it */
function Layer({ onDismiss, children }: { onDismiss: () => void; children: ReactNode }) {
  const inside = useRef(false)
  useEffect(() => {
    const onPointerDown = () => {
      if (!inside.current) onDismiss()
      inside.current = false
    }
    document.addEventListener("pointerdown", onPointerDown)
    return () => document.removeEventListener("pointerdown", onPointerDown)
  }, [onDismiss])
  return (
    <div id="l-layer" onPointerDownCapture={() => (inside.current = true)}>
      {children}
    </div>
  )
}

function LayerDemo() {
  const [open, setOpen] = useState(false)
  const [menu, setMenu] = useState(false)
  return (
    <>
      <button id="l-open" onClick={() => setOpen(true)}>
        open layer
      </button>
      {open &&
        createPortal(
          <Layer
            onDismiss={() => {
              log("l-dismiss")
              setOpen(false)
              setMenu(false)
            }}
          >
            <button id="l-menu-open" onClick={() => setMenu(true)}>
              menu
            </button>
            {menu &&
              createPortal(
                <div id="l-menu">
                  <button id="l-item" onClick={() => log("l-item")}>
                    item
                  </button>
                </div>,
                document.body,
              )}
          </Layer>,
          document.body,
        )}
    </>
  )
}

export default function PortalEvents() {
  const [count, setCount] = useState(0)
  return (
    <div id="portals-page">
      <p id="count">{count}</p>
      <div id="a-outer" {...h("a-outer")}>
        <section id="a-parent" {...h("a-parent")} onDoubleClick={() => setCount((c) => c + 1)}>
          parent
          <ToBody>
            <div id="a-portal" {...h("a-portal")}>
              <button id="a-btn" {...h("a-btn")}>
                A
              </button>
              <span id="a-plain">plain</span>
            </div>
          </ToBody>
        </section>
      </div>
      <div id="b-outer" {...h("b-outer")}>
        <ToBody>
          <p id="b-text">text</p>
        </ToBody>
      </div>
      <InPage />
      <div id="d-outer" {...h("d-outer")}>
        <ToBody>
          <div id="d-mid" {...h("d-mid")}>
            <ToBody>
              <button id="d-btn" {...h("d-btn")}>
                D
              </button>
            </ToBody>
          </div>
        </ToBody>
      </div>
      <Sibling />
      <div id="j-outer" {...h("j-outer")}>
        <ToBody>
          <NestedInContent />
        </ToBody>
      </div>
      <div id="f-outer" {...h("f-outer", "Focus")} {...h("f-outer-blur", "Blur")}>
        <ToBody>
          <input id="f-input" {...h("f-input", "Focus")} {...h("f-input-blur", "Blur")} />
        </ToBody>
      </div>
      <input id="f-other" />
      <Removed />
      <div id="k-outer" {...h("k-outer", "KeyDown")}>
        <ToBody>
          <input id="k-input" {...h("k-input", "KeyDown")} />
        </ToBody>
      </div>
      <div
        id="g-outer"
        style={{ padding: 20, background: "#eee" }}
        {...h("g-outer", "MouseEnter")}
        {...h("g-outer-leave", "MouseLeave")}
      >
        mouse
        <ToBody>
          <div
            id="g-portal"
            style={{ padding: 20, background: "#ccc" }}
            {...h("g-portal", "MouseEnter")}
            {...h("g-portal-leave", "MouseLeave")}
          >
            mouse portal
          </div>
        </ToBody>
      </div>
      <div
        id="p-outer"
        style={{ padding: 20, background: "#eee" }}
        {...h("p-outer", "PointerEnter")}
        {...h("p-outer-leave", "PointerLeave")}
      >
        pointer
        <ToBody>
          <div
            id="p-portal"
            style={{ padding: 20, background: "#ccc" }}
            {...h("p-portal", "PointerEnter")}
            {...h("p-portal-leave", "PointerLeave")}
          >
            pointer portal
          </div>
        </ToBody>
      </div>
      <div id="h-outer" {...h("h-outer")}>
        {typeof document !== "undefined" &&
          createPortal(
            <button id="h-btn" {...h("h-btn")}>
              H
            </button>,
            document.body,
          )}
      </div>
      <Toggle />
      <LayerDemo />
    </div>
  )
}
`

/**
 * controlled fields in portals whose React ancestor (not a DOM ancestor) stops the event: the
 * field is still restored after a change its onChange rejects (with the patch of controlled
 * fields, src/redact-patches/controlled-inputs.ts)
 */
const FIELDS = `import { useEffect, useState, type ReactNode } from "react"
import { createPortal } from "react-dom"

function ToBody({ children }: { children: ReactNode }) {
  const [mounted, setMounted] = useState(false)
  useEffect(() => setMounted(true), [])
  return mounted ? createPortal(children, document.body) : null
}

const stop = (e: { stopPropagation(): void }) => e.stopPropagation()

function Digits({ id, handler }: { id: string; handler: string }) {
  const [value, setValue] = useState("1")
  return (
    <div {...{ [handler]: stop }}>
      <ToBody>
        <input id={id} value={value} onChange={(e) => {
          if (/^[0-9]*$/.test(e.target.value)) setValue(e.target.value)
        }} />
      </ToBody>
    </div>
  )
}

function Box({ id, handler }: { id: string; handler: string }) {
  return (
    <div {...{ [handler]: stop }}>
      <ToBody>
        <input type="checkbox" id={id} checked={false} onChange={() => {}} />
      </ToBody>
    </div>
  )
}

export default function PortalFields() {
  return (
    <main id="portal-fields">
      <input id="other" />
      <Digits id="stop-input" handler="onInput" />
      <Digits id="stop-input-capture" handler="onInputCapture" />
      <Box id="stop-change" handler="onChange" />
      <Box id="stop-change-capture" handler="onChangeCapture" />
    </main>
  )
}
`

/** what React 19 does with the fields of FIELDS */
async function portalFields(page: any) {
  const field = (s: string) =>
    page.$eval(s, (el: HTMLInputElement) => [el.value, el.selectionStart, el.selectionEnd])
  const checked = (s: string) => page.$eval(s, (el: HTMLInputElement) => el.checked)
  for (const id of ["#stop-input", "#stop-input-capture", "#stop-change", "#stop-change-capture"])
    await page.waitForSelector(id)
  // onInput stops: onChange still runs (another event in React), a rejected character is undone
  await page.focus("#stop-input")
  await page.$eval("#stop-input", (el: HTMLInputElement) => el.setSelectionRange(1, 1))
  await page.keyboard.type("2")
  expect(await field("#stop-input")).toEqual(["12", 2, 2])
  await page.keyboard.type("x")
  expect(await field("#stop-input")).toEqual(["12", 2, 2])
  await page.keyboard.type("3")
  expect(await field("#stop-input")).toEqual(["123", 3, 3])
  // onInputCapture stops: React calls no onChange and restores nothing until `change`
  await page.focus("#stop-input-capture")
  await page.$eval("#stop-input-capture", (el: HTMLInputElement) => el.setSelectionRange(1, 1))
  await page.keyboard.type("2x")
  expect(await field("#stop-input-capture")).toEqual(["12x", 3, 3])
  await page.focus("#other")
  expect(await page.$eval("#stop-input-capture", (el: HTMLInputElement) => el.value)).toBe("1")
  // onChange and onChangeCapture stop: the checkbox is restored
  await page.click("#stop-change")
  expect(await checked("#stop-change")).toBe(false)
  await page.click("#stop-change-capture")
  expect(await checked("#stop-change-capture")).toBe(false)
}

const CAPTURE_BUBBLE = (ids: string[], until = ids.length * 2) =>
  [...ids.map((id) => `${id}:capture`), ...ids.toReversed().map((id) => `${id}:bubble`)]
    .slice(0, until)
    .join(" ")
const A = ["a-outer", "a-parent", "a-portal", "a-btn"]

/** [interaction, what React 19 logs] */
const EXPECTED: Array<[string, string]> = [
  // a portal into document.body: capture from the root down, bubbling up to the root
  ["A click", CAPTURE_BUBBLE(A)],
  [
    "A click (target without handler)",
    "a-outer:capture a-parent:capture a-portal:capture a-portal:bubble a-parent:bubble a-outer:bubble",
  ],
  ["A click, stop at a-btn:bubble", CAPTURE_BUBBLE(A, 5)],
  ["A click, stop at a-portal:bubble", CAPTURE_BUBBLE(A, 6)],
  ["A click, stop at a-parent:bubble", CAPTURE_BUBBLE(A, 7)],
  ["A click, stop at a-outer:capture", CAPTURE_BUBBLE(A, 1)],
  ["A click, stop at a-parent:capture", CAPTURE_BUBBLE(A, 2)],
  ["A click, stop at a-portal:capture", CAPTURE_BUBBLE(A, 3)],
  ["A dblclick", `${CAPTURE_BUBBLE(A)} ${CAPTURE_BUBBLE(A)} count=1`],
  ["B click (no handler inside the portal)", "b-outer:capture b-outer:bubble"],
  // the container is inside the parent's DOM: called once
  ["C click", "c-host:capture c-btn:capture c-btn:bubble c-host:bubble"],
  ["D click (nested portals)", CAPTURE_BUBBLE(["d-outer", "d-mid", "d-btn"])],
  ["D click, stop at d-mid:bubble", CAPTURE_BUBBLE(["d-outer", "d-mid", "d-btn"], 5)],
  // DOM ancestors of the container that are not React ancestors get nothing
  ["E click", "e-main:capture e-btn:capture e-btn:bubble e-main:bubble"],
  ["E click the container itself", "e-header:capture e-slot:capture e-slot:bubble e-header:bubble"],
  // a portal whose container is in the content of another portal: React's order
  ["J click", CAPTURE_BUBBLE(["j-outer", "j-x", "j-p2", "j-btn"])],
  ["F focus", CAPTURE_BUBBLE(["f-outer", "f-input"])],
  ["F blur", CAPTURE_BUBBLE(["f-outer-blur", "f-input-blur"])],
  ["K keydown", CAPTURE_BUBBLE(["k-outer", "k-input"])],
  // no blur for a focused element that React removes
  ["L remove the focused input", "inputs=0"],
  // enter/leave along the React tree
  ["G hover outer", "g-outer:bubble"],
  ["G hover portal", "g-portal:bubble"],
  ["G hover away", "g-portal-leave:bubble g-outer-leave:bubble"],
  ["G hover portal from away", "g-outer:bubble g-portal:bubble"],
  ["G hover outer from portal", "g-portal-leave:bubble"],
  ["G hover page", "g-outer-leave:bubble"],
  ["P hover outer", "p-outer:bubble"],
  ["P hover portal", "p-portal:bubble"],
  ["P hover away", "p-portal-leave:bubble p-outer-leave:bubble"],
  ["P hover portal from away", "p-outer:bubble p-portal:bubble"],
  ["P hover outer from portal", "p-portal-leave:bubble"],
  ["P hover page", "p-outer-leave:bubble"],
  // a portal rendered in the first render (hydration)
  ["H click", "h-outer:capture h-btn:capture h-btn:bubble h-outer:bubble"],
  // mounted and unmounted again: still called once
  ...[1, 2, 3].flatMap((): Array<[string, string]> => [
    ["I open", "i-outer:capture"],
    ["I click modal", CAPTURE_BUBBLE(["i-outer", "i-modal"])],
    ["I close", CAPTURE_BUBBLE(["i-outer", "i-modal"])],
  ]),
  ["I modals", "modals=0"],
  // a Radix-like dismissable layer: a pointerdown in a nested portal is inside its React tree
  ["L open", ""],
  ["L open menu", ""],
  ["L click menu item", "l-item"],
  ["L state", "layer=true menu=true"],
  ["L click outside", "l-dismiss"],
  ["L state", "layer=false"],
]

/** runs the interactions of EXPECTED, returns [interaction, log] */
async function interact(page: any): Promise<Array<[string, string]>> {
  for (const id of ["#a-btn", "#c-btn", "#d-btn", "#e-btn", "#j-btn", "#h-btn", "#p-portal"])
    await page.waitForSelector(id)
  const out: Array<[string, string]> = []
  const run = async (name: string, fn: () => Promise<unknown>, stopAt?: string) => {
    await page.evaluate((s: string | null) => {
      const w = window as any
      w.__log = []
      w.__stopAt = s
    }, stopAt ?? null)
    await fn()
    // (emulated leave events can come in a timeout)
    await page.waitForTimeout(30)
    out.push([name, (await page.evaluate(() => (window as any).__log)).join(" ")])
  }
  /** logs what `fn` returns in the page */
  const push = async (fn: () => string) => {
    const text: string = await page.evaluate(fn)
    await page.evaluate((t: string) => (window as any).__log.push(t), text)
  }
  const click = (s: string, position?: { x: number; y: number }) => () =>
    page.click(s, position && { position })
  const hover = (s: string, position?: { x: number; y: number }) => () =>
    page.hover(s, position && { position })
  const corner = { x: 4, y: 4 }
  const away = () => page.mouse.move(1, 1)

  await run("A click", click("#a-btn"))
  expect(await page.evaluate(() => (window as any).__target)).toBe("a-btn")
  await run("A click (target without handler)", click("#a-plain"))
  for (const stopAt of [
    "a-btn:bubble",
    "a-portal:bubble",
    "a-parent:bubble",
    "a-outer:capture",
    "a-parent:capture",
    "a-portal:capture",
  ])
    await run(`A click, stop at ${stopAt}`, click("#a-btn"), stopAt)
  await run("A dblclick", async () => {
    await page.dblclick("#a-btn")
    await expect.poll(() => page.textContent("#count")).toBe("1")
    await push(() => "count=" + document.getElementById("count")!.textContent)
  })
  await run("B click (no handler inside the portal)", click("#b-text"))
  await run("C click", click("#c-btn"))
  await run("D click (nested portals)", click("#d-btn"))
  await run("D click, stop at d-mid:bubble", click("#d-btn"), "d-mid:bubble")
  await run("E click", click("#e-btn"))
  await run("E click the container itself", click("#e-slot"))
  await run("J click", click("#j-btn"))
  await run("F focus", () => page.focus("#f-input"))
  await run("F blur", () => page.focus("#f-other"))
  await run("K keydown", () => page.focus("#k-input").then(() => page.keyboard.press("a")))
  await run("L remove the focused input", async () => {
    await page.focus("#l-input")
    await page.keyboard.press("a")
    await page.waitForSelector("#l-input", { state: "detached" })
    await push(() => "inputs=" + document.querySelectorAll("#l-portal input").length)
  })
  for (const k of ["G", "P"]) {
    const outer = `#${k.toLowerCase()}-outer`
    const portal = `#${k.toLowerCase()}-portal`
    await run(`${k} hover outer`, hover(outer, corner))
    await run(`${k} hover portal`, hover(portal))
    await run(`${k} hover away`, away)
    await run(`${k} hover portal from away`, hover(portal))
    await run(`${k} hover outer from portal`, hover(outer, corner))
    await run(`${k} hover page`, hover("#count"))
  }
  await run("H click", click("#h-btn"))
  for (let i = 0; i < 3; i++) {
    await run("I open", click("#i-toggle"))
    await run("I click modal", click("#i-modal", { x: 2, y: 2 }))
    await run("I close", click("#i-close"))
  }
  await run("I modals", () => push(() => "modals=" + document.querySelectorAll("#i-modal").length))
  await run("L open", click("#l-open"))
  await run("L open menu", click("#l-menu-open"))
  await run("L click menu item", click("#l-item"))
  const layerState = () =>
    "layer=" + !!document.getElementById("l-layer") + " menu=" + !!document.getElementById("l-menu")
  await run("L state", () => push(layerState))
  await run("L click outside", click("#count"))
  await run("L state", () => push(() => "layer=" + !!document.getElementById("l-layer")))
  return out
}

const hydrated = (page: any) =>
  page.evaluate(() => {
    const w = window as any
    return !!w.__ssrNode?.isConnected && w.__ssrNode === document.getElementById("ssr-marker")
  })

const redactRoot = path.resolve(redactFiles(fixture).get("@tanstack/redact")!, "../../..")

describe("the patch of Redact for events in portals", () => {
  it("gives valid modules that import only Redact's own files", () => {
    for (const file of new Set(patches.map((p) => p.file))) {
      const abs = path.join(redactRoot, file)
      const out = patchRedactFile(abs, fs.readFileSync(abs, "utf8"))!
      for (const patch of patches.filter((p) => p.file === file))
        for (const [, to] of patch.edits) expect(out, patch.name).toContain(to)
      const imports = parseAst(out)
        .body.filter((node: any) => node.type === "ImportDeclaration")
        .map((node: any) => String(node.source.value))
      for (const spec of imports)
        expect(fs.existsSync(path.resolve(path.dirname(abs), spec)), spec).toBe(true)
    }
  })

  it("is applied when Node loads Redact, and loads without a DOM (develop's server rendering)", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-portal-events-"))
    try {
      const script = path.join(tmp, "load.mjs")
      // the renderer's Node hooks first: the hook registered last runs first, so this one sees the
      // patched source
      fs.writeFileSync(
        script,
        `import { registerHooks } from "node:module"
${useRedactScript(fixture)}let patched = false
registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context)
    if (url.includes("/dist/dom/features/portal/full.js")) patched = String(result.source).includes("goatlyRegisterPortal(fiber)")
    return result
  },
})
const { createPortal } = await import("react-dom")
const { createRoot } = await import("react-dom/client")
console.log(JSON.stringify({ patched, createPortal: typeof createPortal, createRoot: typeof createRoot }))
`,
      )
      const run = spawnSync(process.execPath, [script], {
        cwd: fixture,
        encoding: "utf8",
      })
      expect(run.stderr).toBe("")
      expect(JSON.parse(run.stdout)).toEqual({
        patched: true,
        createPortal: "function",
        createRoot: "function",
      })
    } finally {
      removeSite(tmp)
    }
  })
})

describe("e2e: events in portals with Redact (goatly's patch)", () => {
  let site: string
  const read = (p: string) => fs.readFileSync(path.join(site, "public", p), "utf8")

  beforeAll(() => {
    site = redactFixtureCopy({
      "src/pages/portal-events.tsx": PAGE,
      "src/pages/portal-fields.tsx": FIELDS,
    })
    execFileSync(process.execPath, [coreBin, "build"], {
      cwd: site,
      stdio: "pipe",
      env: { ...process.env, GOATLY_SILENT: "1" },
    })
  })
  afterAll(() => {
    if (site) removeSite(site)
  })

  it("server-renders the page without the portals (like React)", () => {
    const html = read("portal-events/index.html")
    expect(html).toContain('<div id="a-outer"><section id="a-parent">parent</section></div>')
    expect(html).toContain('<div id="h-outer"></div>')
    for (const id of ["a-portal", "c-btn", "h-btn", "i-modal"]) expect(html).not.toContain(id)
  })

  describe.skipIf(!chromium)("in the browser (goatly serve)", () => {
    let server: ChildProcess
    let browser: any
    const url = (p: string) => `http://127.0.0.1:${SERVE}${p}`

    beforeAll(async () => {
      server = spawn(process.execPath, [coreBin, "serve", "-p", String(SERVE), "-H", "127.0.0.1"], {
        cwd: site,
        stdio: "pipe",
      })
      await waitForOutput(server, "You can now view", "serve")
      browser = await chromium.launch()
    })
    afterAll(async () => {
      await browser?.close()
      await stopProcess(server)
    })

    it("propagates events through the React tree in the hydrated page", async () => {
      const { page, errors } = await newPage(browser, { warnings: true })
      await page.goto(url("/portal-events/"))
      await page.waitForFunction(() => (window as any).__initialClientRender === true)
      expect(await interact(page)).toEqual(EXPECTED)
      expect(await hydrated(page)).toBe(true)
      expect(errors).toEqual([])
      await page.close()
    })

    it("propagates events through the React tree after client-side navigation", async () => {
      const { page, errors } = await newPage(browser, { warnings: true })
      await page.goto(url("/"))
      await page.waitForFunction(() => (window as any).__initialClientRender === true)
      await page.evaluate(() => (window as any).___navigate("/portal-events/"))
      await page.waitForSelector("#portals-page")
      expect(await interact(page)).toEqual(EXPECTED)
      expect(errors).toEqual([])
      await page.close()
    })

    it("restores controlled fields in portals after a portal ancestor stopped the event", async () => {
      const { page, errors } = await newPage(browser)
      await page.goto(url("/portal-fields/"))
      await page.waitForFunction(() => (window as any).__initialClientRender === true)
      await portalFields(page)
      expect(await hydrated(page)).toBe(true)
      expect(errors).toEqual([])
      await page.close()
    })

    it("does not change events outside portals, and reports errors of a portal ancestor", async () => {
      const { page, errors } = await newPage(browser)
      await page.goto(url("/portal-events/"))
      await page.waitForFunction(() => (window as any).__initialClientRender === true)
      await page.waitForSelector("#a-btn")
      // a page element: only its DOM (and React) ancestors
      await page.evaluate(() => ((window as any).__log = []))
      await page.click("#a-parent", { force: true })
      expect(await page.evaluate(() => (window as any).__log)).toEqual([
        "a-outer:capture",
        "a-parent:capture",
        "a-parent:bubble",
        "a-outer:bubble",
      ])
      // an error in an ancestor's handler is reported, and the handlers after it still run
      await page.evaluate(() => {
        const w = window as any
        w.__log = []
        w.__throwAt = "a-parent"
      })
      await page.click("#a-btn")
      await expect.poll(() => errors.length).toBe(1)
      expect(errors[0]).toContain("thrown by a-parent")
      expect(await page.evaluate(() => (window as any).__log.slice(-2))).toEqual([
        "a-parent:bubble",
        "a-outer:bubble",
      ])
      await page.close()
    })
  })

  describe.skipIf(!chromium)("in develop", () => {
    let child: ChildProcess
    beforeAll(async () => {
      child = spawn(process.execPath, [coreBin, "develop", "-p", String(DEVELOP)], {
        cwd: site,
        stdio: "pipe",
      })
      await waitForOutput(child, "/___graphql", "dev server")
    })
    afterAll(() => stopProcess(child))

    it("server-renders the page (Node's module hooks) and propagates events in the browser", async () => {
      const html = await (await fetch(`http://localhost:${DEVELOP}/portal-events/`)).text()
      expect(html).toContain('<div id="a-outer"><section id="a-parent">parent</section></div>')
      const browser = await chromium.launch()
      try {
        const { page, errors } = await newPage(browser)
        await page.goto(`http://localhost:${DEVELOP}/portal-events/`)
        await page.waitForFunction(() => (window as any).__initialClientRender === true)
        expect(await interact(page)).toEqual(EXPECTED)
        await page.goto(`http://localhost:${DEVELOP}/portal-fields/`)
        await page.waitForFunction(() => (window as any).__initialClientRender === true)
        await portalFields(page)
        expect(errors).toEqual([])
      } finally {
        await browser.close()
      }
    })
  })
})
