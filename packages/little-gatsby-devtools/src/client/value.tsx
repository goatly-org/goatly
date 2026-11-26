import { createContext, useContext, useState, type ReactNode } from "react"
import type { PathSegment, Shown } from "../protocol"
import { MAX_STRING, RPC, SHOW_LIMITS } from "../protocol"
import { IDENTIFIER, formatPath, num, pathKey } from "./format"
import { usePanel } from "./hooks"
import { errorCode, errorMessage } from "./rpc"

// a lazy tree of a `Shown` node value: elided values, long strings and further items of containers
// load on demand with `value({ id, path, offset })`; refs jump to the path where the value is shown

type Container = Extract<Shown, { t: "arr" | "obj" | "map" | "set" }>

/** what happened at a path of the value */
interface PathState {
  /** a value loaded in place of what the node response showed */
  loaded?: Shown
  /** further pages of a container, in order */
  pages?: Container[]
  /** explicitly opened (true) or closed (false) */
  open?: boolean
  busy?: boolean
  /** stale: the node changed since the shown revision (offer a reload) */
  error?: { message: string; stale?: boolean }
}

interface TreeApi {
  at: (path: PathSegment[]) => PathState
  load: (path: PathSegment[], offset?: number) => void
  isOpen: (path: PathSegment[], depth: number, count: number) => boolean
  setOpen: (path: PathSegment[], open: boolean) => void
  goTo: (target: PathSegment[], from: PathSegment[]) => void
}

const TreeContext = createContext<TreeApi | null>(null)

function useTree(): TreeApi {
  const api = useContext(TreeContext)
  if (!api) throw new Error("useTree outside ValueTree")
  return api
}

/** open by default: the node, and its fields of at most this many items */
const OPEN_ITEMS = 20

/** `revision`: the NodeDetail's; parts load from it (or fail with STALE) and are dropped with it */
export function ValueTree({ id, revision, value }: { id: string; revision: string; value: Shown }) {
  const { call } = usePanel()
  const [tree, setTree] = useState({ revision, paths: new Map<string, PathState>() })
  let { paths } = tree
  if (tree.revision !== revision) {
    // a new version of the node: drop what was loaded, keep what is open
    paths = new Map()
    for (const [key, { open }] of tree.paths) if (open !== undefined) paths.set(key, { open })
    setTree({ revision, paths })
  }

  /** merges `patch` into the state at `path` (dropped once the revision changed) */
  const update = (path: PathSegment[], patch: PathState | ((state: PathState) => PathState)) => {
    const key = pathKey(path)
    setTree((prev) => {
      if (prev.revision !== revision) return prev
      const next = new Map(prev.paths)
      const state = next.get(key) ?? {}
      next.set(key, { ...state, ...(typeof patch === "function" ? patch(state) : patch) })
      return { revision, paths: next }
    })
  }

  const api: TreeApi = {
    at: (path) => paths.get(pathKey(path)) ?? {},
    load(path, offset) {
      update(path, { busy: true, error: undefined })
      call(RPC.value, { id, path, offset, revision }).then(
        (result) =>
          update(path, (state) => {
            if (!result) return { busy: false, error: { message: GONE, stale: true } }
            if (offset === undefined) return { busy: false, loaded: result.value }
            const page = isContainer(result.value) ? [result.value] : []
            return { busy: false, pages: [...(state.pages ?? []), ...page] }
          }),
        (error: unknown) => update(path, { busy: false, error: problem(error) }),
      )
    },
    isOpen: (path, depth, count) =>
      paths.get(pathKey(path))?.open ?? (depth === 0 || (depth === 1 && count <= OPEN_ITEMS)),
    setOpen: (path, open) => update(path, { open }),
    goTo(target, from) {
      // open the target and everything above it, then scroll to it once rendered
      for (let i = 0; i <= target.length; i++) update(target.slice(0, i), { open: true })
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          const selector = `[data-path="${CSS.escape(pathKey(target))}"]`
          const element = document.querySelector<HTMLElement>(selector)
          if (!element) {
            const message = "The target is not on screen (in an unloaded part)."
            return update(from, { error: { message } })
          }
          element.scrollIntoView({ block: "center", behavior: "smooth" })
          element.querySelector<HTMLElement>("button")?.focus({ preventScroll: true })
        }),
      )
    },
  }

  return (
    <TreeContext.Provider value={api}>
      <div className="vtree mono">
        <Entry label={null} path={[]} value={value} depth={0} />
      </div>
    </TreeContext.Provider>
  )
}

