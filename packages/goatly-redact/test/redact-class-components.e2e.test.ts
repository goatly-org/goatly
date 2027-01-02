import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process"
import { rolldown } from "rolldown"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  chromium,
  coreBin,
  fixture,
  newPage,
  pkgDir,
  redactFixtureCopy,
  stopProcess,
  useRedactScript,
  waitForOutput,
  removeSite,
  freePort,
} from "./e2e-helpers"
import { patchRedactFile } from "../src/redact-patches"
import { redactFiles } from "../src/specifiers"

/**
 * Class components with @goatly/redact's patches of Redact (src/redact-patches/class-components.ts)
 * behave like React 19: legacy lifecycles (componentWillMount, componentWillReceiveProps,
 * componentWillUpdate, also UNSAFE_) on the server and in the browser, PureComponent, forceUpdate()
 * without shouldComponentUpdate, and the current this.props/this.state in those methods.
 * The expected logs are what React 19.2 does with the same components.
 */

const SERVE_PORT = await freePort()
const DEVELOP_PORT = await freePort()
const hasBun = spawnSync("bun", ["--version"]).status === 0

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-redact-class-"))
afterAll(() => removeSite(tmp))

/** server rendering through the renderer's Node hooks (dev SSR, Node code), like React's Fizz */
const SERVER_SCRIPT = `
${useRedactScript(fixture)}
const { Component, PureComponent, createContext, createElement: h } = await import("react")
const { renderToString } = await import("react-dom/server")
const out = {}
const log = []
const run = (name, element) => {
  log.length = 0
  try {
    log.push(renderToString(element))
  } catch (e) {
    log.push("threw " + e.message)
  }
  out[name] = log.slice()
}
class WillMount extends Component {
  constructor(props) { super(props); this.state = { n: 0 } }
  componentWillMount() { log.push("componentWillMount n=" + this.state.n); this.setState({ n: 1 }) }
  UNSAFE_componentWillMount() {
    log.push("UNSAFE_componentWillMount n=" + this.state.n)
    this.setState((s, p) => ({ n: s.n + 1, x: p.x }), () => log.push("callback (not on the server)"))
  }
  componentDidMount() { log.push("componentDidMount (not on the server)") }
  render() { return h("p", null, "n=" + this.state.n + " x=" + this.state.x) }
}
run("willMount", h(WillMount, { x: 7 }))
class Assign extends Component {
  state = { a: 0 }
  UNSAFE_componentWillMount() { this.setState({ b: 1 }); this.state = { a: 5 } }
  render() { return h("i", null, Object.keys(this.state).join() + this.state.a) }
}
run("assign", h(Assign))
class NewApi extends Component {
  state = {}
  static getDerivedStateFromProps() { return { g: 1 } }
  UNSAFE_componentWillMount() { log.push("not called with getDerivedStateFromProps") }
  render() { return h("u", null, String(this.state.g)) }
}
class Snapshot extends Component {
  getSnapshotBeforeUpdate() { return null }
  componentDidUpdate() {}
  componentWillMount() { log.push("not called with getSnapshotBeforeUpdate") }
  render() { return h("s", null, "snapshot") }
}
run("newApi", h("div", null, h(NewApi), h(Snapshot)))
const Ctx = createContext("default")
class WithContext extends PureComponent {
  static contextType = Ctx
  UNSAFE_componentWillMount() { this.setState({ c: this.context + "!" }) }
  render() { return h("b", null, this.state.c) }
}
run("context", h(Ctx.Provider, { value: "ctx" }, h(WithContext)))
class SetStateInRender extends Component {
  state = { n: 0 }
  render() { this.setState({ n: 1 }); return h("em", null, String(this.state.n)) }
}
run("setStateInRender", h(SetStateInRender))
let late
class LateSetState extends Component {
  state = { n: 0 }
  UNSAFE_componentWillMount() { late = () => this.setState({ n: 1 }) }
  render() { return h("em", null, String(this.state.n)) }
}
run("late", h(LateSetState))
late()
// a function updater is called with this = the instance
class UpdaterThis extends Component {
  state = { a: 1 }
  UNSAFE_componentWillMount() { this.setState(function (s) { return { a: this.props.n + s.a } }) }
  render() { return h("p", null, String(this.state.a)) }
}
run("updaterThis", h(UpdaterThis, { n: 7 }))
console.log(JSON.stringify(out))
`

/** React 19's output of SERVER_SCRIPT (react-dom/server) */
const SERVER_EXPECTED = {
  willMount: ["componentWillMount n=0", "UNSAFE_componentWillMount n=0", "<p>n=2 x=7</p>"],
  assign: ["<i>a5</i>"],
  newApi: ["<div><u>1</u><s>snapshot</s></div>"],
  context: ["<b>ctx!</b>"],
  // a no-op on the server, like React (Redact threw)
  setStateInRender: ["<em>0</em>"],
  late: ["<em>0</em>"],
  // (Redact called it without this)
  updaterThis: ["<p>8</p>"],
}

