import fs from "node:fs"
import path from "node:path"
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { patches } from "../src/redact-patches/effects-order"
import {
  chromium,
  coreBin,
  newPage,
  redactFixtureCopy,
  stopProcess,
  waitForOutput,
  removeSite,
  freePort,
} from "./e2e-helpers"

/**
 * Effects run in React's order with Redact (@goatly/redact's patch, src/redact-patches/
 * effects-order.ts): useEffect/useLayoutEffect child before parent and siblings in tree order, on
 * hydration, client-side rendering, updates and unmounts. The expected logs are what the same page
 * logs with React 19 (the React version of goatly).
 */

const SERVE = await freePort()
const DEVELOP = await freePort()

/** logs into `window.__order`, like the fixture's wrapRootElement, index page and gatsby-browser */
const PAGE = `import { Activity, Suspense, lazy, useEffect, useLayoutEffect, useState, type ReactNode } from "react"
import { Link } from "gatsby"

const log = (entry: string) => ((window as any).__order ??= []).push(entry)

/** logs its passive (+/-) and layout (L+/L-) effects and cleanups */
function Node({ name, dep, children }: { name: string; dep?: unknown; children?: ReactNode }) {
  useLayoutEffect(() => {
    log(\`L+\${name}\`)
    return () => log(\`L-\${name}\`)
  }, [dep])
  useEffect(() => {
    log(\`+\${name}\`)
    return () => log(\`-\${name}\`)
  }, [dep])
  return <div data-node={name}>{children}</div>
}

/** two passive effects of one component run in hook order */
function Pair({ dep }: { dep: unknown }) {
  useEffect(() => {
    log("+pair1")
    return () => log("-pair1")
  }, [dep])
  useEffect(() => {
    log("+pair2")
    return () => log("-pair2")
  }, [dep])
  return null
}

function Item({ name, index }: { name: string; index: number }) {
  return (
    <Node name={name} dep={index}>
      <Node name={\`\${name}.child\`} dep={index} />
    </Node>
  )
}

/** a component with its own state (updated together with another one in one event) */
const setters: Record<string, (update: (n: number) => number) => void> = {}
function Leaf({ name }: { name: string }) {
  const [n, setN] = useState(0)
  setters[name] = setN
  return <Node name={name} dep={n} />
}

const Lazy = lazy(async () => {
  await new Promise((resolve) => setTimeout(resolve, 50))
  return { default: ({ name }: { name: string }) => <Node name={name} /> }
})

export default function EffectsOrder() {
  const [a, setA] = useState(0)
  const [b, setB] = useState(0)
  const [showC2, setShowC2] = useState(true)
  const [items, setItems] = useState(["x", "y", "z"])
  const [activity, setActivity] = useState<"visible" | "hidden" | null>(null)
  const [showLazy, setShowLazy] = useState(false)
  return (
    <main>
      <h1>Effects order</h1>
      <button id="a" onClick={() => setA(a + 1)}>a</button>
      <button id="b" onClick={() => setB(b + 1)}>b</button>
      <button id="c2" onClick={() => setShowC2(!showC2)}>c2</button>
      <button
        id="mixed"
        onClick={() => {
          setA(a + 1)
          setShowC2(!showC2)
        }}
      >
        mixed
      </button>
      <button id="reorder" onClick={() => setItems([items[2]!, items[0]!, items[1]!])}>
        reorder
      </button>
      <button id="replace" onClick={() => setItems(["w", items[0]!, items[2]!])}>replace</button>
      <button
        id="batch"
        onClick={() => {
          setters.Y!((n) => n + 1)
          setters.X!((n) => n + 1)
        }}
      >
        batch
      </button>
      <button id="activity" onClick={() => setActivity(activity === "visible" ? "hidden" : "visible")}>
        activity
      </button>
      <button id="lazy" onClick={() => setShowLazy(!showLazy)}>lazy</button>
      <Node name="P" dep={a}>
        <Node name="C1" dep={b}>
          <Node name="G1" dep={a} />
        </Node>
        {showC2 && (
          <Node name="C2">
            <Node name="G2" />
            <Node name="G3" />
          </Node>
        )}
        <Node name="C3" dep={b} />
        <Pair dep={a} />
      </Node>
      <Node name="S" dep={b} />
      <ul>
        {items.map((item, index) => (
          <Item key={item} name={item} index={index} />
        ))}
      </ul>
      <section>
        <div>
          <Leaf name="X" />
        </div>
        <Leaf name="Y" />
      </section>
      {activity && (
        <Activity mode={activity}>
          <Node name="H">
            <Node name="H1" />
          </Node>
        </Activity>
      )}
      {showLazy && (
        <Suspense fallback={<Node name="F" />}>
          <Node name="L">
            <Lazy name="L1" />
          </Node>
          <Node name="L2" />
        </Suspense>
      )}
      <Link id="to-home" to="/">
        home
      </Link>
    </main>
  )
}
`

