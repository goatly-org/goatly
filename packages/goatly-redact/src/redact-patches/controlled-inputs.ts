import type { RedactPatch } from "../redact-patches"

/**
 * After an `input`/`change` event, React puts a controlled field back to its `value`/`checked`
 * prop once the event's updates are rendered (restoreControlledState), so a change that `onChange`
 * rejects is undone. Redact only syncs a field when it renders it again.
 *
 * reconcile.js remembers the props a controlled `<input>`, `<textarea>` or `<select>` was last
 * committed with (also when it was hydrated) and gives the element a function (`__goatlyRestore`) that queues
 * the restore in a microtask. It is called by a listener on the element's document, so after every
 * handler of the event ran (like React's root listener: an outer `onChange` and native listeners
 * still see what the user did). The element is tracked once the commit placed it, so the listener
 * goes to the document it ends up in (a portal into an iframe, like react-frame-component; React
 * listens on each portal container). Once a field is tracked, commitPlacements also gives one to
 * the document of every parent it places elements in, so a field that a commit moves to another
 * document without rendering it again (a portal whose container moves into an iframe, around a
 * memoized field) is restored there too. Redact renders the updates of a handler in a microtask
 * queued during the handler, so the restore runs after that render and compares with the new props
 * (accepted typing is left alone and keeps its caret). The restore is what Redact does when it
 * renders the field (syncInputValue & co.), plus React's radio group handling (the other radios of
 * the group are restored too). Text fields are restored after `input` and `change`; selects,
 * checkboxes and radios after `change` (they fire `input` first, and Redact calls their onChange on
 * `change`). While a field whose only handler is a form's `onChange` is typed into, it is left
 * alone: Redact calls that handler on `change` (when the field loses focus), React on every input.
 * The handlers looked at are those of the field's React ancestors: through a portal, the path that
 * the portal patch gives (`document.__goatlyPortalPath`, see portal-events.ts), else the DOM path.
 *
 * dom.js restores after a handler that stopped the event's propagation (the document does not see
 * it then), like React, which queues the restore in its change plugin before calling any onChange:
 * not after a capture handler other than onChangeCapture (React runs those before the plugin, and
 * after such a stop it neither calls onChange nor restores; `change` restores later); the portal
 * patch does the same after a stop by a portal's React ancestor. The files only share properties of
 * the element and the document, so either patch works without the other (the gap is then back, or
 * back for handlers that stop propagation; nothing breaks), and both work without the portal patch.
 */
export const patches: RedactPatch[] = [
  {
    name: "controlled fields are restored after an event (reconcile)",
    file: "dist/dom/reconcile.js",
    edits: [
      [
        "function renderHost(fiber) {\n",
        `const GOATLY_CONTROLLED_DOCUMENTS = /* @__PURE__ */ new WeakSet();
function goatlySyncControlled(el) {
  const props = el.__goatlyProps;
  if (!props)
    return;
  if (el.tagName === "INPUT") {
    if (props.value != null || props.checked != null)
      syncInputValue(el, props, props);
  } else if (props.value != null) {
    if (el.tagName === "TEXTAREA")
      syncTextareaValue(el, props, false);
    else
      syncSelectValue(el, props, props);
  }
}
function goatlyRestoreControlled(el) {
  el.__goatlyQueued = false;
  goatlySyncControlled(el);
  if (el.tagName === "INPUT" && el.type === "radio" && el.name) {
    for (const other of el.getRootNode().querySelectorAll('input[type="radio"]')) {
      if (other !== el && other.name === el.name && other.form === el.form)
        goatlySyncControlled(other);
    }
  }
}
function goatlyHandlesEvent(e, el, type) {
  const doc = el.ownerDocument;
  const path = doc && typeof doc.__goatlyPortalPath === "function" && doc.__goatlyPortalPath(e, el) || e.composedPath();
  for (const node of path) {
    const handlers = node.__h;
    if (handlers) {
      for (const name in handlers) {
        if (handlers[name] && handlers[name].e.includes(type))
          return true;
      }
    }
  }
  return false;
}
function goatlyControlledEvent(e) {
  const el = e.composedPath()[0];
  if (el && el.__goatlyRestore)
    el.__goatlyRestore(e);
}
let goatlyControlledTracked = false;
function goatlyListenControlled(node) {
  const doc = node && (node.ownerDocument || node);
  if (doc && doc.nodeType === 9 && !GOATLY_CONTROLLED_DOCUMENTS.has(doc)) {
    GOATLY_CONTROLLED_DOCUMENTS.add(doc);
    doc.addEventListener("input", goatlyControlledEvent);
    doc.addEventListener("change", goatlyControlledEvent);
  }
}
function goatlyTrackControlled(el, props) {
  el.__goatlyProps = props;
  goatlyControlledTracked = true;
  goatlyListenControlled(el);
  if (el.__goatlyRestore)
    return;
  el.__goatlyRestore = (e) => {
    const type = e.type;
    if (el.__goatlyProps.value == null && el.__goatlyProps.checked == null || type !== "change" && (type !== "input" || el.tagName === "SELECT" || /^(checkbox|radio)$/.test(el.type)))
      return;
    if (type === "input" && !goatlyHandlesEvent(e, el, "input") && goatlyHandlesEvent(e, el, "change"))
      return;
    if (el.__goatlyQueued)
      return;
    el.__goatlyQueued = true;
    queueMicrotask(() => goatlyRestoreControlled(el));
  };
}
function renderHost(fiber) {
`,
      ],
      [
        "  const deferValue = isSelect || isInput || isTextarea;\n",
        `  const deferValue = isSelect || isInput || isTextarea;
  if (deferValue && prev !== props)
    queueCommitEffects(() => fiber.n && goatlyTrackControlled(fiber.n, props));
`,
      ],
      [
        "    const domParent = parent.t === 0 ? parent.n : parent.t === 5 ? parent.v.container : parent.t === 11 ? parent.b.w : parent.r.c;\n",
        `    const domParent = parent.t === 0 ? parent.n : parent.t === 5 ? parent.v.container : parent.t === 11 ? parent.b.w : parent.r.c;
    if (goatlyControlledTracked)
      goatlyListenControlled(domParent);
`,
      ],
    ],
  },
  {
    name: "controlled fields are restored after an event (handlers that stop propagation)",
    file: "dist/dom/dom.js",
    edits: [
      [
        "  const lower = name.slice(2, capture ? -7 : void 0).toLowerCase();\n",
        `  const lower = name.slice(2, capture ? -7 : void 0).toLowerCase();
  const goatlyRestoresOnStop = !capture || lower === "change";
`,
      ],
      [
        "        event.currentTarget = null;\n",
        `        event.currentTarget = null;
        if (goatlyRestoresOnStop && (e.cancelBubble || !e.bubbles) && e.target && e.target.__goatlyRestore)
          e.target.__goatlyRestore(e);
`,
      ],
    ],
  },
]