/** the browser scenarios: each logs what its class components do */
const BROWSER_SCENARIOS = `
import * as React from "react"
import { createRoot } from "react-dom/client"
const { Component, PureComponent, createElement: h, useState, useReducer, createContext } = React
const out = []
const log = (s) => out.push(s)
const wait = () => new Promise((r) => setTimeout(r, 30))
const scenarios = {}

scenarios.willMount = async (root, el) => {
  class A extends Component {
    constructor(p) { super(p); this.state = { n: 0 } }
    UNSAFE_componentWillMount() {
      log("cWM n=" + this.state.n + " x=" + this.props.x)
      this.setState({ n: 1 })
      this.setState((s, p) => ({ n: s.n + 1, px: p.x }), () => log("cb n=" + this.state.n))
      log("cWM after n=" + this.state.n)
    }
    componentDidMount() { log("cDM n=" + this.state.n + " px=" + this.state.px) }
    componentDidUpdate() { log("cDU") }
    render() { log("render n=" + this.state.n); return h("p", null, "n=" + this.state.n) }
  }
  root.render(h(A, { x: 7 })); await wait(); await wait()
  log(el.innerHTML)
}

scenarios.bothWillMounts = async (root) => {
  class A extends Component {
    state = { a: 0 }
    componentWillMount() { log("componentWillMount"); this.setState({ a: 1 }) }
    UNSAFE_componentWillMount() { log("UNSAFE_componentWillMount a=" + this.state.a); this.setState((s) => ({ a: s.a + 10 })) }
    render() { log("render a=" + this.state.a); return null }
  }
  root.render(h(A)); await wait()
}

scenarios.assignState = async (root) => {
  class A extends Component {
    state = { a: 0 }
    UNSAFE_componentWillMount() { this.setState({ b: 1 }); this.state = { a: 5 } }
    render() { log("render " + JSON.stringify(this.state)); return null }
  }
  root.render(h(A)); await wait(); await wait()
}

scenarios.receiveProps = async (root, el) => {
  let setV, force, child
  class Child extends Component {
    constructor(p) { super(p); this.state = { d: 0, own: 0 }; child = this }
    UNSAFE_componentWillReceiveProps(next) {
      log("cWRP this.v=" + this.props.v + " next.v=" + next.v + " this.d=" + this.state.d + " this.own=" + this.state.own)
      this.setState({ d: next.v * 10 }, () => log("cWRP cb"))
      this.setState((s, p) => ({ fromP: p.v }))
    }
    UNSAFE_componentWillUpdate(np, ns) { log("cWU this.v=" + this.props.v + " np.v=" + np.v + " this.d=" + this.state.d + " ns.d=" + ns.d + " this.own=" + this.state.own + " ns.own=" + ns.own + " ns.fromP=" + ns.fromP) }
    shouldComponentUpdate(np, ns) { log("sCU this.v=" + this.props.v + " np.v=" + np.v + " this.d=" + this.state.d + " ns.d=" + ns.d + " this.own=" + this.state.own + " ns.own=" + ns.own); return true }
    componentDidUpdate(pp, ps) { log("cDU pp.v=" + pp.v + " ps.d=" + ps.d + " v=" + this.props.v + " d=" + this.state.d) }
    render() { log("render v=" + this.props.v + " d=" + this.state.d + " own=" + this.state.own); return h("p", null, this.props.v + "/" + this.state.d + "/" + this.state.own) }
  }
  function Parent() {
    const [v, s] = useState(1); setV = s
    const [, f] = useReducer((x) => x + 1, 0); force = f
    return h(Child, { v })
  }
  root.render(h(Parent)); await wait()
  log("-- parent v=2"); setV(2); await wait()
  log("-- child own"); child.setState({ own: 1 }); await wait()
  log("-- parent re-render same v"); force(); await wait()
  log("-- parent + child update together"); setV(3); child.setState({ own: 2 }); await wait()
  log(el.innerHTML)
}

scenarios.receivePropsWithPendingUpdate = async (root, el) => {
  let setV, c
  class C extends Component {
    constructor(p) { super(p); c = this; this.state = { list: [] } }
    UNSAFE_componentWillReceiveProps(np) { this.setState((s) => ({ list: [...s.list, "cwrp" + np.v] })) }
    render() { return h("s", null, this.state.list.join(",")) }
  }
  function Parent() { const [v, s] = useState(0); setV = s; return h(C, { v }) }
  root.render(h(Parent)); await wait()
  c.setState((s) => ({ list: [...s.list, "own"] })); setV(1); await wait()
  log(el.innerHTML)
}

scenarios.receivePropsDefaultProps = async (root) => {
  let c, setV
  class C extends Component {
    static defaultProps = { d: 1 }
    constructor(p) { super(p); c = this; this.state = { n: 0 } }
    UNSAFE_componentWillReceiveProps(np) { log("C cWRP v=" + np.v + " d=" + np.d) }
    render() { log("C render v=" + this.props.v + " n=" + this.state.n); return null }
  }
  function Parent() { const [v, s] = useState(1); setV = s; return h(C, { v }) }
  root.render(h(Parent)); await wait()
  log("-- own setState"); c.setState({ n: 1 }); await wait()
  log("-- parent v=2"); setV(2); await wait()
}

scenarios.receiveContext = async (root) => {
  const Ctx = createContext(0)
  let setV
  class C extends Component {
    static contextType = Ctx
    UNSAFE_componentWillReceiveProps(np, nc) { log("C cWRP ctx " + this.context + "->" + nc) }
    UNSAFE_componentWillUpdate(np, ns, nc) { log("C cWU ctx " + this.context + "->" + nc) }
    render() { log("C render ctx=" + this.context); return null }
  }
  const element = h(C)
  function Provider() { const [v, s] = useState(0); setV = s; return h(Ctx.Provider, { value: v }, element) }
  root.render(h(Provider)); await wait()
  log("-- ctx=1"); setV(1); await wait()
}

scenarios.newLifecycles = async (root) => {
  let setV
  class G extends Component {
    state = {}
    static getDerivedStateFromProps(p) { return { v: p.v } }
    UNSAFE_componentWillMount() { log("G cWM (not called)") }
    UNSAFE_componentWillReceiveProps() { log("G cWRP (not called)") }
    UNSAFE_componentWillUpdate() { log("G cWU (not called)") }
    render() { log("G render v=" + this.state.v); return null }
  }
  class Snap extends Component {
    getSnapshotBeforeUpdate() { return null }
    componentDidUpdate() { log("Snap cDU") }
    componentWillMount() { log("Snap cWM (not called)") }
    componentWillReceiveProps() { log("Snap cWRP (not called)") }
    componentWillUpdate() { log("Snap cWU (not called)") }
    render() { log("Snap render"); return null }
  }
  function Parent() { const [v, s] = useState(1); setV = s; return h("div", null, h(G, { v }), h(Snap, { v })) }
  root.render(h(Parent)); await wait()
  setV(2); await wait()
}

scenarios.pure = async (root, el) => {
  let setV, force, setObj, p
  class P extends PureComponent {
    constructor(props) { super(props); this.state = { s: 0 }; p = this }
    componentDidUpdate() { log("P cDU") }
    render() { log("P render v=" + this.props.v + " s=" + this.state.s); return h("i", null, this.props.v + ":" + this.state.s) }
  }
  function Parent() {
    const [v, s] = useState(1); setV = s
    const [, f] = useReducer((x) => x + 1, 0); force = f
    const [obj, so] = useState(() => ({})); setObj = so
    return h(P, { v, obj })
  }
  root.render(h(Parent)); await wait()
  log("-- parent re-render same props"); force(); await wait()
  log("-- v=2"); setV(2); await wait()
  log("-- setState same value"); p.setState({ s: 0 }); await wait()
  log("-- setState s=1"); p.setState({ s: 1 }); await wait()
  log("-- setState null"); p.setState(() => null); await wait()
  log("-- forceUpdate"); p.forceUpdate(() => log("fu cb")); await wait()
  log("-- new obj prop"); setObj({}); await wait()
  log(el.innerHTML)
}

scenarios.pureDefaultProps = async (root) => {
  let force
  class P extends PureComponent {
    static defaultProps = { d: "x" }
    render() { log("P render d=" + this.props.d); return null }
  }
  function Parent() { const [, f] = useReducer((x) => x + 1, 0); force = f; return h(P, { v: 1 }) }
  root.render(h(Parent)); await wait()
  log("-- parent re-render"); force(); await wait()
}

scenarios.pureTransition = async (root, el) => {
  let p
  class P extends PureComponent {
    constructor(props) { super(props); p = this; this.state = { n: 0 } }
    render() { log("P render n=" + this.state.n); return h("i", null, String(this.state.n)) }
  }
  root.render(h(P)); await wait()
  React.startTransition(() => p.setState({ n: 0 })); await wait()
  React.startTransition(() => p.setState({ n: 1 })); await wait()
  log(el.innerHTML)
}

scenarios.forceUpdate = async (root, el) => {
  let f, ext = 0
  class F extends Component {
    constructor(p) { super(p); f = this; this.state = { a: 0 } }
    shouldComponentUpdate() { log("F sCU"); return false }
    UNSAFE_componentWillUpdate(np, ns) { log("F cWU ns.a=" + ns.a) }
    componentDidUpdate() { log("F cDU") }
    render() { log("F render ext=" + ext + " a=" + this.state.a); return h("b", null, ext + "/" + this.state.a) }
  }
  root.render(h(F)); await wait()
  log("-- forceUpdate"); ext = 1; f.forceUpdate(() => log("fu cb")); await wait()
  log("-- setState"); f.setState({ a: 1 }); await wait()
  log("-- setState + forceUpdate"); f.setState({ a: 2 }); f.forceUpdate(); await wait()
  log(el.innerHTML)
}

scenarios.shouldUpdateSeesCurrentState = async (root, el) => {
  let s
  class S extends Component {
    constructor(p) { super(p); s = this; this.state = { n: 0 } }
    shouldComponentUpdate(np, ns) { log("S sCU this.n=" + this.state.n + " ns.n=" + ns.n); return ns.n !== this.state.n }
    render() { log("S render n=" + this.state.n); return h("u", null, String(this.state.n)) }
  }
  root.render(h(S)); await wait()
  log("-- n=1"); s.setState({ n: 1 }); await wait()
  log("-- n=1 again"); s.setState({ n: 1 }); await wait()
  log("-- n=2 then 3 batched"); s.setState({ n: 2 }); s.setState((st) => ({ n: st.n + 1 })); await wait()
  log(el.innerHTML)
}

scenarios.didMountSetState = async (root) => {
  class C extends Component {
    state = { mounted: false }
    componentDidMount() { this.setState({ mounted: true }) }
    shouldComponentUpdate(np, ns) { log("sCU " + this.state.mounted + "->" + ns.mounted); return this.state.mounted !== ns.mounted }
    componentDidUpdate(pp, ps) { log("cDU " + ps.mounted + "->" + this.state.mounted) }
    render() { log("render " + this.state.mounted); return null }
  }
  root.render(h(C)); await wait(); await wait()
}

scenarios.sameElement = async (root) => {
  let setW, k
  class K extends Component {
    constructor(p) { super(p); k = this }
    UNSAFE_componentWillReceiveProps() { log("K cWRP") }
    render() { log("K render"); return null }
    componentDidUpdate() { log("K cDU") }
  }
  const element = h(K)
  function W() { const [n, s] = useState(0); setW = s; return h("div", null, String(n), element) }
  root.render(h(W)); await wait()
  log("-- W re-render"); setW(1); await wait()
  log("-- K setState null"); k.setState(null); await wait()
  log("-- K setState {}"); k.setState({}); await wait()
}

scenarios.suspendedUpdate = async (root, el) => {
  let resolve, c, data = null
  const promise = new Promise((r) => (resolve = r))
  class S extends PureComponent {
    constructor(p) { super(p); c = this; this.state = { want: false } }
    render() {
      log("S render want=" + this.state.want + " data=" + data)
      if (this.state.want && !data) throw promise.then(() => { data = "ok" })
      return h("span", null, String(data))
    }
  }
  root.render(h(React.Suspense, { fallback: h("i", null, "loading") }, h(S))); await wait()
  c.setState({ want: true }); await wait()
  resolve(); await new Promise((r) => setTimeout(r, 400))
  log(el.textContent)
}

// function updaters are called with this = the instance (in componentWillMount,
// componentWillReceiveProps, a setState of its own and one in a transition)
scenarios.updaterThis = async (root, el) => {
  let c, setV
  class C extends Component {
    constructor(p) { super(p); c = this; this.state = { log: [] } }
    UNSAFE_componentWillMount() { this.setState(function (s) { return { log: [...s.log, "cWM " + this.props.v] } }) }
    UNSAFE_componentWillReceiveProps(np) { this.setState(function (s) { return { log: [...s.log, "cWRP " + this.props.v + "->" + np.v] } }) }
    render() { return h("q", null, this.state.log.join(",")) }
  }
  function Parent() { const [v, s] = useState(1); setV = s; return h(C, { v }) }
  root.render(h(Parent)); await wait()
  setV(2); await wait()
  c.setState(function (s) { return { log: [...s.log, "own " + this.props.v] } }); await wait()
  React.startTransition(() => c.setState(function (s) { return { log: [...s.log, "transition " + this.props.v] } })); await wait()
  log(el.innerHTML)
}

// a class that skips its render does not render the function components below it either, unless they
// have an update of their own
scenarios.skippedChildren = async (root) => {
  let force, setOwn
  function Fn({ name }) { log("Fn render " + name); return null }
  function Own() { const [n, s] = useState(0); setOwn = s; log("Own render " + n); return null }
  class Never extends Component {
    shouldComponentUpdate() { return false }
    render() { return h("div", null, h(Fn, { name: "never" }), h(Own)) }
  }
  class Pure extends PureComponent {
    render() { return h("div", null, h(Fn, { name: "pure" })) }
  }
  function Parent() { const [n, f] = useReducer((x) => x + 1, 0); force = f; return [h(Never, { key: 1, n }), h(Pure, { key: 2, v: 1 })] }
  root.render(h(Parent)); await wait()
  log("-- parent re-render"); force(); await wait()
  log("-- parent + own update"); force(); setOwn(1); await wait()
}

window.__run = async () => {
  const results = {}
  for (const [name, fn] of Object.entries(scenarios)) {
    out.length = 0
    const el = document.createElement("div")
    document.body.appendChild(el)
    const root = createRoot(el)
    try { await fn(root, el) } catch (e) { log("threw " + e) }
    results[name] = out.slice()
    root.unmount()
  }
  return results
}
`