/** a log written as its entries separated by spaces */
const SPECIAL: Record<string, string> = { AFTER_PAGE: "after page effect", HOME: "home effect" }
const log = (entries: string) => entries.split(/\s+/).map((e) => SPECIAL[e] ?? e)

/** the page's effects when it mounts (layout effects, then passive effects; child first) */
const MOUNT_LAYOUT =
  "L+G1 L+C1 L+G2 L+G3 L+C2 L+C3 L+P L+S L+x.child L+x L+y.child L+y L+z.child L+z L+X L+Y"
const MOUNT_PASSIVE =
  "+G1 +C1 +G2 +G3 +C2 +C3 +pair1 +pair2 +P +S +x.child +x +y.child +y +z.child +z +X +Y"

/** what React 19 logs: the page after hydration, then after clicking each button */
const REACT = {
  // onRouteUpdate (the first page's, like Gatsby) after the layout effects, before the effects;
  // AfterPage (rendered by wrapRootElement after the page), then onInitialClientRender come last
  hydrate: log(`${MOUNT_LAYOUT} onRouteUpdate ${MOUNT_PASSIVE} AFTER_PAGE onInitialClientRender`),
  // only the components whose dependencies changed: cleanups, then effects, child first
  a: log("L-G1 L-P L+G1 L+P -G1 -pair1 -pair2 -P +G1 +pair1 +pair2 +P"),
  b: log("L-C1 L-C3 L-S L+C1 L+C3 L+S -C1 -C3 -S +C1 +C3 +S"),
  // an unmounted subtree cleans up parent first (like React)
  hide: log("L-C2 L-G2 L-G3 -C2 -G2 -G3"),
  show: log("L+G2 L+G3 L+C2 +G2 +G3 +C2"),
  hideAndUpdate: log(
    "L-C2 L-G2 L-G3 L-G1 L-P L+G1 L+P -C2 -G2 -G3 -G1 -pair1 -pair2 -P +G1 +pair1 +pair2 +P",
  ),
  showAndUpdate: log(
    "L-G1 L-P L+G1 L+G2 L+G3 L+C2 L+P -G1 -pair1 -pair2 -P +G1 +G2 +G3 +C2 +pair1 +pair2 +P",
  ),
  // a keyed list in its new order
  reorder: log(`L-z.child L-z L-x.child L-x L-y.child L-y L+z.child L+z L+x.child L+x L+y.child L+y
    -z.child -z -x.child -x -y.child -y +z.child +z +x.child +x +y.child +y`),
  replace: log(`L-x L-x.child L-z.child L-z L+w.child L+w L+z.child L+z
    -x -x.child -z.child -z +w.child +w +z.child +z`),
  // two components updated in one event (Y first): in tree order
  batch: log("L-X L-Y L+X L+Y -X -Y +X +Y"),
  activityMount: log("L+H1 L+H +H1 +H"),
  activityHide: log("L-H L-H1 -H -H1"),
  activityShow: log("L+H1 L+H +H1 +H"),
  // the fallback, then the content once the lazy component loaded
  lazy: log("L+F +F L-F L+L1 L+L L+L2 -F +L1 +L +L2"),
  lazyOff: log("L-L L-L1 L-L2 -L -L1 -L2"),
  // client-side navigation: the old page cleans up parent first, the new page's layout effects,
  // onRouteUpdate (in the same commit, like Gatsby), then the effects, and the focus moves from the
  // clicked link to the new page
  navigateAway:
    log(`L-P L-C1 L-G1 L-C2 L-G2 L-G3 L-C3 L-S L-w L-w.child L-z L-z.child L-y L-y.child L-X L-Y
    L-H L-H1 onRouteUpdate -P -C1 -G1 -C2 -G2 -G3 -C3 -pair1 -pair2 -S -w -w.child -z -z.child -y
    -y.child -X -Y -H -H1 HOME focus`),
  // (no focus event: the page container has kept the focus)
  navigateBack: log(`${MOUNT_LAYOUT} onRouteUpdate ${MOUNT_PASSIVE}`),
}

/** the log since the last call (`expected`: waits until it has as many entries) */
async function takeLog(page: any, expected: string[]) {
  await expect
    .poll(() => page.evaluate(() => ((window as any).__order ?? []).length))
    .toBeGreaterThanOrEqual(expected.length)
  // effects that would come late
  await page.waitForTimeout(50)
  return page.evaluate(() => {
    const w = window as any
    const entries = w.__order ?? []
    w.__order = []
    return entries
  })
}

