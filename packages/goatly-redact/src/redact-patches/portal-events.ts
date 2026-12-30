import type { RedactPatch } from "../redact-patches"

/**
 * Events inside createPortal content propagate through the React tree, like React's synthetic
 * events: to the portal's React ancestors (bubbling and capture, stopPropagation, onFocus/onBlur),
 * not to DOM ancestors of the portal's container that are not React ancestors, and onMouseEnter/
 * onMouseLeave (and the pointer ones) follow the React tree too.
 *
 * Redact attaches a native listener to each element with a handler, so its events follow the DOM.
 * The patch of the portal renderer keeps a registry of the mounted portals on their containers
 * (`container.__goatlyP`) and listens on each container, like React does: when an event from portal
 * content reaches the container, the handlers of the portal's React ancestors that are not DOM
 * ancestors of the target are called (innermost first when bubbling, outermost first in the
 * capture phase, so they run in React's order between the native ones). Enter/leave events are
 * computed from mouseover/mouseout like React's EnterLeave plugin, for the elements the browser
 * does not send them to. The patch of dom.js asks the portal renderer (through
 * `document.__goatlyPortalSkip`, set when the first portal mounts) whether a native listener must be
 * skipped: for an element that is a DOM ancestor of the target but not a React ancestor, or an
 * enter/leave that React would not dispatch. The blur of a focused element that a commit removes is
 * not dispatched, like Redact's own listeners do it (`mutating` of dom.js). Each file works without the other: without the
 * renderer's patch nothing is skipped, without dom.js's patch only the skipping is missing.
 *
 * For the patch of controlled fields (controlled-inputs.ts), the renderer also gives the React path
 * of an event's target (`document.__goatlyPortalPath(e, target)`, null when the event crosses no
 * portal), and when a portal ancestor's handler stops the propagation it restores the target like
 * dom.js does (`target.__goatlyRestore`; the document's listener does not see the event then), except after
 * a capture handler other than onChangeCapture: React runs those before its change plugin, and a
 * stop there means React neither calls onChange nor restores. The patches only share these
 * properties, so each works without the other.
 */

