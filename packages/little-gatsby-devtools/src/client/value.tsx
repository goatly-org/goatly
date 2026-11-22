import { createContext, useContext, useState, type ReactNode } from "react"
import type { PathSegment, Shown } from "../protocol"
import { MAX_STRING, RPC, SHOW_LIMITS } from "../protocol"
import { usePanel } from "./context"
import { formatPath, num, pathKey } from "./format"
import { errorCode, errorMessage } from "./rpc"

// a lazy tree of a `Shown` node value: elided values, long strings and further items of containers
// load on demand with `value({ id, path, offset })`; refs jump to the path where the value is shown

type Container = Extract<Shown, { t: "arr" | "obj" | "map" | "set" }>

interface Tree {
  /** what `loaded` and `pages` belong to (a new data file or node version drops them) */
  key: string
  /** a value loaded in place of what the node response showed at a path */
  loaded: Map<string, Shown>
  /** further pages of a container, in order */
  pages: Map<string, Container[]>
  /** explicitly opened (true) or closed (false) containers */
  open: Map<string, boolean>
  errors: Map<string, PathProblem>
  busy: Set<string>
}

interface PathProblem {
  message: string
  /** the node changed since the shown revision: offer a reload (shown until the node is refetched:
   * `of` is the node response it was found for) */
  stale?: { of: Shown }
}

