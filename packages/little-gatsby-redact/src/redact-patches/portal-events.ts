import type { RedactPatch } from "../redact-patches"

/**
 * Events inside createPortal content propagate through the React tree, like React's synthetic
 * events: to the portal's React ancestors (bubbling and capture, stopPropagation, onFocus/onBlur),
 * not to DOM ancestors of the portal's container that are not React ancestors, and onMouseEnter/
 * onMouseLeave (and the pointer ones) follow the React tree too.
 *
 * Redact attaches a native listener to each element with a handler, so its events follow the DOM.
 * The patch of the portal renderer keeps a registry of the mounted portals on their containers
 * (`container.__lgP`) and listens on each container, like React does: when an event from portal
 * content reaches the container, the handlers of the portal's React ancestors that are not DOM
 * ancestors of the target are called (innermost first when bubbling, outermost first in the
 * capture phase, so they run in React's order between the native ones). Enter/leave events are
 * computed from mouseover/mouseout like React's EnterLeave plugin, for the elements the browser
 * does not send them to. The patch of dom.js asks the portal renderer (through
 * `document.__lgPortalSkip`, set when the first portal mounts) whether a native listener must be
 * skipped: for an element that is a DOM ancestor of the target but not a React ancestor, or an
 * enter/leave that React would not dispatch. Each file works without the other: without the
 * renderer's patch nothing is skipped, without dom.js's patch only the skipping is missing.
 *
 * For the patch of controlled fields (controlled-inputs.ts), the renderer also gives the React path
 * of an event's target (`document.__lgPortalPath(e, target)`, null when the event crosses no
 * portal), and when a portal ancestor's handler stops the propagation it restores the target like
 * dom.js does (`target.__lgr`; the document's listener does not see the event then), except after
 * a capture handler other than onChangeCapture: React runs those before its change plugin, and a
 * stop there means React neither calls onChange nor restores. The patches only share these
 * properties, so each works without the other.
 */

