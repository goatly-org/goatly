import type { RedactPatch } from "../redact-patches"

/**
 * Class components like React (ReactFiberClassComponent / ReactFizzClassComponent):
 * - legacy lifecycles: `componentWillMount` before the first render (browser and server),
 *   `componentWillReceiveProps(nextProps, nextContext)` when the parent rendered new props (or the
 *   `contextType` value changed), `componentWillUpdate(nextProps, nextState, nextContext)` before an
 *   update renders, each also as `UNSAFE_`; not for classes with `getDerivedStateFromProps` or
 *   `getSnapshotBeforeUpdate`. `setState` inside `componentWillMount`/`componentWillReceiveProps` is
 *   merged into the state of the render that follows (no extra render).
 * - `this.props`/`this.state` are the current (committed) ones in `componentWillReceiveProps`,
 *   `shouldComponentUpdate` and `componentWillUpdate`; Redact applies `setState` to `this.state`
 *   right away, so `shouldComponentUpdate` saw the next state twice and returned false.
 * - `PureComponent` skips the render when props and state are shallowly equal; a component whose
 *   props, state and context did not change does not render (the parent passed the same element,
 *   or `setState` returned null).
 * - `forceUpdate()` renders without asking `shouldComponentUpdate`.
 */

/** helpers of dist/dom/features/class/full.js */
const CLASS_HELPERS = `function lgCallLifecycle(fiber, instance, current, pending, props, call) {
  const queue = instance._q;
  let next = pending;
  instance.state = current;
  instance._q = (updater, cb) => {
    next = updateState(next, updater, props);
    if (cb)
      stageCommit(fiber, () => cb.call(instance), true);
  };
  try {
    return call();
  } finally {
    instance._q = queue;
    instance.state = instance.state !== current ? instance.state : next;
  }
}
function lgShallowEqual(a, b) {
  if (Object.is(a, b))
    return true;
  if (typeof a !== "object" || a === null || typeof b !== "object" || b === null)
    return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length)
    return false;
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(b, key) || !Object.is(a[key], b[key]))
      return false;
  }
  return true;
}
`

