import fs from "node:fs"
import path from "node:path"
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  chromium,
  coreBin,
  newPage,
  redactFixtureCopy,
  stopProcess,
  waitForOutput,
  freePort,
} from "./e2e-helpers"

/**
 * Controlled form fields with Redact behave like React's (restoreControlledState, patched in by
 * src/redact-patches/controlled-inputs.ts): after an event, a field is put back to its
 * `value`/`checked` prop once the handlers' updates are rendered. The expected values are what the
 * same page does with React 19.
 */

const serve = await freePort()
const develop = await freePort()

const PAGE = `import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { Link } from "gatsby"

function useMounted() {
  const [mounted, setMounted] = useState(false)
  useEffect(() => setMounted(true), [])
  return mounted
}

/** like react-frame-component: the children are rendered through a portal into an iframe */
function Frame({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLIFrameElement>(null)
  const [body, setBody] = useState<HTMLElement | null>(null)
  useEffect(() => setBody(ref.current!.contentDocument!.body), [])
  return <iframe id="frame" ref={ref}>{body && createPortal(children, body)}</iframe>
}

/** a field in a portal whose container moves from the page into an iframe's document */
function Moving() {
  const slot = useRef<HTMLDivElement>(null)
  const frame = useRef<HTMLIFrameElement>(null)
  const [container, setContainer] = useState<HTMLElement | null>(null)
  const [value, setValue] = useState("7")
  useEffect(() => setContainer(slot.current), [])
  return (
    <>
      <div id="moving-slot" ref={slot} />
      <iframe id="moving-frame" ref={frame} />
      <button id="move" onClick={() => setContainer(frame.current!.contentDocument!.body)}>move</button>
      {container && createPortal(
        <input id="moving" value={value} onChange={(e) => {
          if (/^[0-9]*$/.test(e.target.value)) setValue(e.target.value)
        }} />,
        container,
      )}
    </>
  )
}

const MemoDigits = memo(function MemoDigits() {
  const [value, setValue] = useState("3")
  return <input id="moving-memo" value={value} onChange={(e) => {
    if (/^[0-9]*$/.test(e.target.value)) setValue(e.target.value)
  }} />
})

/** the same, around a memoized field: moving the container does not render the field again */
function MovingMemo() {
  const slot = useRef<HTMLDivElement>(null)
  const frame = useRef<HTMLIFrameElement>(null)
  const [container, setContainer] = useState<HTMLElement | null>(null)
  const field = useMemo(() => <MemoDigits />, [])
  useEffect(() => setContainer(slot.current), [])
  return (
    <>
      <div id="moving-memo-slot" ref={slot} />
      <iframe id="moving-memo-frame" ref={frame} />
      <button id="move-memo" onClick={() => setContainer(frame.current!.contentDocument!.body)}>move</button>
      {container && createPortal(field, container)}
    </>
  )
}

/** a native listener (added after Redact's) sets the state, onChange does nothing */
function NativeDriven() {
  const [value, setValue] = useState("n")
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const el = ref.current!
    const update = () => setValue(el.value)
    el.addEventListener("input", update)
    return () => el.removeEventListener("input", update)
  }, [])
  return <input id="native" ref={ref} value={value} onChange={() => {}} />
}

/** controlled fields whose onChange accepts some changes and rejects others */
export default function Controlled() {
  const [digits, setDigits] = useState("12")
  const [text, setText] = useState("13")
  const [max, setMax] = useState("abc")
  const [area, setArea] = useState("ab")
  const [fruit, setFruit] = useState("apple")
  const [many, setMany] = useState(["a"])
  const [box, setBox] = useState(false)
  const [color, setColor] = useState("red")
  const [changes, setChanges] = useState(0)
  const [both, setBoth] = useState("7")
  const [outer, setOuter] = useState(false)
  const [formText, setFormText] = useState("form")
  const [stopped, setStopped] = useState("5")
  const [captured, setCaptured] = useState("9")
  const [dialog, setDialog] = useState({ name: "x" })
  const [frameDigits, setFrameDigits] = useState("4")
  const mounted = useMounted()
  const count = () => setChanges((n) => n + 1)
  const onlyDigits = /^[0-9]*$/
  return (
    <main>
      <input id="digits" value={digits} onChange={(e) => {
        if (onlyDigits.test(e.target.value)) setDigits(e.target.value)
      }} />
      <input id="text" value={text} onChange={(e) => setText(e.target.value)} />
      <input id="locked" value="locked" onChange={count} />
      <input id="no-handler" value="fixed" />
      <input id="max" value={max} onChange={(e) => {
        if (e.target.value.length <= 5) setMax(e.target.value)
      }} />
      <input id="upper" value={text.toUpperCase()} onChange={(e) => setText(e.target.value.toLowerCase())} />
      <input id="both" value={both} onInput={() => {
        const w = window as any
        w.__inputs = (w.__inputs ?? 0) + 1
      }} onChange={(e) => {
        if (onlyDigits.test(e.target.value)) setBoth(e.target.value)
      }} />
      <textarea id="area" value={area} onChange={(e) => {
        if (/^[a-z]*$/.test(e.target.value)) setArea(e.target.value)
      }} />
      <select id="fruit" value={fruit} onChange={(e) => {
        if (e.target.value !== "cherry") setFruit(e.target.value)
      }}>
        <option value="apple">Apple</option>
        <option value="banana">Banana</option>
        <option value="cherry">Cherry</option>
      </select>
      <select id="many" multiple value={many} onChange={(e) => {
        const next = [...e.target.selectedOptions].map((o) => o.value)
        if (!next.includes("c")) setMany(next)
      }}>
        <option value="a">A</option>
        <option value="b">B</option>
        <option value="c">C</option>
      </select>
      <input type="checkbox" id="locked-box" checked onChange={count} />
      <input type="checkbox" id="box" checked={box} onChange={(e) => setBox(e.target.checked)} />
      <input type="checkbox" id="readonly-box" checked={false} readOnly />
      <div onClick={count}>
        <input type="checkbox" id="parent-box" checked={false} onChange={count} />
      </div>
      {["red", "green", "blue"].map((c) => (
        <input key={c} type="radio" name="color" id={"radio-" + c} value={c} checked={color === c}
          onChange={(e) => {
            if (e.target.value !== "blue") setColor(e.target.value)
          }} />
      ))}
      <form id="outer-form" onChange={(e) => {
        const t = e.target as HTMLInputElement
        if (t.id === "outer-box") setOuter(t.checked)
        if (t.id === "form-text") setFormText(t.value)
      }}>
        <input type="checkbox" id="outer-box" checked={outer} onChange={() => {
          const w = window as any
          w.__boxChanges = (w.__boxChanges ?? 0) + 1
        }} />
        <input id="form-text" value={formText} />
      </form>
      <div onChange={() => ((window as any).__leaked = true)}>
        <input id="stopped" value={stopped} onChange={(e) => {
          e.stopPropagation()
          if (onlyDigits.test(e.target.value)) setStopped(e.target.value)
        }} />
      </div>
      <div onInputCapture={(e) => e.stopPropagation()}>
        <input id="capture-stopped" value={captured} onChange={(e) => {
          if (onlyDigits.test(e.target.value)) setCaptured(e.target.value)
        }} />
      </div>
      <form id="portal-form" onChange={(e) => {
        const t = e.target as HTMLInputElement
        setDialog((d) => ({ ...d, [t.name]: t.value }))
      }}>
        {mounted && createPortal(
          <div role="dialog"><input id="dialog-name" name="name" value={dialog.name} /></div>,
          document.body,
        )}
      </form>
      <Frame>
        <input id="frame-digits" value={frameDigits} onChange={(e) => {
          if (onlyDigits.test(e.target.value)) setFrameDigits(e.target.value)
        }} />
      </Frame>
      <Moving />
      <MovingMemo />
      <NativeDriven />
      <input id="free" defaultValue="free" onChange={count} />
      <textarea id="free-area" defaultValue="free" onChange={count} />
      <select id="free-select" defaultValue="b" onChange={count}>
        <option value="a">A</option>
        <option value="b">B</option>
      </select>
      <input type="checkbox" id="free-box" defaultChecked={false} onChange={count} />
      <input type="radio" name="free" id="free-radio-a" defaultChecked onChange={count} />
      <input type="radio" name="free" id="free-radio-b" onChange={count} />
      <p id="state">{JSON.stringify({ digits, text, max, area, fruit, many, box, color, changes, both, outer, formText, stopped, captured, dialog: dialog.name, frameDigits })}</p>
      <Link id="to-home" to="/">Home</Link>
    </main>
  )
}
`