const GONE = "The node no longer exists."

function problem(error: unknown): PathState["error"] {
  const code = errorCode(error)
  if (code === "STALE") return { message: "This node changed since it was loaded.", stale: true }
  if (code === "NOT_FOUND")
    return { message: "This path no longer exists in the node (it changed).", stale: true }
  return { message: errorMessage(error) }
}

function isContainer(value: Shown): value is Container {
  return value.t === "arr" || value.t === "obj" || value.t === "map" || value.t === "set"
}

/** a line of the tree: `toggle` (a container's) or the space for one */
function Row({
  path,
  toggle,
  children,
}: {
  path?: string
  toggle?: ReactNode
  children: ReactNode
}) {
  return (
    <div className="vrow" data-path={path}>
      {toggle ?? <span className="vtoggle" aria-hidden="true" />}
      {children}
    </div>
  )
}

/** one row: a label and a value (a container opens below) */
function Entry(props: { label: ReactNode; path: PathSegment[]; value: Shown; depth: number }) {
  const { label, path } = props
  const value = useTree().at(path).loaded ?? props.value
  if (isContainer(value)) return <ContainerEntry {...props} value={value} />
  return (
    <Row path={pathKey(path)}>
      {label !== null && <span className="vkey">{label}</span>}
      <Leaf path={path} value={value} />
      <PathError path={path} />
    </Row>
  )
}

function PathError({ path }: { path: PathSegment[] }) {
  const { refresh } = usePanel()
  const problem = useTree().at(path).error
  if (!problem) return null
  return (
    <span className="error">
      {problem.message}
      {problem.stale && (
        <>
          {" "}
          <button type="button" className="vload" onClick={refresh}>
            reload
          </button>
        </>
      )}
    </span>
  )
}

function LoadButton(props: { path: PathSegment[]; offset?: number; children: ReactNode }) {
  const { at, load } = useTree()
  const busy = at(props.path).busy
  return (
    <button
      type="button"
      className="vload"
      disabled={busy}
      onClick={() => load(props.path, props.offset)}
    >
      {busy ? "loading…" : props.children}
    </button>
  )
}

function Leaf({ path, value }: { path: PathSegment[]; value: Exclude<Shown, Container> }) {
  const { at, goTo } = useTree()
  const state = at(path)
  switch (value.t) {
    case "null":
    case "undefined":
      return <i className="v-kw">{value.t}</i>
    case "bool":
      return <i className="v-kw">{String(value.v)}</i>
    case "num":
      return <span className="v-num">{"special" in value ? value.special : String(value.v)}</span>
    case "bigint":
      return <span className="v-num">{value.v}n</span>
    case "str": {
      const rest = value.len - value.v.length
      return (
        <span className={value.v.length > SHOW_LIMITS.string ? "v-str-box v-long" : "v-str-box"}>
          <span className="v-str">{JSON.stringify(value.v)}</span>
          {/* loaded at its path: as much as value() sends (MAX_STRING), loading again gets no more */}
          {rest > 0 && state.loaded?.t === "str" ? (
            <span
              className="muted"
              title={`the panel loads at most ${num(MAX_STRING)} characters of a string`}
            >
              {" "}
              …cut at {num(MAX_STRING)} chars ({num(value.len)} chars)
            </span>
          ) : (
            rest > 0 && (
              <>
                <span className="muted"> …({num(rest)} more chars)</span>
                {!state.error && <LoadButton path={path}>load full string</LoadButton>}
              </>
            )
          )}
        </span>
      )
    }
    case "date":
      return (
        <span>
          <span className="muted">Date</span> {value.v ?? "Invalid Date"}
        </span>
      )
    case "regexp":
      return <span>{value.v}</span>
    case "bytes":
      return (
        <span className="muted">
          {value.ctor}({num(value.len)}) {value.hex.replace(/(..)(?!$)/g, "$1 ")}
          {value.len * 2 > value.hex.length && " …"}
        </span>
      )
    case "error":
      return (
        <span className="v-error">
          <span className="muted">{value.name}</span> {value.message}
        </span>
      )
    case "ref":
      return (
        <span>
          <button
            type="button"
            className="vload vref"
            title="a value shown earlier in this node (a cycle or a shared reference)"
            onClick={() => goTo(value.path, path)}
          >
            ↗ {formatPath(value.path)}
          </button>
          {state.error && <LoadButton path={path}>show here</LoadButton>}
        </span>
      )
    case "elided":
      return (
        <span>
          <span
            className="muted"
            title={value.kind === "depth" ? "nested too deep to show" : "the response was full"}
          >
            {value.preview}
          </span>
          <LoadButton path={path}>load</LoadButton>
        </span>
      )
    case "other":
      return <i className="muted">{value.v}</i>
  }
}