export const patches: RedactPatch[] = [
  {
    name: "class components: legacy lifecycles, PureComponent, forceUpdate (browser)",
    file: "dist/dom/features/class/full.js",
    edits: [
      // forceUpdate() marks the fiber, setState() does not
      [
        `      instance.state = updateState(instance.state, updater, instance.props);
      instance._u(cb);
    };
    instance._u = (cb) => {
      if (cb)
        stageCommit(fiber, () => cb.call(instance), true);
      scheduleUpdate(fiber);
    };
`,
        `      instance.state = updateState(instance.state, updater, instance.props);
      lgScheduleUpdate(cb);
    };
    const lgScheduleUpdate = (cb) => {
      if (cb)
        stageCommit(fiber, () => cb.call(instance), true);
      scheduleUpdate(fiber);
    };
    instance._u = (cb) => {
      fiber.lgF = true;
      lgScheduleUpdate(cb);
    };
`,
      ],
      [
        `  instance.context = ctxValue;
  if (Ctor.getDerivedStateFromProps) {
    const d = Ctor.getDerivedStateFromProps(props, instance.state);
    if (d)
      instance.state = { ...instance.state, ...d };
  }
  if (!isNew) {
    if (!(process.env.NODE_ENV !== "production" && consumeDevToolsClassUpdate(fiber)) && !captured && instance.shouldComponentUpdate && !contextChanged) {
      if (!instance.shouldComponentUpdate(props, instance.state, instance.context)) {
        didRender = false;
      }
    }
    instance.props = props;
  }
`,
        `  const lgLegacy = typeof Ctor.getDerivedStateFromProps !== "function" && typeof instance.getSnapshotBeforeUpdate !== "function";
  const lgForced = fiber.lgF === true;
  const lgRetry = fiber.lgA === true;
  fiber.lgF = false;
  fiber.lgA = true;
  const lgOld = isNew ? void 0 : previous ?? { p: instance.props, s: instance.state };
  if (isNew) {
    if (lgLegacy && (typeof instance.componentWillMount === "function" || typeof instance.UNSAFE_componentWillMount === "function")) {
      lgCallLifecycle(fiber, instance, instance.state, instance.state, props, () => {
        if (typeof instance.componentWillMount === "function")
          instance.componentWillMount();
        if (typeof instance.UNSAFE_componentWillMount === "function")
          instance.UNSAFE_componentWillMount();
      });
    }
  } else {
    instance.props = lgOld.p;
    if (lgLegacy && (typeof instance.componentWillReceiveProps === "function" || typeof instance.UNSAFE_componentWillReceiveProps === "function") && (fiber.v !== fiber.lgP || contextChanged)) {
      lgCallLifecycle(fiber, instance, lgOld.s, instance.state, props, () => {
        if (typeof instance.componentWillReceiveProps === "function")
          instance.componentWillReceiveProps(props, ctxValue);
        if (typeof instance.UNSAFE_componentWillReceiveProps === "function")
          instance.UNSAFE_componentWillReceiveProps(props, ctxValue);
      });
    }
  }
  const lgCheck = !isNew && !(process.env.NODE_ENV !== "production" && consumeDevToolsClassUpdate(fiber)) && !captured && !contextChanged && !lgForced;
  if (lgCheck && !lgRetry && fiber.v === fiber.lgP && instance.state === lgOld.s) {
    didRender = false;
  } else {
    if (Ctor.getDerivedStateFromProps) {
      const d = Ctor.getDerivedStateFromProps(props, instance.state);
      if (d)
        instance.state = { ...instance.state, ...d };
    }
    if (lgCheck) {
      const lgNext = instance.state;
      if (typeof instance.shouldComponentUpdate === "function") {
        didRender = !!lgCallLifecycle(fiber, instance, lgOld.s, lgNext, props, () => instance.shouldComponentUpdate(props, lgNext, ctxValue));
      } else if (Ctor.prototype?.isPureReactComponent && !lgRetry) {
        didRender = !lgShallowEqual(lgOld.p, props) || !lgShallowEqual(lgOld.s, lgNext);
      }
    }
    if (didRender && !isNew && lgLegacy && (typeof instance.componentWillUpdate === "function" || typeof instance.UNSAFE_componentWillUpdate === "function")) {
      const lgNext = instance.state;
      lgCallLifecycle(fiber, instance, lgOld.s, lgNext, props, () => {
        if (typeof instance.componentWillUpdate === "function")
          instance.componentWillUpdate(props, lgNext, ctxValue);
        if (typeof instance.UNSAFE_componentWillUpdate === "function")
          instance.UNSAFE_componentWillUpdate(props, lgNext, ctxValue);
      });
    }
  }
  instance.context = ctxValue;
  if (!isNew)
    instance.props = props;
`,
      ],
      [
        "  fiber.m = props;\n",
        "  fiber.m = props;\n  fiber.lgP = fiber.v;\n  fiber.lgA = false;\n",
      ],
      [
        "function updateState(state, update, props) {\n",
        `${CLASS_HELPERS}function updateState(state, update, props) {\n`,
      ],
    ],
  },
  {
    name: "class components: componentWillMount on the server",
    file: "dist/server/walk.js",
    edits: [
      [
        "      walkNode(instance.render(), opts);\n",
        `      instance._q = () => {
      };
      if (typeof fn.getDerivedStateFromProps !== "function" && typeof instance.getSnapshotBeforeUpdate !== "function" && (typeof instance.componentWillMount === "function" || typeof instance.UNSAFE_componentWillMount === "function")) {
        const lgBefore = instance.state;
        let lgNext = lgBefore;
        instance._q = (updater) => {
          const partial = isFunction(updater) ? updater(lgNext, props) : updater;
          if (partial != null)
            lgNext = { ...lgNext, ...partial };
        };
        try {
          if (typeof instance.componentWillMount === "function")
            instance.componentWillMount();
          if (typeof instance.UNSAFE_componentWillMount === "function")
            instance.UNSAFE_componentWillMount();
        } finally {
          instance._q = () => {
          };
        }
        instance.state = instance.state !== lgBefore ? instance.state : lgNext;
      }
      walkNode(instance.render(), opts);
`,
      ],
    ],
  },
]