/** the patch of dist/dom/features/portal/full.js (plain JS, self-contained) */
const PORTAL_EVENTS = `
const LG_EVENTS = "abort animationend animationiteration animationstart auxclick beforeinput beforetoggle cancel canplay canplaythrough change click close compositionend compositionstart compositionupdate contextmenu copy cut dblclick drag dragend dragenter dragexit dragleave dragover dragstart drop durationchange emptied encrypted ended error focusin focusout gotpointercapture input invalid keydown keypress keyup load loadeddata loadedmetadata loadstart lostpointercapture mousedown mousemove mouseout mouseover mouseup paste pause play playing pointercancel pointerdown pointermove pointerout pointerover pointerup progress ratechange reset resize scroll scrollend seeked seeking select stalled submit suspend timeupdate toggle touchcancel touchend touchmove touchstart transitioncancel transitionend transitionrun transitionstart volumechange waiting wheel".split(" ");
const LG_PASSIVE = /^(touchstart|touchmove|wheel)$/;
const lgRefs = new WeakMap();
const lgCache = new WeakMap();
const lgTops = new WeakMap();
const lgLast = { mouseover: null, mouseout: null, pointerover: null, pointerout: null };
const lgPending = { mouse: null, pointer: null };
function lgRegisterPortal(fiber) {
  const container = fiber.v && fiber.v.container;
  if (!container || typeof container.addEventListener !== "function")
    return;
  let ref = lgRefs.get(fiber);
  if (!ref)
    lgRefs.set(fiber, ref = typeof WeakRef === "function" ? new WeakRef(fiber) : { deref: () => fiber });
  const previous = fiber.m && fiber.m.container;
  if (previous && previous !== container && previous.__lgP)
    previous.__lgP.delete(ref);
  if (!container.__lgP) {
    container.__lgP = new Set();
    for (const type of LG_EVENTS) {
      const passive = LG_PASSIVE.test(type);
      container.addEventListener(type, lgContainerListener, passive ? { capture: true, passive } : true);
      container.addEventListener(type, lgContainerListener, passive ? { passive } : false);
    }
    const doc = container.ownerDocument || container;
    if (!doc.__lgPortalSkip) {
      doc.__lgPortalSkip = lgSkip;
      doc.__lgPortalPath = lgReactPath;
      doc.addEventListener("mouseout", lgOnOut, true);
      doc.addEventListener("pointerout", lgOnOut, true);
      doc.addEventListener("mouseover", lgOnOver, true);
      doc.addEventListener("pointerover", lgOnOver, true);
    }
  }
  container.__lgP.add(ref);
}
function lgHasTop(fiber, node) {
  if (fiber.t <= 1)
    return fiber.n === node;
  if (fiber.t === 5 || fiber.t === 14)
    return false;
  for (let c = fiber.c; c; c = c.s)
    if (lgHasTop(c, node))
      return true;
  return fiber.t === 11 && !!(fiber.b && fiber.b.f) && lgHasTop(fiber.b.f, node);
}
function lgPortalOf(container, child) {
  const refs = container.__lgP;
  if (!refs || !refs.size)
    return null;
  const known = lgTops.get(child);
  if (known && !known.u && (known.m || known.v).container === container)
    return known;
  for (const ref of refs) {
    const fiber = ref.deref();
    if (!fiber || fiber.u) {
      refs.delete(ref);
      continue;
    }
    if ((fiber.m || fiber.v).container !== container)
      continue;
    for (let c = fiber.c; c; c = c.s)
      if (lgHasTop(c, child)) {
        lgTops.set(child, fiber);
        return fiber;
      }
  }
  return null;
}
function lgHostAbove(fiber) {
  for (let p = fiber.p; p; p = p.p) {
    if (p.t === 0)
      return p.n;
    if (p.t === 12)
      return p.i || p.n || p.r && p.r.c || null;
  }
  return null;
}
function lgPath(target) {
  let crossed = false;
  for (let node = target, prev = null; node && !crossed; prev = node, node = node.parentNode)
    crossed = !!prev && !!node.__lgP && !!lgPortalOf(node, prev);
  if (!crossed)
    return null;
  const dom = new Set(lgDomList(target)), list = [], runs = new Map();
  let node = target, prev = null, run = null, guard = 0;
  while (node && guard++ < 1e4) {
    const portal = prev && node.__lgP ? lgPortalOf(node, prev) : null;
    if (portal) {
      if (dom.has(prev))
        runs.set(node, run = []);
      node = lgHostAbove(portal);
      prev = null;
      continue;
    }
    if (run && dom.has(node))
      run = null;
    if (run)
      run.push(node);
    list.push(node);
    prev = node;
    node = node.parentNode;
  }
  return { list, path: new Set(list), runs };
}
function lgInfo(e, node) {
  let cache = lgCache.get(e);
  if (!cache)
    lgCache.set(e, cache = new Map());
  let info = cache.get(node);
  if (info === void 0)
    cache.set(node, info = lgPath(node));
  return info;
}
function lgReactPath(e, node) {
  try {
    const info = lgInfo(e, node);
    return info ? info.list : null;
  } catch {
    return null;
  }
}
function lgInside(e, node, el) {
  if (!node || typeof node.nodeType !== "number")
    return false;
  const info = lgInfo(e, node);
  return info ? info.path.has(el) : el.contains(node);
}
function lgDomList(node) {
  const list = [];
  for (; node; node = node.parentNode)
    list.push(node);
  return list;
}
function lgReport(error) {
  if (typeof reportError === "function")
    reportError(error);
  else
    setTimeout(() => {
      throw error;
    });
}
function lgCall(nodes, e, type, capture, outermostFirst, overrides) {
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[outermostFirst ? nodes.length - 1 - i : i];
    const handlers = node.__h;
    if (!handlers)
      continue;
    for (const name in handlers) {
      const entry = handlers[name];
      if (!entry || !entry.c || entry.e.indexOf(type) < 0 || (name.endsWith("Capture") && !name.endsWith("PointerCapture")) !== capture)
        continue;
      const event = lgSyntheticEvent(e);
      if (overrides)
        Object.assign(event, overrides);
      event.currentTarget = node;
      try {
        entry.c(event);
      } catch (error) {
        lgReport(error);
      } finally {
        event.currentTarget = null;
      }
      if (!overrides && event.isPropagationStopped()) {
        if ((!capture || name === "onChangeCapture") && e.target && e.target.__lgr)
          e.target.__lgr(e);
        return;
      }
    }
  }
}
function lgContainerListener(e) {
  const container = e.currentTarget, target = e.target;
  if (!container.__lgP || !container.__lgP.size || !target || target === container || typeof target.nodeType !== "number")
    return;
  const info = lgInfo(e, target);
  const run = info && info.runs.get(container);
  if (!run || !run.length)
    return;
  const capture = e.eventPhase === 1;
  lgCall(run, e, e.type, capture, capture, null);
}
function lgSkip(el, e) {
  try {
    const type = e.type;
    const enter = type === "mouseenter" || type === "pointerenter";
    if (enter || type === "mouseleave" || type === "pointerleave") {
      const inner = lgLast[(type[0] === "m" ? "mouse" : "pointer") + (enter ? "over" : "out")];
      return lgInside(e, e.relatedTarget, el) || !!inner && inner.isConnected && el.contains(inner) && !lgInside(e, inner, el);
    }
    const target = e.target;
    if (!target || target === el || typeof target.nodeType !== "number")
      return false;
    const info = lgInfo(e, target);
    return !!info && !info.path.has(el);
  } catch {
    return false;
  }
}
function lgFlush(kind) {
  const pending = lgPending[kind];
  if (!pending)
    return;
  lgPending[kind] = null;
  lgCall(pending.nodes, pending.e, kind + "leave", false, false, { type: kind + "leave", target: pending.from, relatedTarget: pending.to });
}
function lgEnterLeave(e, leave) {
  const kind = e.type[0] === "m" ? "mouse" : "pointer";
  lgFlush(kind);
  const inner = e.target, other = e.relatedTarget && typeof e.relatedTarget.nodeType === "number" ? e.relatedTarget : null;
  lgLast[e.type] = inner;
  if (!inner || typeof inner.nodeType !== "number")
    return;
  const innerInfo = lgInfo(e, inner), otherInfo = other && lgInfo(e, other);
  if (!innerInfo && !otherInfo)
    return;
  const nodes = [];
  for (const node of innerInfo ? innerInfo.list : lgDomList(inner)) {
    if (lgInside(e, other, node) || node.contains(inner) && !(other && node.contains(other)))
      continue;
    nodes.push(node);
  }
  if (!nodes.length)
    return;
  if (leave) {
    lgPending[kind] = { nodes, e, from: inner, to: other };
    setTimeout(() => lgFlush(kind));
  } else
    lgCall(nodes, e, kind + "enter", false, true, { type: kind + "enter", target: inner, relatedTarget: other });
}
function lgOnOut(e) {
  lgEnterLeave(e, true);
}
function lgOnOver(e) {
  lgEnterLeave(e, false);
}
`

export const patches: RedactPatch[] = [
  {
    name: "events in portals reach the portal's React ancestors (bubbling, capture, enter/leave)",
    file: "dist/dom/features/portal/full.js",
    edits: [
      [
        "function renderPortal(fiber) {\n  const { children } = fiber.v;\n",
        `import { createSyntheticEvent as lgSyntheticEvent } from "../../synthetic-event.js";${PORTAL_EVENTS}function renderPortal(fiber) {\n  const { children } = fiber.v;\n  lgRegisterPortal(fiber);\n`,
      ],
    ],
  },
  {
    name: "events in portals skip DOM ancestors that are not React ancestors",
    file: "dist/dom/dom.js",
    edits: [
      [
        "    const entry = ((e) => {\n",
        "    const entry = ((e) => {\n      if (el.ownerDocument.__lgPortalSkip?.(el, e))\n        return;\n",
      ],
    ],
  },
]