/** React 19's logs of BROWSER_SCENARIOS (the same in development and production builds) */
const BROWSER_EXPECTED: Record<string, string[]> = {
  willMount: ["cWM n=0 x=7", "cWM after n=0", "render n=2", "cDM n=2 px=7", "cb n=2", "<p>n=2</p>"],
  bothWillMounts: ["componentWillMount", "UNSAFE_componentWillMount a=0", "render a=11"],
  assignState: ['render {"a":5}'],
  receiveProps: [
    "render v=1 d=0 own=0",
    "-- parent v=2",
    "cWRP this.v=1 next.v=2 this.d=0 this.own=0",
    "sCU this.v=1 np.v=2 this.d=0 ns.d=20 this.own=0 ns.own=0",
    "cWU this.v=1 np.v=2 this.d=0 ns.d=20 this.own=0 ns.own=0 ns.fromP=2",
    "render v=2 d=20 own=0",
    "cDU pp.v=1 ps.d=0 v=2 d=20",
    "cWRP cb",
    "-- child own",
    "sCU this.v=2 np.v=2 this.d=20 ns.d=20 this.own=0 ns.own=1",
    "cWU this.v=2 np.v=2 this.d=20 ns.d=20 this.own=0 ns.own=1 ns.fromP=2",
    "render v=2 d=20 own=1",
    "cDU pp.v=2 ps.d=20 v=2 d=20",
    "-- parent re-render same v",
    "cWRP this.v=2 next.v=2 this.d=20 this.own=1",
    "sCU this.v=2 np.v=2 this.d=20 ns.d=20 this.own=1 ns.own=1",
    "cWU this.v=2 np.v=2 this.d=20 ns.d=20 this.own=1 ns.own=1 ns.fromP=2",
    "render v=2 d=20 own=1",
    "cDU pp.v=2 ps.d=20 v=2 d=20",
    "cWRP cb",
    "-- parent + child update together",
    "cWRP this.v=2 next.v=3 this.d=20 this.own=1",
    "sCU this.v=2 np.v=3 this.d=20 ns.d=30 this.own=1 ns.own=2",
    "cWU this.v=2 np.v=3 this.d=20 ns.d=30 this.own=1 ns.own=2 ns.fromP=3",
    "render v=3 d=30 own=2",
    "cDU pp.v=2 ps.d=20 v=3 d=30",
    "cWRP cb",
    "<p>3/30/2</p>",
  ],
  receivePropsWithPendingUpdate: ["<s>own,cwrp1</s>"],
  receivePropsDefaultProps: [
    "C render v=1 n=0",
    "-- own setState",
    "C render v=1 n=1",
    "-- parent v=2",
    "C cWRP v=2 d=1",
    "C render v=2 n=1",
  ],
  receiveContext: [
    "C render ctx=0",
    "-- ctx=1",
    "C cWRP ctx 0->1",
    "C cWU ctx 0->1",
    "C render ctx=1",
  ],
  newLifecycles: ["G render v=1", "Snap render", "G render v=2", "Snap render", "Snap cDU"],
  pure: [
    "P render v=1 s=0",
    "-- parent re-render same props",
    "-- v=2",
    "P render v=2 s=0",
    "P cDU",
    "-- setState same value",
    "-- setState s=1",
    "P render v=2 s=1",
    "P cDU",
    "-- setState null",
    "-- forceUpdate",
    "P render v=2 s=1",
    "P cDU",
    "fu cb",
    "-- new obj prop",
    "P render v=2 s=1",
    "P cDU",
    "<i>2:1</i>",
  ],
  pureDefaultProps: ["P render d=x", "-- parent re-render"],
  pureTransition: ["P render n=0", "P render n=1", "<i>1</i>"],
  forceUpdate: [
    "F render ext=0 a=0",
    "-- forceUpdate",
    "F cWU ns.a=0",
    "F render ext=1 a=0",
    "F cDU",
    "fu cb",
    "-- setState",
    "F sCU",
    "-- setState + forceUpdate",
    "F cWU ns.a=2",
    "F render ext=1 a=2",
    "F cDU",
    "<b>1/2</b>",
  ],
  shouldUpdateSeesCurrentState: [
    "S render n=0",
    "-- n=1",
    "S sCU this.n=0 ns.n=1",
    "S render n=1",
    "-- n=1 again",
    "S sCU this.n=1 ns.n=1",
    "-- n=2 then 3 batched",
    "S sCU this.n=1 ns.n=3",
    "S render n=3",
    "<u>3</u>",
  ],
  didMountSetState: ["render false", "sCU false->true", "render true", "cDU false->true"],
  sameElement: [
    "K render",
    "-- W re-render",
    "-- K setState null",
    "-- K setState {}",
    "K render",
    "K cDU",
  ],
  // a PureComponent whose update suspended renders again when the boundary retries
  suspendedUpdate: [
    "S render want=false data=null",
    "S render want=true data=null",
    "S render want=true data=null",
    "S render want=true data=ok",
    "ok",
  ],
  skippedChildren: [
    "Fn render never",
    "Own render 0",
    "Fn render pure",
    "-- parent re-render",
    "-- parent + own update",
    "Own render 1",
  ],
  updaterThis: ["<q>cWM 1,cWRP 1-&gt;2,own 2,transition 2</q>"],
}