const NAV = `import { Link } from "gatsby"

export default function ControlledNav() {
  return <main><Link id="to-controlled" to="/controlled/">Controlled fields</Link></main>
}
`

/** the server-rendered DOM survived hydration (production builds report no hydration errors) */
const hydrated = (page: any) =>
  page.evaluate(() => {
    const w = window as any
    return !!w.__ssrNode?.isConnected && w.__ssrNode === document.getElementById("ssr-marker")
  })

/** types `text` at position `at` of the field (in `frame`, by default the page's main frame) */
async function typeAt(page: any, selector: string, at: number, text: string, frame = page) {
  await frame.focus(selector)
  await frame.$eval(selector, (el: HTMLInputElement, p: number) => el.setSelectionRange(p, p), at)
  await page.keyboard.type(text)
}

/** value and selection of a text field */
const field = (page: any, selector: string) =>
  page.$eval(selector, (el: HTMLInputElement) => [el.value, el.selectionStart, el.selectionEnd])
const checked = (page: any, ...selectors: string[]) =>
  page.evaluate(
    (s: string[]) => s.map((x) => (document.querySelector(x) as HTMLInputElement).checked),
    selectors,
  )
const selected = (page: any, selector: string) =>
  page.$eval(selector, (el: HTMLSelectElement) => [...el.selectedOptions].map((o) => o.value))
