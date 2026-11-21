/** Runtime detection – little-gatsby runs natively on Node.js (22.22.3+, 24.11.1+, >= 25.1) and Bun (>= 1.2). */
export const isBun = typeof (globalThis as any).Bun !== "undefined"
export const runtimeName = isBun
  ? `bun ${(globalThis as any).Bun.version}`
  : `node ${process.versions.node}`
