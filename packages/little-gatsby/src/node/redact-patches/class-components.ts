import type { RedactPatch } from "../redact-patches"

/** Class components: legacy lifecycles (componentWillMount, componentWillReceiveProps, componentWillUpdate, also UNSAFE_), PureComponent's shallow comparison, forceUpdate() skipping shouldComponentUpdate. */
export const patches: RedactPatch[] = []
