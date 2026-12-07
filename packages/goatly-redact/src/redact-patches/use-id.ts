import type { RedactPatch } from "../redact-patches"

/**
 * `useId` like React 19: ids that follow the tree (`_R_<tree>_`, `_R_<tree>H<n>_` for a component's
 * further ids), not the render order.
 *
 * Redact counts ids in render order on both sides (`:R0`, `:R1`, …), so one `useId` call the
 * browser makes and the server does not shifts every later id, and the first shifted id in an
 * attribute makes hydration re-create the page. Libraries do that: motion's `layout` and `drag`
 * render `MeasureLayout` (which calls `useId` through `usePresence`) in the browser only. React does
 * not mind, because its ids depend only on the position of the component in the tree.
 *
 * Redact's browser has React's tree ids already (`identifierStrategy: "react"`, used by its Next.js
 * integration): a component's tree id is forked for each child of an array, and once more below a
 * component that called `useId`. Its server renderer only counts. These patches turn the browser's
 * tree ids on for every root and give the server the same tree context (React Fizz's
 * `treeContext`), with the same arithmetic, so both write the same id for the same component. They
 * only work together: one group, applied all or none.
 *
 * A component with `Symbol.for("goatly.redact.treeRoot")` set renders its children at the root of
 * the tree: the renderer wraps the page in one, next to the marker it renders before the page (see
 * runtime/server.ts), which would otherwise move the page to another position than in the browser.
 */
const group = "use-id"

/** React's tree id arithmetic, as Redact's browser has it (dist/dom/react-ids.js) */
const LEADING_BIT =
  "const goatlyLeadingBit = (tree) => 1n << BigInt(tree.toString(2).length - 1);\n"
const FORK_ID = `${LEADING_BIT}function goatlyForkId(base, count, index) {
  const bit = goatlyLeadingBit(base);
  return bit << BigInt(32 - Math.clz32(count)) | BigInt(index + 1) * bit | base ^ bit;
}
`

export const patches: RedactPatch[] = [
  {
    name: "useId follows the tree like React (server)",
    file: "dist/server/dispatcher.js",
    group,
    edits: [
      // the frame carries the tree id of what is rendered (goatlyTree) and the number of ids of the
      // component being rendered (goatlyIds); no prefix like the browser (React: `_R_`)
      [
        `function beginSSR(identifierPrefix = ":R", nextFrame) {
  const previous = { frame, dispatcher: ReactSharedInternals.H };
  frame = nextFrame ?? { idCounter: 0, identifierPrefix, contextStack: [] };
`,
        `${LEADING_BIT}function beginSSR(identifierPrefix, nextFrame) {
  const previous = { frame, dispatcher: ReactSharedInternals.H };
  frame = nextFrame ?? { idCounter: 0, identifierPrefix: identifierPrefix ?? "", contextStack: [], goatlyTree: 1n, goatlyIds: null };
`,
      ],
      [
        "    return `${frame.identifierPrefix}${(frame.idCounter++).toString(36)}`;\n",
        `    const goatlyTree = frame.goatlyTree ?? 1n;
    const goatlyLocal = frame.goatlyIds ? frame.goatlyIds.n++ : 0;
    return "_" + frame.identifierPrefix + "R_" + (goatlyTree ^ goatlyLeadingBit(goatlyTree)).toString(32) + (goatlyLocal ? "H" + goatlyLocal.toString(32) : "") + "_";
`,
      ],
    ],
  },
  {
    name: "useId follows the tree like React (server rendering)",
    file: "dist/server/walk.js",
    group,
    edits: [
      // each child of an array (or iterable) gets its own tree id, like the browser's childrenToArray
      [
        `function walkNode(node, opts) {
  if (node == null || node === false || node === true)
    return;
`,
        `${FORK_ID}const GOATLY_TREE_ROOT = Symbol.for("goatly.redact.treeRoot");
function goatlyWalkChildren(nodes, opts) {
  const frame = currentSSRFrame();
  if (!frame) {
    for (const c of nodes)
      walkNode(c, opts);
    return;
  }
  const base = frame.goatlyTree ?? 1n;
  try {
    for (let i = 0; i < nodes.length; i++) {
      frame.goatlyTree = goatlyForkId(base, nodes.length, i);
      walkNode(nodes[i], opts);
    }
  } finally {
    frame.goatlyTree = base;
  }
}
function walkNode(node, opts) {
  if (node == null || node === false || node === true)
    return;
`,
      ],
      [
        `  if (Array.isArray(node)) {
    for (const c of node)
      walkNode(c, opts);
    return;
  }
  if (isFunction(node[Symbol.iterator])) {
    for (const item of node)
      walkNode(item, opts);
    return;
  }
`,
        `  if (Array.isArray(node)) {
    goatlyWalkChildren(node, opts);
    return;
  }
  if (isFunction(node[Symbol.iterator])) {
    goatlyWalkChildren(Array.from(node), opts);
    return;
  }
`,
      ],
      // a component's ids are numbered (H1, H2, …), and below a component that called useId the
      // tree id is forked once more (React: pushTreeContext(…, 1, 0))
      [
        `    const rendered = fn(props, ref);
    walkNode(rendered, opts);
`,
        `    const goatlyFrame = currentSSRFrame();
    if (!goatlyFrame) {
      walkNode(fn(props, ref), opts);
      return;
    }
    const goatlyIds = { n: 0 };
    let rendered;
    goatlyFrame.goatlyIds = goatlyIds;
    try {
      rendered = fn(props, ref);
    } finally {
      goatlyFrame.goatlyIds = null;
    }
    const goatlyTree = goatlyFrame.goatlyTree ?? 1n;
    goatlyFrame.goatlyTree = fn[GOATLY_TREE_ROOT] ? 1n : goatlyIds.n ? goatlyForkId(goatlyTree, 1, 0) : goatlyTree;
    try {
      walkNode(rendered, opts);
    } finally {
      goatlyFrame.goatlyTree = goatlyTree;
    }
`,
      ],
      // a boundary that suspends is rendered later (stream.js) at its own position in the tree
      [
        "  const contextSnapshot = snapshotContexts();\n",
        "  const contextSnapshot = snapshotContexts();\n  const goatlyTree = currentSSRFrame()?.goatlyTree;\n",
      ],
      [
        `      opts.onSuspend?.([
        id,
`,
        `      opts.onSuspend?.(Object.assign([
        id,
`,
      ],
      [
        `        thrownInfo.componentStack || opts.componentStack || ""
      ]);
`,
        `        thrownInfo.componentStack || opts.componentStack || ""
      ], { goatlyTree }));
`,
      ],
    ],
  },
  {
    name: "useId follows the tree like React (streamed Suspense boundaries)",
    file: "dist/server/stream.js",
    group,
    edits: [
      [
        "    const restore = applyContextSnapshot(b[3]);\n",
        "    const restore = applyContextSnapshot(b[3]);\n    currentSSRFrame().goatlyTree = b.goatlyTree ?? 1n;\n",
      ],
    ],
  },
  {
    // (createRoot gets React's client ids, `_r_0_`, too)
    name: "useId follows the tree like React (browser)",
    file: "dist/dom/root-internal.js",
    group,
    edits: [
      [
        '  if (options.identifierStrategy === "react")\n    root.ri = true;\n',
        "  root.ri = true; // goatly: React's ids, for every root\n",
      ],
    ],
  },
]