/** clicks the buttons, in order, and returns the log after each click */
async function clickAll(page: any, steps: Array<[id: string, expected: string[]]>) {
  const logs: string[][] = []
  for (const [id, expected] of steps) {
    await page.click(`#${id}`)
    logs.push(await takeLog(page, expected))
  }
  return logs
}

const UPDATES: Array<[id: string, expected: string[]]> = [
  ["a", REACT.a],
  ["b", REACT.b],
  ["c2", REACT.hide],
  ["c2", REACT.show],
  ["mixed", REACT.hideAndUpdate],
  ["mixed", REACT.showAndUpdate],
  ["reorder", REACT.reorder],
  ["replace", REACT.replace],
  ["batch", REACT.batch],
]

/** the server-rendered DOM survived hydration */
const hydrated = (page: any) =>
  page.evaluate(() => {
    const w = window as any
    return !!w.__ssrNode?.isConnected && w.__ssrNode === document.getElementById("ssr-marker")
  })

describe("effect order with Redact (goatly's patch)", () => {
  /** the patch's sort, run on fibers made up for the test */
  const treeOrder: <T extends [any, ...unknown[]]>(entries: T[]) => T[] = new Function(
    `${patches[0]!.edits[0]![1].replace("function runEffects(root) {\n", "")}return goatlyTreeOrder`,
  )()
  type Fiber = {
    name: string
    t: number
    type?: unknown
    p: Fiber | null
    c: Fiber | null
    s: Fiber | null
    b?: any
  }
  /** a fiber with children (`t`: Redact's tag, 2 = function component) */
  function fiber(name: string, children: Fiber[] = [], t = 2, type?: unknown): Fiber {
    const f: Fiber = { name, t, type, p: null, c: children[0] ?? null, s: null }
    children.forEach((child, i) => {
      child.p = f
      child.s = children[i + 1] ?? null
    })
    return f
  }
  const names = (entries: Array<[Fiber, string?]>) =>
    entries.map(([f, extra]) => (extra ? `${f.name}:${extra}` : f.name))

  it("sorts effects child first and siblings in tree order, keeping each component's order", () => {
    const g1 = fiber("g1"),
      c1 = fiber("c1", [g1]),
      c2 = fiber("c2"),
      p = fiber("p", [c1, c2]),
      s = fiber("s")
    fiber("root", [p, s], 12)
    // queued as Redact renders: parent first; two effects of p
    const entries: Array<[Fiber, string?]> = [[p, "1"], [p, "2"], [c1], [g1], [c2], [s]]
    expect(names(treeOrder(entries))).toEqual(["g1", "c1", "c2", "p:1", "p:2", "s"])
    // components that rendered separately, in any order
    expect(names(treeOrder([[s], [c2], [g1, "a"], [p], [g1, "b"]]))).toEqual([
      "g1:a",
      "g1:b",
      "c2",
      "p",
      "s",
    ])
    // a copy: the queues a failed commit restores keep their order
    expect(names(entries)).toEqual(["p:1", "p:2", "c1", "g1", "c2", "s"])
  })

  it("puts a Fragment's ref before its children and a Suspense fallback after the content", () => {
    const fragment = Symbol.for("react.fragment")
    const a = fiber("a"),
      host = fiber("host", [a], 0),
      frag = fiber("frag", [host], 4, fragment),
      before = fiber("before"),
      after = fiber("after")
    fiber("root", [before, frag, after], 12)
    expect(names(treeOrder([[after], [a], [host, "ref"], [frag, "ref"], [before]]))).toEqual([
      "before",
      "frag:ref",
      "a",
      "host:ref",
      "after",
    ])
    // the fallback fragment of a Suspense boundary (`b.f`, not one of its children)
    const content = fiber("content"),
      fb = fiber("fallback-child"),
      fallback = fiber("fallback", [fb], 4),
      boundary = fiber("boundary", [content], 11)
    boundary.b = { f: fallback }
    fallback.p = boundary
    fiber("root", [boundary], 12)
    expect(names(treeOrder([[boundary], [fb], [content]]))).toEqual([
      "content",
      "fallback-child",
      "boundary",
    ])
  })

  it("keeps the order of roots and puts fibers no longer in the tree last", () => {
    const a = fiber("a"),
      b = fiber("b")
    fiber("root1", [a], 12)
    fiber("root2", [b], 12)
    const removed = fiber("removed")
    removed.p = a // no longer one of a's children
    expect(names(treeOrder([[b], [removed, "1"], [a], [removed, "2"]]))).toEqual([
      "b",
      "a",
      "removed:1",
      "removed:2",
    ])
    const one: Array<[Fiber]> = [[a]]
    expect(treeOrder(one)).toBe(one)
  })

  describe("in a site", () => {
    let dir: string
    beforeAll(() => {
      dir = redactFixtureCopy({ "src/pages/effects-order.tsx": PAGE })
      execFileSync(process.execPath, [coreBin, "build"], {
        cwd: dir,
        stdio: "pipe",
        env: { ...process.env, GOATLY_SILENT: "1" },
      })
    })
    afterAll(() => {
      if (dir) removeSite(dir)
    })

    it("server-renders the page (effects do not run on the server)", () => {
      const html = fs.readFileSync(path.join(dir, "public/effects-order/index.html"), "utf8")
      const nodes = [...html.matchAll(/data-node="([^"]+)"/g)].map((m) => m[1])
      expect(nodes).toEqual("P C1 G1 C2 G2 G3 C3 S x x.child y y.child z z.child X Y".split(" "))
      expect(html).not.toContain("__order")
    })

    describe.skipIf(!chromium)("in the browser (goatly serve)", () => {
      let server: ChildProcess
      let browser: any
      beforeAll(async () => {
        server = spawn(
          process.execPath,
          [coreBin, "serve", "-p", String(SERVE), "-H", "127.0.0.1"],
          {
            cwd: dir,
            stdio: "pipe",
          },
        )
        await waitForOutput(server, "You can now view", "serve")
        browser = await chromium.launch()
      })
      afterAll(async () => {
        await browser?.close()
        await stopProcess(server)
      })

      const load = async () => {
        const { page, errors } = await newPage(browser, { warnings: true })
        await page.goto(`http://127.0.0.1:${SERVE}/effects-order/`)
        await page.waitForFunction(() => (window as any).__initialClientRender === true)
        return { page, errors }
      }

      it("hydrates: effects child first, then wrapRootElement's, then onInitialClientRender", async () => {
        const { page, errors } = await load()
        expect(await takeLog(page, REACT.hydrate)).toEqual(REACT.hydrate)
        expect(await hydrated(page)).toBe(true)
        expect(errors).toEqual([])
        await page.close()
      })

      it("updates: cleanups, then effects, of the changed components in tree order", async () => {
        const { page, errors } = await load()
        await takeLog(page, REACT.hydrate)
        expect(await clickAll(page, UPDATES)).toEqual(UPDATES.map(([, expected]) => expected))
        expect(await hydrated(page)).toBe(true)
        expect(errors).toEqual([])
        await page.close()
      })

      it("Activity and Suspense (Redact's own effect paths)", async () => {
        const { page, errors } = await load()
        await takeLog(page, REACT.hydrate)
        const steps: Array<[string, string[]]> = [
          ["activity", REACT.activityMount],
          ["activity", REACT.activityHide],
          ["activity", REACT.activityShow],
          ["lazy", REACT.lazy],
          ["lazy", REACT.lazyOff],
        ]
        expect(await clickAll(page, steps)).toEqual(steps.map(([, expected]) => expected))
        expect(errors).toEqual([])
        await page.close()
      })

      it("client-side navigation: unmounts and mounts like React, around onRouteUpdate", async () => {
        const { page, errors } = await load()
        await takeLog(page, REACT.hydrate)
        // the list is [w, z, y], the Activity is visible
        await clickAll(page, [
          ["reorder", REACT.reorder],
          ["replace", REACT.replace],
          ["activity", REACT.activityMount],
        ])
        await page.click("#to-home")
        expect(await takeLog(page, REACT.navigateAway)).toEqual(REACT.navigateAway)
        await page.evaluate(() => (window as any).___navigate("/effects-order/"))
        expect(await takeLog(page, REACT.navigateBack)).toEqual(REACT.navigateBack)
        // and it updates like after hydration
        expect(await clickAll(page, UPDATES.slice(0, 3))).toEqual(
          UPDATES.slice(0, 3).map(([, expected]) => expected),
        )
        expect(errors).toEqual([])
        await page.close()
      })
    })

    describe.skipIf(!chromium)("in develop", () => {
      let server: ChildProcess
      let browser: any
      beforeAll(async () => {
        server = spawn(
          process.execPath,
          [coreBin, "develop", "-p", String(DEVELOP), "-H", "127.0.0.1"],
          {
            cwd: dir,
            stdio: "pipe",
          },
        )
        await waitForOutput(server, "You can now view", "develop")
        browser = await chromium.launch()
      })
      afterAll(async () => {
        await browser?.close()
        await stopProcess(server)
      })

      it("runs effects in React's order (Redact's development build)", async () => {
        const { page, errors } = await newPage(browser)
        await page.goto(`http://127.0.0.1:${DEVELOP}/effects-order/`)
        await page.waitForFunction(() => (window as any).__initialClientRender === true)
        expect(await takeLog(page, REACT.hydrate)).toEqual(REACT.hydrate)
        expect(await hydrated(page)).toBe(true)
        expect(await clickAll(page, UPDATES)).toEqual(UPDATES.map(([, expected]) => expected))
        expect(errors).toEqual([])
        await page.close()
      })
    })
  })
})