const state = async (page: any) => JSON.parse(await page.textContent("#state"))

/** what React 19 does on the page (each scenario starts with a freshly loaded page) */
const scenarios: Record<string, (page: any) => Promise<void>> = {
  "rejected typing is undone, accepted typing keeps the caret": async (page) => {
    // a digits-only mask
    await typeAt(page, "#digits", 2, "a")
    expect(await field(page, "#digits")).toEqual(["12", 2, 2])
    await page.keyboard.type("3")
    expect(await field(page, "#digits")).toEqual(["123", 3, 3])
    await typeAt(page, "#digits", 1, "5")
    expect(await field(page, "#digits")).toEqual(["1523", 2, 2])
    // undone like React: the caret goes to the end
    await page.keyboard.type("x")
    expect(await field(page, "#digits")).toEqual(["1523", 4, 4])
    // accepted typing in the middle
    await typeAt(page, "#text", 1, "2")
    expect(await field(page, "#text")).toEqual(["123", 2, 2])
    await page.keyboard.type("ab")
    expect(await field(page, "#text")).toEqual(["12ab3", 4, 4])
    await page.keyboard.press("Backspace")
    expect(await field(page, "#text")).toEqual(["12a3", 3, 3])
    // a locked value, with and without onChange
    await typeAt(page, "#locked", 6, "x")
    expect(await field(page, "#locked")).toEqual(["locked", 6, 6])
    await page.keyboard.press("Backspace")
    expect(await field(page, "#locked")).toEqual(["locked", 6, 6])
    await typeAt(page, "#no-handler", 5, "x")
    expect(await field(page, "#no-handler")).toEqual(["fixed", 5, 5])
    // a maximum length in state
    await typeAt(page, "#max", 3, "defg")
    expect(await field(page, "#max")).toEqual(["abcde", 5, 5])
    // a value the handler changes
    await typeAt(page, "#upper", 4, "q")
    expect(await field(page, "#upper")).toEqual(["12A3Q", 5, 5])
    // onInput runs before onChange: the field is restored after both
    await typeAt(page, "#both", 1, "x")
    expect(await field(page, "#both")).toEqual(["7", 1, 1])
    await page.keyboard.type("8")
    expect(await field(page, "#both")).toEqual(["78", 2, 2])
    expect(await page.evaluate(() => (window as any).__inputs)).toBe(2)
    // a handler that stops the propagation
    await typeAt(page, "#stopped", 1, "x")
    expect(await field(page, "#stopped")).toEqual(["5", 1, 1])
    await page.keyboard.type("6")
    expect(await field(page, "#stopped")).toEqual(["56", 2, 2])
    expect(await page.evaluate(() => (window as any).__leaked)).toBe(undefined)
    // a native listener that runs after Redact's sees what was typed, and its update is kept
    await typeAt(page, "#native", 1, "at")
    expect(await field(page, "#native")).toEqual(["nat", 3, 3])
    await typeAt(page, "#native", 1, "o")
    expect(await field(page, "#native")).toEqual(["noat", 2, 2])
    expect(await state(page)).toMatchObject({
      digits: "1523",
      text: "12a3q",
      max: "abcde",
      both: "78",
      stopped: "56",
    })
  },

  "a capture handler that stops input": async (page) => {
    // React then calls no onChange and restores nothing: what was typed stays until `change`
    await typeAt(page, "#capture-stopped", 1, "3")
    expect(await field(page, "#capture-stopped")).toEqual(["93", 2, 2])
    expect(await state(page)).toMatchObject({ captured: "9" })
    await page.focus("#free")
    expect(await field(page, "#capture-stopped")).toEqual(["93", 2, 2])
    expect(await state(page)).toMatchObject({ captured: "93" })
    await typeAt(page, "#capture-stopped", 2, "x")
    expect(await field(page, "#capture-stopped")).toEqual(["93x", 3, 3])
    await page.focus("#free")
    expect(await field(page, "#capture-stopped")).toEqual(["93", 2, 2])
    expect(await state(page)).toMatchObject({ captured: "93" })
  },

  "fields in a portal and in an iframe": async (page) => {
    // rendered through a portal into an iframe's document (first: before anything rendered the
    // field again, so the first change it gets is rejected)
    const frame = await (await page.waitForSelector("#frame")).contentFrame()
    await frame.waitForSelector("#frame-digits")
    await typeAt(page, "#frame-digits", 1, "a", frame)
    expect(await field(frame, "#frame-digits")).toEqual(["4", 1, 1])
    await page.keyboard.type("5")
    expect(await field(frame, "#frame-digits")).toEqual(["45", 2, 2])
    await page.keyboard.type("b")
    expect(await field(frame, "#frame-digits")).toEqual(["45", 2, 2])
    await typeAt(page, "#frame-digits", 1, "6", frame)
    expect(await field(frame, "#frame-digits")).toEqual(["465", 2, 2])
    // a portal moved from the page into an iframe
    await typeAt(page, "#moving", 1, "x")
    expect(await field(page, "#moving")).toEqual(["7", 1, 1])
    await page.click("#move")
    const moved = await (await page.$("#moving-frame")).contentFrame()
    await moved.waitForSelector("#moving")
    await typeAt(page, "#moving", 1, "y", moved)
    expect(await field(moved, "#moving")).toEqual(["7", 1, 1])
    await page.keyboard.type("8")
    expect(await field(moved, "#moving")).toEqual(["78", 2, 2])
    // the same, but the field is not rendered again when it moves (React mounts it again, Redact
    // moves the element): the first keystroke typed in the iframe is a rejected one
    await typeAt(page, "#moving-memo", 1, "x")
    expect(await field(page, "#moving-memo")).toEqual(["3", 1, 1])
    await page.click("#move-memo")
    const movedMemo = await (await page.$("#moving-memo-frame")).contentFrame()
    await movedMemo.waitForSelector("#moving-memo")
    await typeAt(page, "#moving-memo", 1, "b", movedMemo)
    expect(await field(movedMemo, "#moving-memo")).toEqual(["3", 1, 1])
    await page.keyboard.type("4")
    expect(await field(movedMemo, "#moving-memo")).toEqual(["34", 2, 2])
    // only the form's onChange sets the field, and the form is its React ancestor through a portal
    await page.waitForSelector("#dialog-name")
    await typeAt(page, "#dialog-name", 1, "yz")
    expect(await field(page, "#dialog-name")).toEqual(["xyz", 3, 3])
    await page.focus("#free")
    expect(await field(page, "#dialog-name")).toEqual(["xyz", 3, 3])
    expect(await state(page)).toMatchObject({ dialog: "xyz", frameDigits: "465" })
  },

  textarea: async (page) => {
    await typeAt(page, "#area", 2, "c")
    expect(await field(page, "#area")).toEqual(["abc", 3, 3])
    await page.keyboard.type("1")
    expect(await field(page, "#area")).toEqual(["abc", 3, 3])
    await typeAt(page, "#area", 1, "z")
    expect(await field(page, "#area")).toEqual(["azbc", 2, 2])
    expect(await state(page)).toMatchObject({ area: "azbc" })
  },

  select: async (page) => {
    await page.selectOption("#fruit", "banana")
    expect(await selected(page, "#fruit")).toEqual(["banana"])
    await page.selectOption("#fruit", "cherry")
    expect(await selected(page, "#fruit")).toEqual(["banana"])
    await page.selectOption("#many", ["a", "b"])
    expect(await selected(page, "#many")).toEqual(["a", "b"])
    await page.selectOption("#many", ["b", "c"])
    expect(await selected(page, "#many")).toEqual(["a", "b"])
    expect(await state(page)).toMatchObject({ fruit: "banana", many: ["a", "b"] })
  },

  "checkboxes and radios": async (page) => {
    await page.click("#locked-box")
    expect(await checked(page, "#locked-box")).toEqual([true])
    await page.click("#box")
    expect(await checked(page, "#box")).toEqual([true])
    await page.click("#box")
    expect(await checked(page, "#box")).toEqual([false])
    // without onChange
    await page.click("#readonly-box")
    expect(await checked(page, "#readonly-box")).toEqual([false])
    // with a click handler on a parent
    await page.click("#parent-box")
    expect(await checked(page, "#parent-box")).toEqual([false])
    // the form's onChange accepts what the checkbox's own onChange ignores
    await page.click("#outer-box")
    expect(await checked(page, "#outer-box")).toEqual([true])
    expect(await page.evaluate(() => (window as any).__boxChanges)).toBe(1)
    // the whole group is restored
    const radios = ["#radio-red", "#radio-green", "#radio-blue"]
    await page.click("#radio-green")
    expect(await checked(page, ...radios)).toEqual([false, true, false])
    await page.click("#radio-blue")
    expect(await checked(page, ...radios)).toEqual([false, true, false])
    expect(await state(page)).toMatchObject({ box: false, outer: true, color: "green" })
  },

  "uncontrolled fields stay as the user left them": async (page) => {
    await typeAt(page, "#free", 4, "x")
    expect(await field(page, "#free")).toEqual(["freex", 5, 5])
    await typeAt(page, "#free-area", 2, "x")
    expect(await field(page, "#free-area")).toEqual(["frxee", 3, 3])
    await page.selectOption("#free-select", "a")
    expect(await selected(page, "#free-select")).toEqual(["a"])
    await page.click("#free-box")
    expect(await checked(page, "#free-box")).toEqual([true])
    await page.click("#free-radio-b")
    expect(await checked(page, "#free-radio-a", "#free-radio-b")).toEqual([false, true])
    // a field whose value only a form's onChange sets: React calls it on every input, Redact on
    // `change` (when the field loses focus); what was typed stays, as with React
    await typeAt(page, "#form-text", 4, "y")
    expect(await field(page, "#form-text")).toEqual(["formy", 5, 5])
    await page.focus("#free")
    expect(await field(page, "#form-text")).toEqual(["formy", 5, 5])
    expect(await state(page)).toMatchObject({ formText: "formy", changes: 5 })
  },
}