describe("Redact class components (patched)", () => {
  it("call componentWillMount on the server, with setState merged (Node's module hooks)", () => {
    const script = path.join(tmp, "server.mjs")
    fs.writeFileSync(script, SERVER_SCRIPT)
    const run = spawnSync(process.execPath, [script], { cwd: fixture, encoding: "utf8" })
    expect(run.stderr).toBe("")
    expect(JSON.parse(run.stdout)).toEqual(SERVER_EXPECTED)
  })

  it.runIf(hasBun)("call componentWillMount on the server (Bun's loader)", () => {
    const script = path.join(tmp, "server-bun.mjs")
    fs.writeFileSync(script, SERVER_SCRIPT)
    const run = spawnSync("bun", [script], { cwd: fixture, encoding: "utf8" })
    expect(run.stderr).toBe("")
    expect(JSON.parse(run.stdout)).toEqual(SERVER_EXPECTED)
  })

  describe.skipIf(!chromium)("in the browser", () => {
    let browser: any
    beforeAll(async () => {
      browser = await chromium.launch()
    })
    afterAll(() => browser?.close())

    /** BROWSER_SCENARIOS bundled with Redact (and @goatly/redact's patches of it) */
    async function runScenarios(mode: "production" | "development") {
      const entry = path.join(tmp, "scenarios.js")
      fs.writeFileSync(entry, BROWSER_SCENARIOS)
      const files = redactFiles(pkgDir)
      const bundle = await rolldown({
        input: entry,
        platform: "browser",
        logLevel: "silent",
        transform: { define: { "process.env.NODE_ENV": JSON.stringify(mode) } },
        plugins: [
          {
            name: "redact",
            resolveId: (id) => files.get(id) ?? null,
            transform: (code, id) => {
              const patched = patchRedactFile(id, code)
              return patched === undefined ? null : { code: patched }
            },
          },
        ],
      })
      const { output } = await bundle.generate({ format: "iife" })
      await bundle.close()
      const { page, errors } = await newPage(browser, { warnings: true })
      await page.setContent("<!doctype html><html><body></body></html>")
      await page.addScriptTag({ content: output[0].code })
      const results = await page.evaluate(() => (window as any).__run())
      await page.close()
      return { results, errors }
    }

    for (const mode of ["production", "development"] as const)
      it(`run lifecycles like React (${mode} build)`, async () => {
        const { results, errors } = await runScenarios(mode)
        for (const [name, expected] of Object.entries(BROWSER_EXPECTED))
          expect(results[name], name).toEqual(expected)
        expect(errors).toEqual([])
      })
  })
})