function describe(value: Container): string {
  switch (value.t) {
    case "arr":
      return `Array(${num(value.len)})`
    case "set":
      return `Set(${num(value.size)})`
    case "map":
      return `Map(${num(value.size)})`
    case "obj":
      return `${value.ctor ? `${value.ctor} ` : ""}{${num(value.size)} ${value.size === 1 ? "key" : "keys"}}`
  }
}

function ContainerEntry(props: {
  label: ReactNode
  path: PathSegment[]
  value: Container
  depth: number
}) {
  const { label, path, value } = props
  const { at, isOpen, setOpen } = useTree()
  const count = value.t === "arr" ? value.len : value.size
  const open = isOpen(path, props.depth, count)
  const depth = props.depth + 1
  const pages = [value, ...(at(path).pages ?? [])]
  const last = pages[pages.length - 1]
  const items = (page: Container) =>
    page.t === "obj" || page.t === "map" ? page.entries : page.items

  const children = pages.flatMap((page) =>
    page.t === "obj"
      ? page.entries.map(([name, item]) => (
          <Entry
            key={`k${name}`}
            label={IDENTIFIER.test(name) ? name : JSON.stringify(name)}
            path={[...path, name]}
            value={item}
            depth={depth}
          />
        ))
      : page.t === "map"
        ? // a Map entry: its index, with the key and the value below
          page.entries.map(([key, item], i) => (
            <div key={page.offset + i} className="vgroup">
              <Row>
                <span className="muted">{page.offset + i}</span>
              </Row>
              <div className="vchildren">
                <Entry
                  label="key"
                  path={[...path, page.offset + i, 0]}
                  value={key}
                  depth={depth + 1}
                />
                <Entry
                  label="value"
                  path={[...path, page.offset + i, 1]}
                  value={item}
                  depth={depth + 1}
                />
              </div>
            </div>
          ))
        : page.items.map((item, i) => (
            <Entry
              key={page.offset + i}
              label={<span className="muted">{page.offset + i}</span>}
              path={[...path, page.offset + i]}
              value={item}
              depth={depth}
            />
          )),
  )

  const toggle = () => setOpen(path, !open)
  return (
    <div className="vgroup" data-path={pathKey(path)}>
      <Row
        toggle={
          <button
            type="button"
            className="vtoggle bare"
            aria-label={open ? "collapse" : "expand"}
            aria-expanded={open}
            onClick={toggle}
          >
            {open ? "▾" : "▸"}
          </button>
        }
      >
        {label !== null && <span className="vkey">{label}</span>}
        <button type="button" className="bare" onClick={toggle}>
          {describe(value)}
        </button>
        <PathError path={path} />
      </Row>
      {open && (
        <div className="vchildren">
          {children}
          {count === 0 && <div className="vrow muted">(empty)</div>}
          {last.more > 0 && (
            <Row>
              <LoadButton path={path} offset={last.offset + items(last).length}>
                {num(last.more)} more…
              </LoadButton>
            </Row>
          )}
        </div>
      )}
    </div>
  )
}