describe("e2e: controlled fields with Redact", () => {
  let site: string
  beforeAll(() => {
    site = redactFixtureCopy({
      "src/pages/controlled.tsx": PAGE,
      "src/pages/controlled-nav.tsx": NAV,
    })
    execFileSync(process.execPath, [coreBin, "build"], {
      cwd: site,
      stdio: "pipe",
      env: { ...process.env, GOATLY_SILENT: "1" },
    })
  })
  // (Windows: files the stopped processes had open may be released a moment later)
  afterAll(() => fs.rmSync(site, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }))

  it("server-renders the controlled values", () => {
    const html = fs.readFileSync(path.join(site, "public/controlled/index.html"), "utf8")
    expect(html).toContain('<input id="digits" value="12"/>')
    expect(html).toContain('<textarea id="area">ab</textarea>')
    expect(html).toContain('<option value="apple" selected="">Apple</option>')
    expect(html).toMatch(/<input type="checkbox" id="locked-box" checked=""\/>/)
    expect(html).toMatch(
      /<input type="radio" name="color" id="radio-red" value="red" checked=""\/>/,
    )
    // the patches are in the browser bundle
    const assets = path.join(site, "public/assets")
    const js = fs
      .readdirSync(assets)
      .filter((f) => f.endsWith(".js"))
      .map((f) => fs.readFileSync(path.join(assets, f), "utf8"))
      .join("\n")
    expect(js).toContain("__goatlyRestore")
  })

  describe.skipIf(!chromium)("in the browser", () => {
    let server: ChildProcess
    let browser: any
    const base = `http://127.0.0.1:${serve}`
    beforeAll(async () => {
      server = spawn(process.execPath, [coreBin, "serve", "-p", String(serve), "-H", "127.0.0.1"], {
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

    for (const how of ["hydrated", "client-rendered"] as const) {
      describe(how, () => {
        for (const [name, scenario] of Object.entries(scenarios)) {
          it(name, async () => {
            const { page, errors } = await newPage(browser)
            if (how === "hydrated") {
              await page.goto(`${base}/controlled/`)
              await page.waitForFunction(() => (window as any).__initialClientRender === true)
              expect(await hydrated(page)).toBe(true)
            } else {
              await page.goto(`${base}/controlled-nav/`)
              await page.waitForFunction(() => (window as any).__initialClientRender === true)
              await page.click("#to-controlled")
              await page.waitForSelector("#digits")
            }
            await scenario(page)
            expect(errors).toEqual([])
            await page.close()
          })
        }
      })
    }
  })

  describe("in develop", () => {
    let child: ChildProcess
    let browser: any
    const base = `http://localhost:${develop}`
    beforeAll(async () => {
      child = spawn(process.execPath, [coreBin, "develop", "-p", String(develop)], {
        cwd: site,
        stdio: "pipe",
      })
      await waitForOutput(child, "/___graphql", "dev server")
      if (chromium) browser = await chromium.launch()
    })
    afterAll(async () => {
      await browser?.close()
      await stopProcess(child)
    })

    it("server-renders the controlled values (Node's module hooks)", async () => {
      const html = await (await fetch(`${base}/controlled/`)).text()
      expect(html).toContain('<input id="digits" value="12"/>')
      expect(html).toContain('<textarea id="area">ab</textarea>')
    })

    it.skipIf(!chromium)("restores controlled fields in the dev client", async () => {
      for (const scenario of Object.values(scenarios)) {
        const { page, errors } = await newPage(browser)
        await page.goto(`${base}/controlled/`)
        await page.waitForFunction(() => (window as any).__initialClientRender === true)
        expect(await hydrated(page)).toBe(true)
        await scenario(page)
        expect(errors).toEqual([])
        await page.close()
      }
    })
  })
})
