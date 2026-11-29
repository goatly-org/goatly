import type { RedactPatch } from "../redact-patches"

/**
 * Puts a commit's queued effects (entries `[fiber, …]`) into React's order: the order of React's
 * commit traversal, child before parent and siblings in tree order, a Suspense fallback after the
 * content, a Fragment's ref before its children (like React, and like Redact places Fragment refs).
 * Redact queues passive and insertion effects when a component's render returns (parent before
 * child), and the effects of components that re-rendered separately in one batch in the order they
 * rendered.
 *
 * It walks the tree as it is after the render, only into the branches that have queued effects,
 * and keeps the order of each fiber's own entries (hook order, refs last). Entries of fibers that
 * are no longer in the tree (removed in this commit; they are skipped when the effects run) come
 * last. Returns a copy: the rollback of a failed commit puts the original queues back.
 */
const TREE_ORDER = `function goatlyTreeOrder(entries) {
  if (entries.length < 2)
    return entries;
  const own = /* @__PURE__ */ new Map(), marked = /* @__PURE__ */ new Set(), tops = [];
  for (const entry of entries) {
    let list = own.get(entry[0]);
    if (!list) {
      own.set(entry[0], list = []);
      for (let fiber = entry[0]; !marked.has(fiber); fiber = fiber.p) {
        marked.add(fiber);
        if (!fiber.p) {
          tops.push(fiber);
          break;
        }
      }
    }
    list.push(entry);
  }
  const out = [], fragment = Symbol.for("react.fragment");
  const emit = (fiber) => {
    const list = own.get(fiber);
    if (list) {
      own.delete(fiber);
      for (const entry of list)
        out.push(entry);
    }
  };
  for (const top of tops) {
    const stack = [top, false];
    while (stack.length) {
      const done = stack.pop(), fiber = stack.pop();
      if (done) {
        emit(fiber);
        continue;
      }
      if (fiber.t === 4 && fiber.type === fragment)
        emit(fiber);
      else
        stack.push(fiber, true);
      const children = [];
      for (let child = fiber.c; child; child = child.s) {
        if (marked.has(child))
          children.push(child);
      }
      if (fiber.t === 11 && fiber.b?.f && marked.has(fiber.b.f))
        children.push(fiber.b.f);
      for (let i = children.length - 1; i >= 0; i--)
        stack.push(children[i], false);
    }
  }
  for (const entry of entries) {
    if (own.has(entry[0]))
      out.push(entry);
  }
  return out;
}
`

/** Passive, insertion and layout effects run child before parent and in tree order, like React. */
export const patches: RedactPatch[] = [
  {
    name: "effects in React's order (useEffect child before parent, components updated together in tree order)",
    file: "dist/dom/reconcile.js",
    edits: [
      ["function runEffects(root) {\n", `${TREE_ORDER}function runEffects(root) {\n`],
      [
        "      const [batch, insertion, layout] = batches;\n",
        "      const [batch, insertion, layout] = batches.map(goatlyTreeOrder);\n",
      ],
    ],
  },
]