/** a page with class components (built, served and developed, hydrated and rendered on navigation) */
const CLASS_PAGE = `import * as React from "react"
import { Link } from "gatsby"

const log: string[] = []
const record = (entry: string) => {
  if (typeof window === "undefined") return
  log.push(entry)
  ;(window as any).__classLog = log
}

// like react-side-effect (react-helmet): instances register in UNSAFE_componentWillMount
let mounted: DocTitle[] = []
let current: string | undefined
function emitChange() {
  current = mounted.length ? mounted[mounted.length - 1]!.props.title : undefined
  const title = current
  if (typeof window !== "undefined" && title !== undefined)
    requestAnimationFrame(() => {
      document.title = title
    })
}
class DocTitle extends React.PureComponent<{ title: string }> {
  UNSAFE_componentWillMount() {
    mounted.push(this)
    emitChange()
  }
  componentDidUpdate() {
    emitChange()
  }
  componentWillUnmount() {
    record("DocTitle: componentWillUnmount")
    mounted = mounted.filter((i) => i !== this)
    emitChange()
  }
  render() {
    return null
  }
}
const SideEffectState = () => <p id="side-effect">{\`side effect: \${current}\`}</p>

class WillMount extends React.Component<{ x: number }, { n: number; x?: number; calls: string[] }> {
  state = { n: 0, calls: [] as string[] }
  componentWillMount() {
    this.setState({ n: 1, calls: ["componentWillMount"] })
  }
  UNSAFE_componentWillMount() {
    this.setState(
      (s, p) => ({ n: s.n + 1, x: p.x, calls: [...s.calls, "UNSAFE_componentWillMount"] }),
      () => record(\`WillMount: setState callback n=\${this.state.n}\`),
    )
  }
  componentDidMount() {
    record(\`WillMount: componentDidMount n=\${this.state.n}\`)
  }
  render() {
    record(\`WillMount: render n=\${this.state.n}\`)
    return <p id="will-mount">{\`n=\${this.state.n} x=\${this.state.x} \${this.state.calls.join(",")}\`}</p>
  }
}

class NewApi extends React.Component<{}, { called?: boolean }> {
  state = {}
  static getDerivedStateFromProps() {
    return null
  }
  UNSAFE_componentWillMount() {
    this.setState({ called: true })
  }
  render() {
    return <p id="new-api">{this.state.called ? "componentWillMount called" : "componentWillMount skipped"}</p>
  }
}

class Receiver extends React.Component<{ v: number }, { derived: number; own: number }> {
  constructor(props: { v: number }) {
    super(props)
    this.state = { derived: props.v * 10, own: 0 }
  }
  UNSAFE_componentWillReceiveProps(next: { v: number }) {
    record(\`Receiver: componentWillReceiveProps v=\${this.props.v}->\${next.v}\`)
    this.setState({ derived: next.v * 10 })
  }
  UNSAFE_componentWillUpdate(next: { v: number }, nextState: { derived: number }) {
    record(\`Receiver: componentWillUpdate v=\${this.props.v}->\${next.v} derived=\${this.state.derived}->\${nextState.derived}\`)
  }
  render() {
    record(\`Receiver: render v=\${this.props.v} derived=\${this.state.derived}\`)
    return (
      <p id="receiver" onClick={() => this.setState((s) => ({ own: s.own + 1 }))}>
        {\`v=\${this.props.v} derived=\${this.state.derived} own=\${this.state.own}\`}
      </p>
    )
  }
}

class Pure extends React.PureComponent<{ v: number }, { s: number }> {
  state = { s: 0 }
  renders = 0
  render() {
    this.renders++
    return <p id="pure">{\`v=\${this.props.v} s=\${this.state.s} renders=\${this.renders}\`}</p>
  }
}

let external = 0
class Forced extends React.Component {
  shouldComponentUpdate() {
    return false
  }
  render() {
    return <p id="forced">{\`external=\${external}\`}</p>
  }
}

class Counter extends React.Component<{}, { n: number }> {
  state = { n: 0 }
  shouldComponentUpdate(_props: {}, next: { n: number }) {
    return next.n !== this.state.n
  }
  render() {
    return (
      <button id="counter" onClick={() => this.setState((s) => ({ n: s.n + 1 }))}>
        {\`count=\${this.state.n}\`}
      </button>
    )
  }
}

export default function ClassLifecycles() {
  const [v, setV] = React.useState(1)
  const [, rerender] = React.useReducer((x: number) => x + 1, 0)
  const pure = React.useRef<Pure>(null)
  const forced = React.useRef<Forced>(null)
  return (
    <main>
      <DocTitle title="Class lifecycles" />
      <SideEffectState />
      <WillMount x={7} />
      <NewApi />
      <Receiver v={v} />
      <Pure ref={pure} v={v} />
      <Forced ref={forced} />
      <Counter />
      <button id="parent-v" onClick={() => setV(v + 1)}>v+1</button>
      <button id="parent-rerender" onClick={rerender}>re-render</button>
      <button id="pure-same" onClick={() => pure.current!.setState({ s: 0 })}>same state</button>
      <button id="pure-next" onClick={() => pure.current!.setState((s) => ({ s: s.s + 1 }))}>next state</button>
      <button id="force" onClick={() => { external++; forced.current!.forceUpdate() }}>forceUpdate</button>
      <button id="forced-set-state" onClick={() => { external++; forced.current!.setState({}) }}>setState</button>
      <Link id="to-class-nav" to="/class-nav/">nav</Link>
    </main>
  )
}
`