interface TreeApi {
  tree: Tree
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

function emptyTree(key: string, open = new Map<string, boolean>()): Tree {
  return { key, loaded: new Map(), pages: new Map(), open, errors: new Map(), busy: new Set() }
}

/** open by default: the node, and its fields of at most this many items */
const OPEN_ITEMS = 20

export function ValueTree({
  id,
  revision,
  value,
  resetKey,
}: {
  id: string
  /** the NodeDetail's revision: parts load from it or fail with STALE */
  revision: string
  value: Shown
  /** includes the revision: what loads for one revision is never shown in another */
  resetKey: string
}) {
  const { call } = usePanel()
  const [tree, setTree] = useState(() => emptyTree(resetKey))
  // drop loaded values of an earlier data file or node version (keep what is open)
  let current = tree
  if (tree.key !== resetKey) {
    current = emptyTree(resetKey, tree.open)
    setTree(current)
  }
  // a refetch of the same revision (e.g. after "reload") retries what was stale
  const errors = withoutStale(current.errors, value)

  const update = (key: string, fn: (draft: Tree) => void) =>
    setTree((prev) => {
      if (prev.key !== key) return prev
      const next: Tree = {
        ...prev,
        loaded: new Map(prev.loaded),
        pages: new Map(prev.pages),
        open: new Map(prev.open),
        errors: new Map(prev.errors),
        busy: new Set(prev.busy),
      }
      fn(next)
      return next
    })

  const api: TreeApi = {
    tree: errors === current.errors ? current : { ...current, errors },
    load(path, offset) {
      const key = pathKey(path)
      const treeKey = current.key
      update(treeKey, (draft) => {
        draft.busy.add(key)
        draft.errors.delete(key)
      })
      call(RPC.value, { id, path, offset, revision }).then(
        (result) =>
          update(treeKey, (draft) => {
            draft.busy.delete(key)
            if (!result) {
              draft.errors.set(key, { message: "The node no longer exists.", stale: { of: value } })
            } else if (offset === undefined) {
              const before = draft.loaded.get(key) ?? find(value, path)
              if (
                result.value.t === "str" &&
                before?.t === "str" &&
                result.value.v.length <= before.v.length
              ) {
                // (no more than shown: keep it, not a "cut" note)
                draft.errors.set(key, { message: "The full string is not available." })
              } else {
                draft.loaded.set(key, result.value)
              }
            } else if (isContainer(result.value)) {
              draft.pages.set(key, [...(draft.pages.get(key) ?? []), result.value])
            }
          }),
        (error: unknown) =>
          update(treeKey, (draft) => {
            draft.busy.delete(key)
            const code = errorCode(error)
            draft.errors.set(
              key,
              code === "STALE"
                ? { message: "This node changed since it was loaded.", stale: { of: value } }
                : code === "NOT_FOUND"
                  ? {
                      message: "This path no longer exists in the node (it changed).",
                      stale: { of: value },
                    }
                  : { message: errorMessage(error) },
            )
          }),
      )
    },
    isOpen(path, depth, count) {
      return (
        current.open.get(pathKey(path)) ?? (depth === 0 || (depth === 1 && count <= OPEN_ITEMS))
      )
    },
    setOpen(path, open) {
      update(current.key, (draft) => draft.open.set(pathKey(path), open))
    },
    goTo(target, from) {
      // open the target and everything above it, then scroll to it once rendered
      update(current.key, (draft) => {
        for (let i = 0; i <= target.length; i++) draft.open.set(pathKey(target.slice(0, i)), true)
      })
      const key = pathKey(target)
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          const element = document.querySelector<HTMLElement>(`[data-path="${CSS.escape(key)}"]`)
          if (!element) {
            update(current.key, (draft) =>
              draft.errors.set(pathKey(from), {
                message: "The target is not on screen (in an unloaded part).",
              }),
            )
            return
          }
          element.scrollIntoView({ block: "center", behavior: "smooth" })
          element.classList.remove("flash")
          void element.offsetWidth
          element.classList.add("flash")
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

function withoutStale(errors: Map<string, PathProblem>, value: Shown): Map<string, PathProblem> {
  let out = errors
  for (const [key, problem] of errors) {
    if (!problem.stale || problem.stale.of === value) continue
    if (out === errors) out = new Map(errors)
    out.delete(key)
  }
  return out
}

/** the value at a path of a node response (as far as it was shown) */
function find(root: Shown, path: PathSegment[]): Shown | undefined {
  let value: Shown | undefined = root
  for (let i = 0; i < path.length && value; i++) {
    const segment = path[i]
    switch (value.t) {
      case "arr":
      case "set":
        value = typeof segment === "number" ? value.items[segment - value.offset] : undefined
        break
      case "obj":
        value = value.entries.find(([key]) => key === segment)?.[1]
        break
      case "map": {
        const entry =
          typeof segment === "number" ? value.entries[segment - value.offset] : undefined
        const side = path[++i]
        value = entry && (side === 0 || side === 1) ? entry[side] : undefined
        break
      }
      default:
        value = undefined
    }
  }
  return value
}

function isContainer(value: Shown): value is Container {
  return value.t === "arr" || value.t === "obj" || value.t === "map" || value.t === "set"
}

/** one row: a label and a value (a container opens below) */
function Entry({
  label,
  path,
  value,
  depth,
}: {
  label: ReactNode
  path: PathSegment[]
  value: Shown
  depth: number
}) {
  const { tree } = useTree()
  const key = pathKey(path)
  const shown = tree.loaded.get(key) ?? value
  if (isContainer(shown)) {
    return <ContainerEntry label={label} path={path} value={shown} depth={depth} />
  }
  return (
    <div className="vrow" data-path={key}>
      <span className="vtoggle-space" aria-hidden="true" />
      {label !== null && <span className="vkey">{label}</span>}
      <Leaf path={path} value={shown} />
      <PathError path={path} />
    </div>
  )
}

function PathError({ path }: { path: PathSegment[] }) {
  const { tree } = useTree()
  const { refresh } = usePanel()
  const problem = tree.errors.get(pathKey(path))
  if (!problem) return null
  return (
    <span className="verror">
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

function LoadButton({
  path,
  offset,
  children,
}: {
  path: PathSegment[]
  offset?: number
  children: ReactNode
}) {
  const { tree, load } = useTree()
  const busy = tree.busy.has(pathKey(path))
  return (
    <button type="button" className="vload" disabled={busy} onClick={() => load(path, offset)}>
      {busy ? "loading…" : children}
    </button>
  )
}

function Leaf({ path, value }: { path: PathSegment[]; value: Exclude<Shown, Container> }) {
  const { tree, goTo } = useTree()
  switch (value.t) {
    case "null":
    case "undefined":
      return <span className="v-kw">{value.t}</span>
    case "bool":
      return <span className="v-kw">{String(value.v)}</span>
    case "num":
      return <span className="v-num">{"special" in value ? value.special : String(value.v)}</span>
    case "bigint":
      return <span className="v-num">{value.v}n</span>
    case "str": {
      const rest = value.len - value.v.length
      // loaded at its path: as much as value() sends (MAX_STRING), loading again gets no more
      const cut = rest > 0 && tree.loaded.get(pathKey(path))?.t === "str"
      return (
        <span
          className={value.v.length > SHOW_LIMITS.string ? "v-str-wrap v-str-long" : "v-str-wrap"}
        >
          <span className="v-str">{JSON.stringify(value.v)}</span>
          {cut ? (
            <span
              className="muted"
              title={`the panel loads at most ${num(MAX_STRING)} characters of a string`}
            >
              {" "}
              …cut at {MAX_STRING_LABEL} ({num(value.len)} chars)
            </span>
          ) : (
            rest > 0 && (
              <>
                <span className="muted"> …({num(rest)} more chars)</span>
                {!tree.errors.has(pathKey(path)) && (
                  <LoadButton path={path}>load full string</LoadButton>
                )}
              </>
            )
          )}
        </span>
      )
    }
    case "date":
      return (
        <span className="v-special">
          <span className="vtype">Date</span> {value.v ?? "Invalid Date"}
        </span>
      )
    case "regexp":
      return <span className="v-special">{value.v}</span>
    case "bytes":
      return (
        <span className="v-special">
          <span className="vtype">
            {value.ctor}({num(value.len)})
          </span>{" "}
          <span className="v-hex">{value.hex.replace(/(..)(?!$)/g, "$1 ")}</span>
          {value.len * 2 > value.hex.length && <span className="muted"> …</span>}
        </span>
      )
    case "error":
      return (
        <span className="v-error">
          <span className="vtype">{value.name}</span> {value.message}
        </span>
      )
    case "ref":
      return (
        <span className="v-ref">
          <button
            type="button"
            className="vload"
            title="a value shown earlier in this node (a cycle or a shared reference)"
            onClick={() => goTo(value.path, path)}
          >
            ↗ {formatPath(value.path)}
          </button>
          {tree.errors.has(pathKey(path)) && <LoadButton path={path}>show here</LoadButton>}
        </span>
      )
    case "elided":
      return (
        <span className="v-elided">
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
      return <span className="v-other">{value.v}</span>
  }
}

/** a Map entry's leaf key, inline before its value: loads, ref targets and errors at the key path */
function MapKey({ path, value }: { path: PathSegment[]; value: Exclude<Shown, Container> }) {
  return (
    <span className="vmapkey" data-path={pathKey(path)}>
      <Leaf path={path} value={value} />
      <PathError path={path} /> =&gt;
    </span>
  )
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

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/

const MAX_STRING_LABEL =
  MAX_STRING % (1024 * 1024) === 0 ? `${MAX_STRING / 1024 / 1024} MiB` : `${num(MAX_STRING)} chars`

function ContainerEntry({
  label,
  path,
  value,
  depth,
}: {
  label: ReactNode
  path: PathSegment[]
  value: Container
  depth: number
}) {
  const { tree, isOpen, setOpen } = useTree()
  const key = pathKey(path)
  const count = value.t === "arr" ? value.len : value.size
  const open = isOpen(path, depth, count)
  const pages = [value, ...(tree.pages.get(key) ?? [])]
  const last = pages[pages.length - 1]
  const nextOffset =
    last.offset + (last.t === "obj" || last.t === "map" ? last.entries.length : last.items.length)

  const children: ReactNode[] = []
  for (const page of pages) {
    if (page.t === "arr" || page.t === "set") {
      page.items.forEach((item, i) => {
        const index = page.offset + i
        children.push(
          <Entry
            key={index}
            label={<span className="vindex">{index}</span>}
            path={[...path, index]}
            value={item}
            depth={depth + 1}
          />,
        )
      })
    } else if (page.t === "obj") {
      for (const [name, item] of page.entries) {
        children.push(
          <Entry
            key={`k${name}`}
            label={IDENTIFIER.test(name) ? name : JSON.stringify(name)}
            path={[...path, name]}
            value={item}
            depth={depth + 1}
          />,
        )
      }
    } else {
      page.entries.forEach(([entryKey, entryValue], i) => {
        const index = page.offset + i
        const keyPath = [...path, index, 0]
        // a key loaded in place (an elided key, or a ref's "show here") counts, not the shown one
        const keyShown = tree.loaded.get(pathKey(keyPath)) ?? entryKey
        children.push(
          isContainer(keyShown) || keyShown.t === "elided" ? (
            <div key={index} className="vgroup">
              <div className="vrow">
                <span className="vtoggle-space" aria-hidden="true" />
                <span className="vindex">{index}</span>
              </div>
              <div className="vchildren">
                <Entry label="key" path={keyPath} value={entryKey} depth={depth + 2} />
                <Entry
                  label="value"
                  path={[...path, index, 1]}
                  value={entryValue}
                  depth={depth + 2}
                />
              </div>
            </div>
          ) : (
            <Entry
              key={index}
              label={<MapKey path={keyPath} value={keyShown} />}
              path={[...path, index, 1]}
              value={entryValue}
              depth={depth + 1}
            />
          ),
        )
      })
    }
  }

  return (
    <div className="vgroup" data-path={key}>
      <div className="vrow">
        <button
          type="button"
          className="vtoggle"
          aria-label={open ? "collapse" : "expand"}
          aria-expanded={open}
          onClick={() => setOpen(path, !open)}
        >
          {open ? "▾" : "▸"}
        </button>
        {label !== null && <span className="vkey">{label}</span>}
        <button type="button" className="vsummary" onClick={() => setOpen(path, !open)}>
          {describe(value)}
        </button>
        <PathError path={path} />
      </div>
      {open && (
        <div className="vchildren">
          {children}
          {count === 0 && <div className="vrow muted">(empty)</div>}
          {last.more > 0 && (
            <div className="vrow">
              <span className="vtoggle-space" aria-hidden="true" />
              <LoadButton path={path} offset={nextOffset}>
                {num(last.more)} more…
              </LoadButton>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
