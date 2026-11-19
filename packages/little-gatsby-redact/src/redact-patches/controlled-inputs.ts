import type { RedactPatch } from "../redact-patches"

/**
 * After an `input`/`change` event, React puts a controlled field back to its `value`/`checked`
 * prop once the event's updates are rendered (restoreControlledState), so a change that `onChange`
 * rejects is undone. Redact only syncs a field when it renders it again.
 *
 * reconcile.js remembers the props a controlled `<input>`, `<textarea>` or `<select>` was last
 * committed with (also when it was hydrated) and gives the element a function (`__lgr`) that
 * queues the restore in a microtask. It is called by a listener on the document, so after every
 * handler of the event ran (like React's root listener: an outer `onChange` and native listeners
 * still see what the user did). Redact renders the updates of a handler in a microtask queued
 * during the handler, so the restore runs after that render and compares with the new props
 * (accepted typing is left alone and keeps its caret). The restore is what Redact does when it
 * renders the field (syncInputValue & co.), plus React's radio group handling (the other radios of
 * the group are restored too). Text fields are restored after `input` and `change`; selects,
 * checkboxes and radios after `change` (they fire `input` first, and Redact calls their onChange
 * on `change`). While a field whose only handler is a form's `onChange` is typed into, it is left
 * alone: Redact calls that handler on `change` (when the field loses focus), React on every input.
 *
 * dom.js restores after a handler that stopped the event's propagation (the document does not see
 * it then). The two files only share a property of the element, so either patch works without the
 * other (the gap is then back, or back for handlers that stop propagation; nothing breaks).
 */
export const patches: RedactPatch[] = [
  {
    name: "controlled fields are restored after an event (reconcile)",
    file: "dist/dom/reconcile.js",
    edits: [
      [
        "function renderHost(fiber) {\n",
        `const LG_CONTROLLED_DOCUMENTS = /* @__PURE__ */ new WeakSet();
function lgSyncControlled(el) {
  const props = el.__lgp;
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
function lgRestoreControlled(el) {
  el.__lgq = false;
  lgSyncControlled(el);
  if (el.tagName === "INPUT" && el.type === "radio" && el.name) {
    for (const other of el.getRootNode().querySelectorAll('input[type="radio"]')) {
      if (other !== el && other.name === el.name && other.form === el.form)
        lgSyncControlled(other);
    }
  }
}
function lgHandlesEvent(e, type) {
  for (const node of e.composedPath()) {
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
function lgControlledEvent(e) {
  const el = e.composedPath()[0];
  if (el && el.__lgr)
    el.__lgr(e);
}
function lgTrackControlled(el, props) {
  el.__lgp = props;
  if (el.__lgr)
    return;
  el.__lgr = (e) => {
    const type = e.type;
    if (el.__lgp.value == null && el.__lgp.checked == null || type !== "change" && (type !== "input" || el.tagName === "SELECT" || /^(checkbox|radio)$/.test(el.type)))
      return;
    if (type === "input" && !lgHandlesEvent(e, "input") && lgHandlesEvent(e, "change"))
      return;
    if (el.__lgq)
      return;
    el.__lgq = true;
    queueMicrotask(() => lgRestoreControlled(el));
  };
  const doc = el.ownerDocument;
  if (doc && !LG_CONTROLLED_DOCUMENTS.has(doc)) {
    LG_CONTROLLED_DOCUMENTS.add(doc);
    doc.addEventListener("input", lgControlledEvent);
    doc.addEventListener("change", lgControlledEvent);
  }
}
function renderHost(fiber) {
`,
      ],
      [
        "  const deferValue = isSelect || isInput || isTextarea;\n",
        `  const deferValue = isSelect || isInput || isTextarea;
  if (deferValue && prev !== props)
    queueMutation(() => fiber.n && lgTrackControlled(fiber.n, props));
`,
      ],
    ],
  },
  {
    name: "controlled fields are restored after an event (handlers that stop propagation)",
    file: "dist/dom/dom.js",
    edits: [
      [
        "        event.currentTarget = null;\n",
        `        event.currentTarget = null;
        if ((e.cancelBubble || !e.bubbles) && e.target && e.target.__lgr)
          e.target.__lgr(e);
`,
      ],
    ],
  },
]
