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
 *
 * The server's and the browser's halves only work together (the browser hydrates what the server
 * put into <head>), so all of these patches are one group: applied all or none.
 */

/** React's rule (react-dom-bindings pushLink / isHostHoistableType), as a JS source expression */
const hoistable = (type: string, props: string) =>
  `(${type} === "title" || ${type} === "meta" || ${type} === "link" && typeof ${props}.rel === "string" && typeof ${props}.href === "string" && ${props}.href !== "" && ${props}.rel !== "stylesheet" && !${props}.onLoad && !${props}.onError)`

const group = "document-metadata"

export const patches: RedactPatch[] = [
  {
    name: "<title>, <meta> and <link> of components go into <head> (server)",
    file: "dist/server/walk.js",
    group,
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
      // there either, it writes an empty title; hydration splits the text again, see the
      // hydration patch)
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
      // React leaves out the metadata of a Suspense fallback, also of the boundaries in it that
      // suspend (marked: streamed later without their metadata, see the stream.js patch)
      [
        `    walkNode(props.fallback, {
      ...opts,
      emit: (s) => fallbackParts.push(s),
      onSuspend: opts.onSuspend ? (boundary) => nested.push(boundary) : void 0,
`,
        `    walkNode(props.fallback, {
      ...opts,
      lgMetadata: opts.lgMetadata && null,
      emit: (s) => fallbackParts.push(s),
      onSuspend: opts.onSuspend ? (boundary) => nested.push(Object.assign(boundary, { lgFallback: true })) : void 0,
`,
      ],
    ],
  },
  {
    // written before the boundary's content (where its resource hints are), so it is not moved
    // into the page with the content; little-gatsby puts what comes between boundaries into <head>
    name: "<title>, <meta> and <link> of components go into <head> (streamed Suspense boundaries)",
    file: "dist/server/stream.js",
    group,
    edits: [
      [
        "    const resourceScope = {};\n    let styles;\n",
        '    const resourceScope = {};\n    let styles;\n    let lgMetadata = "";\n',
      ],
      // a boundary inside a fallback (and the ones inside it): its metadata is left out
      [
        "      walk(b[1], {\n        emit: (s) => parts.push(s),\n",
        "      walk(b[1], {\n        emit: (s) => parts.push(s),\n        ...b.lgFallback ? { lgMetadata: null } : { lgOnMetadata: (s) => void (lgMetadata += s) },\n",
      ],
      [
        "        onSuspend: (n) => sub.push(n),\n",
        "        onSuspend: (n) => sub.push(b.lgFallback ? Object.assign(n, { lgFallback: true }) : n),\n",
      ],
      [
        '    emit(`<div hidden id="S:${b[0]}">',
        '    emit(`${lgMetadata}<div hidden id="S:${b[0]}">',
      ],
    ],
  },
  {
    name: "<title>, <meta> and <link> of components go into <head> (browser)",
    file: "dist/dom/document-metadata.js",
    group,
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
    // Like React (hydrateHoistable), for a root that is not the document: a component's metadata
    // adopts the element the server wrote for it into <head> – a <meta> with the same content,
    // name, property, http-equiv and charset, a <link> with the same href, rel, title and
    // crossorigin, a <title> with the same text, else the first <title> – not html.js's or a
    // plugin's with only the same name, nor one another component owns. Never one of little-gatsby's
    // Head export (synced into <head> separately), e.g. when only the browser renders the
    // component's <title>. Document roots keep Redact's matching otherwise.
    name: "<title>, <meta> and <link> of components go into <head> (hydration)",
    file: "dist/dom/features/hydration/full.js",
    group,
    edits: [
      [
        "function findMetadata(parent, tag, props, fallback) {\n",
        `const LG_HOISTED_MATCH = { meta: ["content", "name", "property", "httpEquiv", "charSet"], link: ["href", "rel", "title", "crossOrigin"] };
function lgTitleText(children) {
  if (children == null || typeof children === "boolean")
    return "";
  if (/^(string|number|bigint)$/.test(typeof children))
    return "" + children;
  if (!Array.isArray(children))
    return null;
  let text = "";
  for (const child of children) {
    const part = lgTitleText(child);
    if (part === null)
      return null;
    text += part;
  }
  return text;
}
function lgHoistedMatch(el, tag, props) {
  return !el.__lgHoisted && !el.hasAttribute("itemprop") && (LG_HOISTED_MATCH[tag] ?? []).every((key) => hydrationAttribute(el, attributeName(key)) === (props[key] == null ? null : String(props[key])));
}
function findMetadata(parent, tag, props, fallback, lgHoisted) {
  const lgText = lgHoisted && tag === "title" ? lgTitleText(props.children) : null;
  for (const el of lgText === null ? [] : parent.children) {
    if (el.localName === tag && !CLAIMED.has(el) && !el.hasAttribute("data-gatsby-head") && lgHoistedMatch(el, tag, props) && el.textContent === lgText) {
      claimHydrationNode(el);
      return el;
    }
  }
`,
      ],
      [
        "      if (el.localName !== tag || CLAIMED.has(el))\n",
        '      if (el.localName !== tag || CLAIMED.has(el) || el.hasAttribute("data-gatsby-head") || lgHoisted && location === parent && !lgHoistedMatch(el, tag, props))\n',
      ],
      [
        "  const candidate = metadataParent ? findMetadata(metadataParent, tag, props, documentHeadParent ? cursor.p : void 0) : cursor.take();\n",
        "  const candidate = metadataParent ? findMetadata(metadataParent, tag, props, documentHeadParent ? cursor.p : void 0, fiber.r.c.nodeType !== 9 && !!documentHeadParent) : cursor.take();\n",
      ],
      // A hydration attempt that suspends at the root is retried (so is one that root.render()
      // replaces before it commits): the claims on the page are released, and for a root that is
      // not the document those on <head> too (only hoisted metadata claims elements there), so the
      // retry adopts the server's elements again instead of adding copies next to them that stay
      // after the component unmounts. An element a component already owns is never adopted
      // (__lgHoisted, see lgHoistedMatch).
      [
        "function releaseClaims(container) {\n",
        `function releaseClaims(container) {
  if (container.nodeType !== 9)
    for (const node of container.ownerDocument?.head?.children ?? [])
      CLAIMED.delete(node);
`,
      ],
      // The server writes the text of a hoisted <title> as one text node (see the walk.js patch),
      // the browser has one per child: it is split again. A text the server did not write is
      // added, one it wrote that the browser does not render is removed (fixed in place and
      // reported, like other differences in <head>, unless the <title> has
      // suppressHydrationWarning) instead of re-creating the page.
      [
        "  const candidate = cursor.take();\n",
        `  const candidate = cursor.take();
  const lgTitle = findHostParent(parent);
  if (lgTitle.type === "title" && documentMetadataParent(lgTitle)) {
    if (candidate?.nodeType === 3 && candidate.data.length > text.length && candidate.data.startsWith(text)) {
      candidate.splitText(text.length);
      cursor.n = candidate.nextSibling;
    } else if (!candidate) {
      if ((lgTitle.v ?? lgTitle.m)?.suppressHydrationWarning !== true)
        failHydration(fiber, process.env.NODE_ENV !== "production" ? new Error(\`Hydration text mismatch: expected "\${text}" but found nothing.\`) : void 0, true);
      return false;
    }
  }
`,
      ],
      [
        "  if (!DOCUMENT_SHELL_TAGS.test(tag) && fiber.hc?.has()) {\n",
        `  if (tag === "title" && fiber.hc?.has() && documentMetadataParent(fiber)) {
    if ((fiber.v ?? fiber.m)?.suppressHydrationWarning !== true)
      failHydration(fiber, process.env.NODE_ENV !== "production" ? new Error("Hydration mismatch: server rendered extra text inside <title>.") : void 0, true);
    const lgExtra = [];
    for (let node; node = fiber.hc.take(); )
      lgExtra.push(node);
    queueMutation(() => lgExtra.forEach((node) => node.remove()));
  }
  if (!DOCUMENT_SHELL_TAGS.test(tag) && fiber.hc?.has()) {
`,
      ],
      // the page is re-created after a hydration mismatch: in the commit that does it, its new
      // metadata takes the place of the server's (see the reconcile.js patch, which resets this)
      [
        "  resetAfterHydrationFailure(root, container, recoveryContainer);\n",
        "  root.lgRecovering = true;\n  resetAfterHydrationFailure(root, container, recoveryContainer);\n",
      ],
    ],
  },
  {
    // Like React (mountHoistable): a component's new <title>, <meta> or <link> is added to <head>
    // – a <title> before the other titles, so document.title is the latest – and the elements it
    // did not create stay (html.js's, a plugin's, little-gatsby's Head export, one document.title
    // made). Only in the commit that re-creates a page after a hydration mismatch (the root's
    // lgRecovering, set by the hydration patch; the recovery render can join a running commit, so
    // it is reset here) does a new element take the place of an equal one in <head> that no
    // component owns (the server's): a <meta> or <link> with the same key attributes, a <title>
    // with the same text.
    name: "<title>, <meta> and <link> of components go into <head> (browser: no duplicates)",
    file: "dist/dom/reconcile.js",
    group,
    edits: [
      [
        "function commitPlacements(parents) {\n",
        `const LG_HOISTED_KEYS = { meta: ["content", "name", "property", "http-equiv", "charset"], link: ["href", "rel", "title", "crossorigin"] };
function lgPlaceHoisted(head, node, takeOver) {
  const keys = LG_HOISTED_KEYS[node.localName];
  node.__lgHoisted = true;
  for (const el of takeOver ? head.children : []) {
    if (el.localName === node.localName && !el.__lgHoisted && !el.hasAttribute("data-gatsby-head") && !el.hasAttribute("itemprop") && (keys ? keys.every((name) => el.getAttribute(name) === node.getAttribute(name)) : el.textContent === node.textContent)) {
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
    if (metadata && parent.r.c.nodeType !== 9) {
      if (parent.n.parentNode === metadata)
        parent.n.__lgHoisted = true;
      else
        lgHoisted.push([metadata, parent.n, !!parent.r.lgRecovering]);
    } else if (metadata && parent.n.parentNode !== metadata)
      metadata.appendChild(parent.n);
  }
  for (const [head, node, takeOver] of lgHoisted)
    lgPlaceHoisted(head, node, takeOver);
  for (const parent of parents) {
    if (parent.r?.lgRecovering)
      parent.r.lgRecovering = false;
  }
}`,
      ],
    ],
  },
]