/** the patch of dist/dom/features/portal/full.js (plain JS, self-contained) */
const PORTAL_EVENTS = `
const GOATLY_EVENTS = "abort animationend animationiteration animationstart auxclick beforeinput beforetoggle cancel canplay canplaythrough change click close compositionend compositionstart compositionupdate contextmenu copy cut dblclick drag dragend dragenter dragexit dragleave dragover dragstart drop durationchange emptied encrypted ended error focusin focusout gotpointercapture input invalid keydown keypress keyup load loadeddata loadedmetadata loadstart lostpointercapture mousedown mousemove mouseout mouseover mouseup paste pause play playing pointercancel pointerdown pointermove pointerout pointerover pointerup progress ratechange reset resize scroll scrollend seeked seeking select stalled submit suspend timeupdate toggle touchcancel touchend touchmove touchstart transitioncancel transitionend transitionrun transitionstart volumechange waiting wheel".split(" ");
const GOATLY_PASSIVE = /^(touchstart|touchmove|wheel)$/;
const goatlyRefs = new WeakMap();
const goatlyCache = new WeakMap();
const goatlyTops = new WeakMap();
const goatlyLast = { mouseover: null, mouseout: null, pointerover: null, pointerout: null };
const goatlyPending = { mouse: null, pointer: null };
function goatlyRegisterPortal(fiber) {
  const container = fiber.v && fiber.v.container;
  if (!container || typeof container.addEventListener !== "function")
    return;
  let ref = goatlyRefs.get(fiber);
  if (!ref)
    goatlyRefs.set(fiber, ref = typeof WeakRef === "function" ? new WeakRef(fiber) : { deref: () => fiber });
  const previous = fiber.m && fiber.m.container;
  if (previous && previous !== container && previous.__goatlyP)
    previous.__goatlyP.delete(ref);
  if (!container.__goatlyP) {
    container.__goatlyP = new Set();
    for (const type of GOATLY_EVENTS) {
      const passive = GOATLY_PASSIVE.test(type);
      container.addEventListener(type, goatlyContainerListener, passive ? { capture: true, passive } : true);
      container.addEventListener(type, goatlyContainerListener, passive ? { passive } : false);
    }
    const doc = container.ownerDocument || container;
    if (!doc.__goatlyPortalSkip) {
      doc.__goatlyPortalSkip = goatlySkip;
      doc.__goatlyPortalPath = goatlyReactPath;
      doc.addEventListener("mouseout", goatlyOnOut, true);
      doc.addEventListener("pointerout", goatlyOnOut, true);
      doc.addEventListener("mouseover", goatlyOnOver, true);
      doc.addEventListener("pointerover", goatlyOnOver, true);
    }
  }
  container.__goatlyP.add(ref);
}
function goatlyHasTop(fiber, node) {
  if (fiber.t <= 1)
    return fiber.n === node;
  if (fiber.t === 5 || fiber.t === 14)
    return false;
  for (let c = fiber.c; c; c = c.s)
    if (goatlyHasTop(c, node))
      return true;
  return fiber.t === 11 && !!(fiber.b && fiber.b.f) && goatlyHasTop(fiber.b.f, node);
}
function goatlyPortalOf(container, child) {
  const refs = container.__goatlyP;
  if (!refs || !refs.size)
    return null;
  const known = goatlyTops.get(child);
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
      if (goatlyHasTop(c, child)) {
        goatlyTops.set(child, fiber);
        return fiber;
      }
  }
  return null;
}
function goatlyHostAbove(fiber) {
  for (let p = fiber.p; p; p = p.p) {
    if (p.t === 0)
      return p.n;
    if (p.t === 12)
      return p.i || p.n || p.r && p.r.c || null;
  }
  return null;
}
function goatlyPath(target) {
  let crossed = false;
  for (let node = target, prev = null; node && !crossed; prev = node, node = node.parentNode)
    crossed = !!prev && !!node.__goatlyP && !!goatlyPortalOf(node, prev);
  if (!crossed)
    return null;
  const dom = new Set(goatlyDomList(target)), list = [], runs = new Map();
  let node = target, prev = null, run = null, guard = 0;
  while (node && guard++ < 1e4) {
    const portal = prev && node.__goatlyP ? goatlyPortalOf(node, prev) : null;
    if (portal) {
      if (dom.has(prev))
        runs.set(node, run = []);
      node = goatlyHostAbove(portal);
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
function goatlyInfo(e, node) {
  let cache = goatlyCache.get(e);
  if (!cache)
    goatlyCache.set(e, cache = new Map());
  let info = cache.get(node);
  if (info === void 0)
    cache.set(node, info = goatlyPath(node));
  return info;
}
function goatlyReactPath(e, node) {
  try {
    const info = goatlyInfo(e, node);
    return info ? info.list : null;
  } catch {
    return null;
  }
}
function goatlyInside(e, node, el) {
  if (!node || typeof node.nodeType !== "number")
    return false;
  const info = goatlyInfo(e, node);
  return info ? info.path.has(el) : el.contains(node);
}
function goatlyDomList(node) {
  const list = [];
  for (; node; node = node.parentNode)
    list.push(node);
  return list;
}
function goatlyReport(error) {
  if (typeof reportError === "function")
    reportError(error);
  else
    setTimeout(() => {
      throw error;
    });
}
function goatlyCall(nodes, e, type, capture, outermostFirst, overrides) {
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[outermostFirst ? nodes.length - 1 - i : i];
    const handlers = node.__h;
    if (!handlers)
      continue;
    for (const name in handlers) {
      const entry = handlers[name];
      if (!entry || !entry.c || entry.e.indexOf(type) < 0 || (name.endsWith("Capture") && !name.endsWith("PointerCapture")) !== capture)
        continue;
      if (goatlyDom.mutating?.[0] && (name === "onBlur" || name === "onBlurCapture"))
        continue;
      const event = goatlySyntheticEvent(e);
      if (overrides)
        Object.assign(event, overrides);
      event.currentTarget = node;
      try {
        entry.c(event);
      } catch (error) {
        goatlyReport(error);
      } finally {
        event.currentTarget = null;
      }
      if (!overrides && event.isPropagationStopped()) {
        if ((!capture || name === "onChangeCapture") && e.target && e.target.__goatlyRestore)
          e.target.__goatlyRestore(e);
        return;
      }
    }
  }
}
function goatlyContainerListener(e) {
  const container = e.currentTarget, target = e.target;
  if (!container.__goatlyP || !container.__goatlyP.size || !target || target === container || typeof target.nodeType !== "number")
    return;
  const info = goatlyInfo(e, target);
  const run = info && info.runs.get(container);
  if (!run || !run.length)
    return;
  const capture = e.eventPhase === 1;
  goatlyCall(run, e, e.type, capture, capture, null);
}
function goatlySkip(el, e) {
  try {
    const type = e.type;
    const enter = type === "mouseenter" || type === "pointerenter";
    if (enter || type === "mouseleave" || type === "pointerleave") {
      const inner = goatlyLast[(type[0] === "m" ? "mouse" : "pointer") + (enter ? "over" : "out")];
      return goatlyInside(e, e.relatedTarget, el) || !!inner && inner.isConnected && el.contains(inner) && !goatlyInside(e, inner, el);
    }
    const target = e.target;
    if (!target || target === el || typeof target.nodeType !== "number")
      return false;
    const info = goatlyInfo(e, target);
    return !!info && !info.path.has(el);
  } catch {
    return false;
  }
}
function goatlyFlush(kind) {
  const pending = goatlyPending[kind];
  if (!pending)
    return;
  goatlyPending[kind] = null;
  goatlyCall(pending.nodes, pending.e, kind + "leave", false, false, { type: kind + "leave", target: pending.from, relatedTarget: pending.to });
}
function goatlyEnterLeave(e, leave) {
  const kind = e.type[0] === "m" ? "mouse" : "pointer";
  goatlyFlush(kind);
  const inner = e.target, other = e.relatedTarget && typeof e.relatedTarget.nodeType === "number" ? e.relatedTarget : null;
  goatlyLast[e.type] = inner;
  if (!inner || typeof inner.nodeType !== "number")
    return;
  const innerInfo = goatlyInfo(e, inner), otherInfo = other && goatlyInfo(e, other);
  if (!innerInfo && !otherInfo)
    return;
  const nodes = [];
  for (const node of innerInfo ? innerInfo.list : goatlyDomList(inner)) {
    if (goatlyInside(e, other, node) || node.contains(inner) && !(other && node.contains(other)))
      continue;
    nodes.push(node);
  }
  if (!nodes.length)
    return;
  if (leave) {
    goatlyPending[kind] = { nodes, e, from: inner, to: other };
    setTimeout(() => goatlyFlush(kind));
  } else
    goatlyCall(nodes, e, kind + "enter", false, true, { type: kind + "enter", target: inner, relatedTarget: other });
}
function goatlyOnOut(e) {
  goatlyEnterLeave(e, true);
}
function goatlyOnOver(e) {
  goatlyEnterLeave(e, false);
}
`

export const patches: RedactPatch[] = [
  {
    name: "events in portals reach the portal's React ancestors (bubbling, capture, enter/leave)",
    file: "dist/dom/features/portal/full.js",
    edits: [
      [
        "function renderPortal(fiber) {\n  const { children } = fiber.v;\n",
        `import { createSyntheticEvent as goatlySyntheticEvent } from "../../synthetic-event.js";
import * as goatlyDom from "../../dom.js";${PORTAL_EVENTS}function renderPortal(fiber) {\n  const { children } = fiber.v;\n  goatlyRegisterPortal(fiber);\n`,
      ],
    ],
  },
  {
    name: "events in portals skip DOM ancestors that are not React ancestors",
    file: "dist/dom/dom.js",
    edits: [
      [
        "    const entry = ((e) => {\n",
        "    const entry = ((e) => {\n      if (el.ownerDocument.__goatlyPortalSkip?.(el, e))\n        return;\n",
      ],
    ],
  },
]