const NAV_PAGE = `import { Link, type HeadFC } from "gatsby"

export default function ClassNav() {
  return (
    <main>
      <Link id="to-class" to="/class-lifecycles/">
        class lifecycles
      </Link>
    </main>
  )
}

export const Head: HeadFC = () => <title>Class nav</title>
`

/** what the server renders of CLASS_PAGE (componentWillMount ran, with its setState) */
const SERVER_MARKUP = [
  '<p id="side-effect">side effect: Class lifecycles</p>',
  '<p id="will-mount">n=2 x=7 componentWillMount,UNSAFE_componentWillMount</p>',
  '<p id="new-api">componentWillMount skipped</p>',
  '<p id="receiver">v=1 derived=10 own=0</p>',
  '<p id="pure">v=1 s=0 renders=1</p>',
]

const hydrated = (page: any) =>
  page.evaluate(() => {
    const w = window as any
    return !!w.__ssrNode?.isConnected && w.__ssrNode === document.getElementById("ssr-marker")
  })

const classLog = (page: any, prefix: string) =>
  page.evaluate(
    (p: string) => ((window as any).__classLog as string[]).filter((e) => e.startsWith(p)),
    prefix,
  )

/** the class page after it mounted (hydration or client rendering) */
async function expectMounted(page: any) {
  await expect
    .poll(() => page.textContent("#will-mount"))
    .toBe("n=2 x=7 componentWillMount,UNSAFE_componentWillMount")
  expect(await classLog(page, "WillMount:")).toEqual([
    "WillMount: render n=2",
    "WillMount: componentDidMount n=2",
    "WillMount: setState callback n=2",
  ])
  expect(await page.textContent("#new-api")).toBe("componentWillMount skipped")
  expect(await page.textContent("#side-effect")).toBe("side effect: Class lifecycles")
  await expect.poll(() => page.title()).toBe("Class lifecycles")
}

