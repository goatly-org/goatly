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
 * integration and its Vite plugin): a component's tree id is forked for each child of an array, and once more below a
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
        `function walkIterable(children, opts) {
  for (const child of children) {
    if (child == null || typeof child === "boolean")
      continue;
    if (Array.isArray(child) || !isTextContent(child) && isIterable(child)) {
      walkIterable(child, opts);
    } else {
      walkNode(child, opts, true);
    }
  }
}
`,
        `${FORK_ID}const GOATLY_TREE_ROOT = Symbol.for("goatly.redact.treeRoot");
function walkIterable(children, opts) {
  const nodes = Array.isArray(children) ? children : Array.from(children);
  const frame = currentSSRFrame();
  const base = frame?.goatlyTree ?? 1n;
  try {
    for (let i = 0; i < nodes.length; i++) {
      const child = nodes[i];
      if (child == null || typeof child === "boolean")
        continue;
      if (frame)
        frame.goatlyTree = goatlyForkId(base, nodes.length, i);
      if (Array.isArray(child) || !isTextContent(child) && isIterable(child)) {
        walkIterable(child, opts);
      } else {
        walkNode(child, opts, true);
      }
    }
  } finally {
    if (frame)
      frame.goatlyTree = base;
  }
}
`,
      ],
      // an unnamed <ViewTransition> takes an id for its name, so the tree id is forked once more
      // below it (as in React; the browser's half is Redact's own, dist/dom/react-ids.js)
      [
        `  if (type === REACT_VIEW_TRANSITION_TYPE) {
    walkNode(props.children, opts);
    return;
  }
`,
        `  if (type === REACT_VIEW_TRANSITION_TYPE) {
    const frame = (props.name ?? "auto") === "auto" ? currentSSRFrame() : null;
    const base = frame?.goatlyTree ?? 1n;
    if (frame)
      frame.goatlyTree = goatlyForkId(base, 1, 0);
    try {
      walkNode(props.children, opts);
    } finally {
      if (frame)
        frame.goatlyTree = base;
    }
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
    // Redact's Vite plugin replaces only the browser's React here (vite.ts), so it takes the server
    // for React's and turns React's ids on in the browser. Whether they are on is up to the group:
    // with the server's half turned off, the browser has to count like the server.
    name: "useId is the same in the browser as on the server (client entry of Redact's Vite plugin)",
    file: "dist/dom/react-compatible-client.js",
    edits: [
      [
        '  return create(container, { ...options, identifierStrategy: "react" });\n',
        "  return create(container, options);\n",
      ],
      [
        '  return hydrate(container, children, { ...options, identifierStrategy: "react" });\n',
        "  return hydrate(container, children, options);\n",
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
