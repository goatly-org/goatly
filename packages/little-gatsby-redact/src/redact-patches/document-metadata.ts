import type { RedactPatch } from "../redact-patches"

/**
 * React 19 document metadata: <title>, <meta> and <link> rendered by components go into <head> on
 * the server and in the browser (react-helmet-async 3).
 *
 * Redact hoists them only when the root container is the document. With a root inside the page
 * (little-gatsby's `<div id="___gatsby">`) they stay where they are rendered, in `<body>`. These
 * patches hoist them like React 19 does for any root – what React hoists: every `<title>` and
 * `<meta>`, and `<link>` with a `rel` and an `href` that is not a stylesheet (stylesheets with a
 * `precedence` are resources, which Redact handles already) and has no `onLoad`/`onError`; never
 * with `itemProp`, inside `<svg>` (except in `<foreignObject>`), `<noscript>` or `<head>`.
 * Different from React: elements inside a portal stay in the portal (little-gatsby renders the
 * `Head` export through one and syncs it into `<head>` itself).
 */

/** React's rule (react-dom-bindings pushLink / isHostHoistableType), as a JS source expression */
const hoistable = (type: string, props: string) =>
  `(${type} === "title" || ${type} === "meta" || ${type} === "link" && typeof ${props}.rel === "string" && typeof ${props}.href === "string" && ${props}.href !== "" && ${props}.rel !== "stylesheet" && !${props}.onLoad && !${props}.onError)`

