import type { HistoryLocation } from "./router/history"

/**
 * The `viewTransition` option of a navigation (`<Link>`, `useLink`, `LinkProvider`, `navigate`):
 * `true` runs it in a view transition, also when gatsby-config's `viewTransitions` is off; `false`
 * never; `{ types }` runs it in one with these types (`:active-view-transition-type()`).
 */
export type ViewTransitionOption = boolean | { types?: string[] }

/** `"back"`: a traversal to an earlier history entry; `"forward"`: any other navigation */
export type ViewTransitionDirection = "forward" | "back"

/**
 * The types of a navigation's view transition: its own, and its direction – unless its own types
 * name one (`types: ["back"]` on a "back to the list" link animates like the back button).
 */
export function transitionTypes(
  option: ViewTransitionOption,
  direction: ViewTransitionDirection,
): string[] {
  const own = typeof option === "object" ? (option.types ?? []) : []
  return own.includes("forward") || own.includes("back") ? [...own] : [...own, direction]
}

/** the time a history entry was made, from the key goatly's history gives it (see history.ts) */
const keyTime = (key: string | undefined) => (key === "initial" ? 0 : Number(key))

/** The Navigation API's index of the current history entry, where the browser has it. */
function entryIndex(): number | undefined {
  const navigation = (globalThis as { navigation?: { currentEntry?: { index: number } | null } })
    .navigation
  const index = navigation?.currentEntry?.index
  return typeof index === "number" && index >= 0 ? index : undefined
}

/**
 * Tells back from forward. Call it on every location change, in the order they happen (the history
 * listener): it compares the new entry with the one before. With the Navigation API, by their
 * index; otherwise (Safari before 26.2, Firefox before 147) by the time their key was made. That is
 * wrong for an entry replaced after a traversal, and for entries that goatly's history did not make
 * (`history.pushState` of another library, a fragment link without `<Link>`): they have no key and
 * count as the oldest, so going forward to one of them is "back".
 */
export function createDirectionTracker(initial: HistoryLocation) {
  let index = entryIndex()
  let previous = initial
  return (location: HistoryLocation, action: string): ViewTransitionDirection => {
    const before = { index, key: previous.key }
    index = entryIndex()
    previous = location
    if (action !== "POP") return "forward"
    if (index !== undefined && before.index !== undefined)
      return index < before.index ? "back" : "forward"
    return keyTime(location.key) < keyTime(before.key) ? "back" : "forward"
  }
}

const supportsTypes = () =>
  typeof ViewTransition === "function" && "types" in ViewTransition.prototype

/**
 * Runs `update` in a view transition (`document.startViewTransition`) and returns the transition.
 * `update` renders the new page and returns a promise that settles once it is in the document: the
 * browser shows the old page until then, and animates to what the document shows at that point.
 *
 * Without the API (or in a hidden document, where the browser would skip it) `update` runs right
 * away and nothing is returned.
 */
export function startViewTransition(
  update: () => Promise<void> | void,
  types: string[],
): ViewTransition | undefined {
  if (typeof document.startViewTransition !== "function" || document.visibilityState === "hidden") {
    void update()
    return undefined
  }
  const transition = supportsTypes()
    ? document.startViewTransition({ update, types })
    : document.startViewTransition(update)
  // the browser skips a transition when a newer one starts, on skipTransition(), on a duplicate
  // view-transition-name or after a timeout: its promises reject then, and the update runs anyway.
  // The first two are expected (AbortError); develop tells about the others, which are mistakes.
  const ignore = () => {}
  transition.ready.catch((error: unknown) => {
    if (process.env.NODE_ENV !== "production" && (error as Error)?.name !== "AbortError")
      console.warn(`[goatly] The view transition was skipped: ${String(error)}`)
  })
  transition.updateCallbackDone.catch(ignore)
  transition.finished.catch(ignore)
  return transition
}
