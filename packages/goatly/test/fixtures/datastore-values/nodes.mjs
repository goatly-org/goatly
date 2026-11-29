// Nodes for test/datastore-values.test.ts and its query worker (worker.mjs): built the same way in
// both threads, so the worker can compare what it reads with the codec's values itself.

export class Money {
  constructor(amount, currency) {
    this.amount = amount
    this.currency = currency
  }
  toJSON() {
    return `${this.amount} ${this.currency}`
  }
}

export class Point {
  constructor(x, y) {
    this.x = x
    this.y = y
  }
  length() {
    return Math.hypot(this.x, this.y)
  }
}

/** a node with values that encoders treat differently */
export function valueNode(id) {
  const shared = { tag: "shared" }
  // a sparse array: index 1 is a hole
  const holes = []
  holes[0] = 1
  holes[2] = 3
  const node = {
    id,
    parent: null,
    children: [],
    internal: { type: "Values", contentDigest: `digest-${id}`, counter: 1 },
    text: "ünïcödé ✓",
    numbers: [0, -0, 1.5, Number.MAX_SAFE_INTEGER, Number.NaN, Number.POSITIVE_INFINITY],
    holes,
    nothing: null,
    missing: undefined,
    price: new Money(5, "EUR"),
    // (msgpackr calls toJSON() only on class instances: a plain object keeps its fields)
    plainToJSON: { x: 1, toJSON: () => "not used" },
    nested: { money: new Money(1, "USD"), point: new Point(3, 4) },
    point: new Point(1, 2),
    url: new URL("https://example.com/a?b=c"),
    date: new Date("2026-01-02T03:04:05.678Z"),
    map: new Map([
      ["a", 1],
      [2, { b: true }],
    ]),
    set: new Set([1, "two"]),
    regexp: /x+y/gi,
    error: new Error("boom"),
    big: 12345678901234n,
    bytes: new Uint8Array([1, 2, 3]),
    buffer: Buffer.from("hi"),
    floats: new Float64Array([1.25, -2]),
    fn: () => 1,
    twice: [shared, shared],
  }
  node.self = node
  return node
}

/**
 * `count` nodes, each with object shapes of its own: more than 64 msgpackr record structures (the
 * 33rd and later ones use two-byte record ids)
 */
export function shapeNodes(count) {
  return Array.from({ length: count }, (_, i) => ({
    id: `shape-${i}`,
    parent: null,
    children: [],
    internal: { type: "Shapes", contentDigest: `shape-${i}`, counter: i + 1 },
    [`field${i}`]: { [`a${i}`]: i, [`b${i}`]: `value ${i}`, nested: { [`c${i}`]: [i] } },
  }))
}