export const patches: RedactPatch[] = [
  {
    name: "<title>, <meta> and <link> of components go into <head> (server)",
    // the server and browser halves only work together
    group: "document-metadata",
    file: "dist/server/walk.js",
    edits: [
      // A top-level render (renderToString, the shell of a stream – both report the head position –
      // or a streamed boundary that takes the metadata, see the stream.js patch) collects the
      // metadata and writes it at the end of the document's <head> when the tree has one (after
      // its own elements, so `<meta charset>` stays first), else at the very start of the output,
      // with the resource hints (React: the preamble).
      [
        `function walk(node, opts) {
  if (!opts.textState)
    opts = { ...opts, textState: { bits: 0 } };
  walkNode(node, opts);
}`,
        `function walk(node, opts) {
  if (!opts.textState)
    opts = { ...opts, textState: { bits: 0 } };
  if (!opts.onHead && !opts.lgOnMetadata) {
    walkNode(node, opts);
    return;
  }
  const lgMetadata = [];
  const lgChunks = [];
  let lgHead = -1;
  walkNode(node, { ...opts, lgMetadata, emit: (s) => void lgChunks.push(s), onHead: () => void (lgHead = lgChunks.length) });
  const lgClose = lgHead === -1 ? -1 : lgChunks.indexOf("</head>", lgHead);
  const lgAt = lgClose !== -1 ? lgClose : Math.max(lgHead, 0);
  for (let i = 0; i <= lgChunks.length; i++) {
    if (i === lgHead)
      opts.onHead?.();
    if (i === lgAt && lgMetadata.length)
      (opts.lgOnMetadata ?? opts.emit)(lgMetadata.join(""));
    if (i < lgChunks.length)
      opts.emit(lgChunks[i]);
  }
}`,
      ],
      // (the element is rendered on its own; text around it stays separated with `<!-- -->`. In a
      // <title>, whose text is never parsed as markup, the separators of several text children
      // would be part of the title: they are left out – React 19 does not support several children
      // there either, it writes an empty title)
      [
        `  if (!isSvg && resourceKind(tag, props) && recordHostResource(tag, props, opts.resourceScope))
    return;
`,
        `  if (!isSvg && resourceKind(tag, props) && recordHostResource(tag, props, opts.resourceScope))
    return;
  if (!isSvg && opts.lgMetadata !== void 0 && props.itemProp == null && ${hoistable("tag", "props")}) {
    if (opts.lgMetadata === null)
      return;
    const lgParts = [];
    walkHost(tag, props, { ...opts, lgMetadata: void 0, textState: { bits: 0 }, emit: (s) => void lgParts.push(s) });
    opts.lgMetadata.push(tag === "title" ? lgParts.join("").replace(/<!-- -->/g, "") : lgParts.join(""));
    return;
  }
`,
      ],
      // not out of <head> (html.js) and <noscript>
      [
        `      parentTextState.bits = +(isSvg && tag !== "foreignObject");
      try {
        walkNode(props.children, opts);
`,
        `      parentTextState.bits = +(isSvg && tag !== "foreignObject");
      try {
        walkNode(props.children, opts.lgMetadata !== void 0 && (tag === "head" || tag === "noscript") ? { ...opts, lgMetadata: void 0 } : opts);
`,
      ],
      // the metadata of a boundary that suspends comes with its content, later
      [
        `  const resourceScope = currentSSRFrame().shellFlushed ? {} : void 0;
  try {
`,
        `  const resourceScope = currentSSRFrame().shellFlushed ? {} : void 0;
  const lgCount = opts.lgMetadata?.length;
  try {
`,
      ],
      [
        `  } catch (thenable) {
    nested.length = 0;
`,
        `  } catch (thenable) {
    nested.length = 0;
    if (opts.lgMetadata)
      opts.lgMetadata.length = lgCount;
`,
      ],
      // React leaves out the metadata of a Suspense fallback
      [
        `    walkNode(props.fallback, {
      ...opts,
`,
        `    walkNode(props.fallback, {
      ...opts,
      lgMetadata: opts.lgMetadata && null,
`,
      ],
    ],
  },
  {
    // written before the boundary's content (where its resource hints are), so it is not moved
    // into the page with the content; little-gatsby puts what comes between boundaries into <head>
    name: "<title>, <meta> and <link> of components go into <head> (streamed Suspense boundaries)",
    // the server and browser halves only work together
    group: "document-metadata",
    file: "dist/server/stream.js",
    edits: [
      [
        "    const resourceScope = {};\n    let styles;\n",
        '    const resourceScope = {};\n    let styles;\n    let lgMetadata = "";\n',
      ],
      [
        "      walk(b[1], {\n        emit: (s) => parts.push(s),\n",
        "      walk(b[1], {\n        emit: (s) => parts.push(s),\n        lgOnMetadata: (s) => void (lgMetadata += s),\n",
      ],
      [
        '    emit(`<div hidden id="S:${b[0]}">',
        '    emit(`${lgMetadata}<div hidden id="S:${b[0]}">',
      ],
    ],
  },
  {
    name: "<title>, <meta> and <link> of components go into <head> (browser)",
    // the server and browser halves only work together
    group: "document-metadata",
    file: "dist/dom/document-metadata.js",
    edits: [
      [
        `function documentMetadataParent(fiber) {
  if (fiber.r?.c.nodeType !== 9 || fiber.v?.itemProp != null || !["title", "meta", "base", "link"].includes(fiber.type))
    return null;
  for (let parent = fiber.p; parent; parent = parent.p) {
    if (parent.t === 5 || parent.type === "svg")
      return null;
    if (parent.type === "foreignObject")
      break;
  }
  return fiber.r.c.head;
}`,
        `function lgHoistable(fiber) {
  const props = fiber.v ?? {};
  return ${hoistable("fiber.type", "props")};
}
function documentMetadataParent(fiber) {
  const lgContainer = fiber.r?.c;
  const lgDocument = lgContainer?.nodeType === 9;
  if (!lgDocument && !(lgContainer?.ownerDocument?.head && lgHoistable(fiber)))
    return null;
  if (fiber.v?.itemProp != null || !["title", "meta", "base", "link"].includes(fiber.type))
    return null;
  for (let parent = fiber.p; parent; parent = parent.p) {
    if (parent.t === 5 || parent.type === "svg" || !lgDocument && parent.type === "noscript")
      return null;
    if (parent.type === "foreignObject")
      break;
  }
  return lgDocument ? lgContainer.head : lgContainer.ownerDocument.head;
}`,
      ],
    ],
  },
  {
    // a component's metadata never adopts an element of little-gatsby's Head export (synced into
    // <head> separately), e.g. when only the browser renders the component's <title>
    name: "<title>, <meta> and <link> of components go into <head> (hydration)",
    // the server and browser halves only work together
    group: "document-metadata",
    file: "dist/dom/features/hydration/full.js",
    edits: [
      [
        "      if (el.localName !== tag || CLAIMED.has(el))\n",
        '      if (el.localName !== tag || CLAIMED.has(el) || el.hasAttribute("data-gatsby-head"))\n',
      ],
    ],
  },
  {
    // Like React (mountHoistable / hydrateHoistable): a new element takes the place of an equal
    // element in <head> that no component owns – the server's, when the page was re-created after
    // a hydration mismatch – and a new <title> goes before the other titles, so document.title is
    // the latest. Elements of little-gatsby's Head export (data-gatsby-head) are left alone.
    name: "<title>, <meta> and <link> of components go into <head> (browser: no duplicates)",
    // the server and browser halves only work together
    group: "document-metadata",
    file: "dist/dom/reconcile.js",
    edits: [
      [
        "function commitPlacements(parents) {\n",
        `const LG_HOISTED = new WeakSet();
const LG_HOISTED_KEYS = { meta: ["content", "name", "property", "http-equiv", "charset"], link: ["href", "rel", "title", "crossorigin"] };
function lgPlaceHoisted(head, node) {
  const keys = LG_HOISTED_KEYS[node.localName];
  LG_HOISTED.add(node);
  for (const el of head.children) {
    if (el.localName === node.localName && !LG_HOISTED.has(el) && !el.hasAttribute("data-gatsby-head") && !el.hasAttribute("itemprop") && (!keys || keys.every((name) => el.getAttribute(name) === node.getAttribute(name)))) {
      el.replaceWith(node);
      return;
    }
  }
  head.insertBefore(node, node.localName === "title" ? head.querySelector(":scope > title") : null);
}
function commitPlacements(parents) {
  const lgHoisted = [];
`,
      ],
      [
        `    const metadata = documentMetadataParent(parent);
    if (metadata && parent.n.parentNode !== metadata)
      metadata.appendChild(parent.n);
  }
}`,
        `    const metadata = documentMetadataParent(parent);
    if (metadata && parent.r.c.nodeType !== 9)
      parent.n.parentNode === metadata ? LG_HOISTED.add(parent.n) : lgHoisted.push([metadata, parent.n]);
    else if (metadata && parent.n.parentNode !== metadata)
      metadata.appendChild(parent.n);
  }
  for (const [head, node] of lgHoisted)
    lgPlaceHoisted(head, node);
}`,
      ],
    ],
  },
]