/** updates of the class page, as React does them */
async function exercise(page: any) {
  const text = (selector: string) => page.textContent(selector)
  await page.evaluate(() => ((window as any).__classLog.length = 0))
  await page.click("#parent-v")
  await expect.poll(() => text("#receiver")).toBe("v=2 derived=20 own=0")
  expect(await classLog(page, "Receiver:")).toEqual([
    "Receiver: componentWillReceiveProps v=1->2",
    "Receiver: componentWillUpdate v=1->2 derived=10->20",
    "Receiver: render v=2 derived=20",
  ])
  expect(await text("#pure")).toBe("v=2 s=0 renders=2")

  // an update of its own: no componentWillReceiveProps
  await page.evaluate(() => ((window as any).__classLog.length = 0))
  await page.click("#receiver")
  await expect.poll(() => text("#receiver")).toBe("v=2 derived=20 own=1")
  expect(await classLog(page, "Receiver:")).toEqual([
    "Receiver: componentWillUpdate v=2->2 derived=20->20",
    "Receiver: render v=2 derived=20",
  ])

  // PureComponent: no render for the same props or the same state
  await page.click("#parent-rerender")
  await page.click("#pure-same")
  await page.click("#pure-next")
  await expect.poll(() => text("#pure")).toBe("v=2 s=1 renders=3")

  // forceUpdate() renders although shouldComponentUpdate returns false; setState does not
  await page.click("#force")
  await expect.poll(() => text("#forced")).toBe("external=1")
  await page.click("#forced-set-state")
  await page.click("#force")
  await expect.poll(() => text("#forced")).toBe("external=3")

  // shouldComponentUpdate compares with the current this.state
  await page.click("#counter")
  await expect.poll(() => text("#counter")).toBe("count=1")
  await page.click("#counter")
  await expect.poll(() => text("#counter")).toBe("count=2")
}

