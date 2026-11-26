/**
 * A 32-bit hash for spreading keys over partition files: FNV-1a over the UTF-16 code units of the
 * parts (separated by a 0), finished with murmur3's finalizer. The same in every runtime and run.
 * (Without the finalizer, keys that only differ in their last characters, e.g. "node-1", "node-2",
 * fall into a few partitions.)
 */
export function partitionHash(...parts: string[]): number {
  let h = 0x811c9dc5
  for (let p = 0; p < parts.length; p++) {
    if (p > 0) h = Math.imul(h, 0x01000193)
    const s = parts[p]!
    for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193)
  }
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b)
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35)
  return (h ^ (h >>> 16)) >>> 0
}
