// types of nodes.mjs (plain JS: the query worker of test/datastore-values.test.ts imports it too)
export declare class Money {
  amount: number
  currency: string
  constructor(amount: number, currency: string)
  toJSON(): string
}
export declare class Point {
  x: number
  y: number
  constructor(x: number, y: number)
  length(): number
}
export declare function valueNode(id: string): Record<string, any>
export declare function shapeNodes(count: number): Array<Record<string, any>>