describe("e2e: Redact class components in a site", () => {
  let site: string
  const read = (p: string) => fs.readFileSync(path.join(site, "public", p), "utf8")

  beforeAll(() => {
    site = redactFixtureCopy({
      "src/pages/class-lifecycles.tsx": CLASS_PAGE,
      "src/pages/class-nav.tsx": NAV_PAGE,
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

  it("server-renders after componentWillMount (build)", () => {
    const html = read("class-lifecycles/index.html")
    for (const markup of SERVER_MARKUP) expect(html).toContain(markup)
  })

  describe.skipIf(!chromium)("in the browser (goatly serve)", () => {
    let server: ChildProcess
    let browser: any
    const url = (p: string) => `http://127.0.0.1:${SERVE_PORT}${p}`

    beforeAll(async () => {
      server = spawn(
        process.execPath,
        [coreBin, "serve", "-p", String(SERVE_PORT), "-H", "127.0.0.1"],
        {
          cwd: site,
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

    it("hydrates (componentWillMount runs in the browser too) and updates like React", async () => {
      const { page, errors } = await newPage(browser, { warnings: true })
      await page.goto(url("/class-lifecycles/"))
      await page.waitForFunction(() => (window as any).__initialClientRender === true)
      await expectMounted(page)
      expect(await hydrated(page)).toBe(true)
      await exercise(page)
      expect(await hydrated(page)).toBe(true)
      expect(errors).toEqual([])
      await page.close()
    })

    it("renders on client-side navigation like React", async () => {
      const { page, errors } = await newPage(browser, { warnings: true })
      await page.goto(url("/class-nav/"))
      await page.waitForFunction(() => (window as any).__initialClientRender === true)
      await expect.poll(() => page.title()).toBe("Class nav")
      await page.evaluate(() => ((window as any).__noReload = true))
      await page.click("#to-class")
      await expectMounted(page)
      await exercise(page)
      // unmounted with the page, then mounted again
      await page.click("#to-class-nav")
      await page.waitForSelector("#to-class")
      expect(await classLog(page, "DocTitle:")).toEqual(["DocTitle: componentWillUnmount"])
      await page.evaluate(() => (document.title = "changed"))
      await page.click("#to-class")
      await expect.poll(() => page.textContent("#receiver")).toBe("v=1 derived=10 own=0")
      await expect.poll(() => page.title()).toBe("Class lifecycles")
      expect(await page.evaluate(() => (window as any).__noReload)).toBe(true)
      expect(errors).toEqual([])
      await page.close()
    })
  })

  describe("in develop", () => {
    let child: ChildProcess
    const base = `http://localhost:${DEVELOP_PORT}`
    beforeAll(async () => {
      child = spawn(process.execPath, [coreBin, "develop", "-p", String(DEVELOP_PORT)], {
        cwd: site,
        stdio: "pipe",
      })
      await waitForOutput(child, "/___graphql", "dev server")
    })
    afterAll(() => stopProcess(child))

    it("server-renders after componentWillMount (dev SSR)", async () => {
      const html = await (await fetch(`${base}/class-lifecycles/`)).text()
      for (const markup of SERVER_MARKUP) expect(html).toContain(markup)
    })

    it.skipIf(!chromium)("hydrates and updates like React", async () => {
      const browser = await chromium.launch()
      try {
        const { page, errors } = await newPage(browser, { warnings: true })
        await page.goto(`${base}/class-lifecycles/`)
        await page.waitForFunction(() => (window as any).__initialClientRender === true)
        await expectMounted(page)
        expect(await hydrated(page)).toBe(true)
        await exercise(page)
        expect(errors).toEqual([])
      } finally {
        await browser.close()
      }
    })
  })
})
