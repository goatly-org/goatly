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
 * - a function passed to `setState` is called with `this` = the instance.
 *
 * `componentWillMount` is called by two patches, one for the server and one for the browser, which
 * share the group "class-components": when either cannot be applied, neither is (the server's HTML
 * would differ from the browser's first render, and hydration would fail), and the other browser
 * fixes stay.
 */

/** helpers of dist/dom/features/class/full.js */
const CLASS_HELPERS = `function goatlyCallLifecycle(fiber, instance, current, pending, props, call) {
  const queue = instance._q;
  let next = pending;
  instance.state = current;
  instance._q = (updater, cb) => {
    next = updateState(next, updater, props, instance);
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
function goatlyShallowEqual(a, b) {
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
        `      instance.state = updateState(instance.state, updater, instance.props, instance);
      goatlyScheduleUpdate(cb);
    };
    const goatlyScheduleUpdate = (cb) => {
      if (cb)
        stageCommit(fiber, () => cb.call(instance), true);
      scheduleUpdate(fiber);
    };
    instance._u = (cb) => {
      fiber.goatlyF = true;
      goatlyScheduleUpdate(cb);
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
        `  const goatlyLegacy = typeof Ctor.getDerivedStateFromProps !== "function" && typeof instance.getSnapshotBeforeUpdate !== "function";
  const goatlyForced = fiber.goatlyF === true;
  const goatlyRetry = fiber.goatlyA === true;
  fiber.goatlyF = false;
  fiber.goatlyA = true;
  const goatlyOld = isNew ? void 0 : previous ?? { p: instance.props, s: instance.state };
  if (!isNew) {
    instance.props = goatlyOld.p;
    if (goatlyLegacy && (typeof instance.componentWillReceiveProps === "function" || typeof instance.UNSAFE_componentWillReceiveProps === "function") && (fiber.v !== fiber.goatlyP || contextChanged)) {
      goatlyCallLifecycle(fiber, instance, goatlyOld.s, instance.state, props, () => {
        if (typeof instance.componentWillReceiveProps === "function")
          instance.componentWillReceiveProps(props, ctxValue);
        if (typeof instance.UNSAFE_componentWillReceiveProps === "function")
          instance.UNSAFE_componentWillReceiveProps(props, ctxValue);
      });
    }
  }
  const goatlyCheck = !isNew && !(process.env.NODE_ENV !== "production" && consumeDevToolsClassUpdate(fiber)) && !captured && !contextChanged && !goatlyForced;
  if (goatlyCheck && !goatlyRetry && fiber.v === fiber.goatlyP && instance.state === goatlyOld.s) {
    didRender = false;
  } else {
    if (Ctor.getDerivedStateFromProps) {
      const d = Ctor.getDerivedStateFromProps(props, instance.state);
      if (d)
        instance.state = { ...instance.state, ...d };
    }
    if (goatlyCheck) {
      const goatlyNext = instance.state;
      if (typeof instance.shouldComponentUpdate === "function") {
        didRender = !!goatlyCallLifecycle(fiber, instance, goatlyOld.s, goatlyNext, props, () => instance.shouldComponentUpdate(props, goatlyNext, ctxValue));
      } else if (Ctor.prototype?.isPureReactComponent && !goatlyRetry) {
        didRender = !goatlyShallowEqual(goatlyOld.p, props) || !goatlyShallowEqual(goatlyOld.s, goatlyNext);
      }
    }
    if (didRender && !isNew && goatlyLegacy && (typeof instance.componentWillUpdate === "function" || typeof instance.UNSAFE_componentWillUpdate === "function")) {
      const goatlyNext = instance.state;
      goatlyCallLifecycle(fiber, instance, goatlyOld.s, goatlyNext, props, () => {
        if (typeof instance.componentWillUpdate === "function")
          instance.componentWillUpdate(props, goatlyNext, ctxValue);
        if (typeof instance.UNSAFE_componentWillUpdate === "function")
          instance.UNSAFE_componentWillUpdate(props, goatlyNext, ctxValue);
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
        "  fiber.m = props;\n  fiber.goatlyP = fiber.v;\n  fiber.goatlyA = false;\n",
      ],
      // a function updater is called with `this` = the instance (React's getStateFromUpdate)
      [
        "function updateState(state, update, props) {\n  const next = isFunction(update) ? update(state, props) : update;\n",
        `${CLASS_HELPERS}function updateState(state, update, props, instance) {\n  const next = isFunction(update) ? update.call(instance, state, props) : update;\n`,
      ],
      [
        "    return updateState(state2, update[0], props);\n",
        "    return updateState(state2, update[0], props, instance);\n",
      ],
    ],
  },
  // componentWillMount on its own: what the server does too (the server patch below), so these two
  // are applied together or not at all – else the server's HTML and the browser's first render
  // differ and hydration fails
  {
    name: "class components: componentWillMount (browser)",
    file: "dist/dom/features/class/full.js",
    group: "class-components",
    edits: [
      [
        "    fiber.i = instance;\n  }\n",
        `    fiber.i = instance;
    if (typeof Ctor.getDerivedStateFromProps !== "function" && typeof instance.getSnapshotBeforeUpdate !== "function" && (typeof instance.componentWillMount === "function" || typeof instance.UNSAFE_componentWillMount === "function")) {
      const goatlyQueue = instance._q;
      const goatlyBefore = instance.state;
      let goatlyNext = goatlyBefore;
      instance._q = (updater, cb) => {
        const partial = isFunction(updater) ? updater.call(instance, goatlyNext, props) : updater;
        if (partial != null)
          goatlyNext = { ...goatlyNext, ...partial };
        if (cb)
          stageCommit(fiber, () => cb.call(instance), true);
      };
      try {
        if (typeof instance.componentWillMount === "function")
          instance.componentWillMount();
        if (typeof instance.UNSAFE_componentWillMount === "function")
          instance.UNSAFE_componentWillMount();
      } finally {
        instance._q = goatlyQueue;
      }
      instance.state = instance.state !== goatlyBefore ? instance.state : goatlyNext;
    }
  }
`,
      ],
    ],
  },
  {
    name: "class components: componentWillMount on the server",
    file: "dist/server/walk.js",
    group: "class-components",
    edits: [
      [
        "      walkNode(instance.render(), opts);\n",
        `      instance._q = () => {
      };
      if (typeof fn.getDerivedStateFromProps !== "function" && typeof instance.getSnapshotBeforeUpdate !== "function" && (typeof instance.componentWillMount === "function" || typeof instance.UNSAFE_componentWillMount === "function")) {
        const goatlyBefore = instance.state;
        let goatlyNext = goatlyBefore;
        instance._q = (updater) => {
          const partial = isFunction(updater) ? updater.call(instance, goatlyNext, props) : updater;
          if (partial != null)
            goatlyNext = { ...goatlyNext, ...partial };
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
        instance.state = instance.state !== goatlyBefore ? instance.state : goatlyNext;
      }
      walkNode(instance.render(), opts);
`,
      ],
    ],
  },
]
