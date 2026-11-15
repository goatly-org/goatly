/** Runtime detection – little-gatsby runs natively on Node.js (>= 22.18) and Bun (>= 1.2). */
export const isBun = typeof (globalThis as any).Bun !== "undefined"
export const runtimeName = isBun
  ? `bun ${(globalThis as any).Bun.version}`
  : `node ${process.versions.node}`
