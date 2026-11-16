/**
 * Append-only records in SharedArrayBuffer segments. Worker threads get the segments without a
 * copy (a SharedArrayBuffer is shared, not cloned, when it is passed to a worker).
 *
 * Segments have a fixed size: Bun can't reserve more than 4 GB for a growable SharedArrayBuffer,
 * and fixed segments never move, so views stay valid. A record larger than a segment gets a
 * segment of its own. Only the last segment grows, so the segments' bytes, one after the other,
 * form an append-only file.
 *
 * Address of a record: `segment * 2^32 + offset` (a plain number).
 *
 * Record layout (little endian):
 *
 * | offset | size      | content                                   |
 * | -----: | --------- | ----------------------------------------- |
 * |      0 | u32       | data length (msgpack)                     |
 * |      4 | u32       | type index (into the store's type table)  |
 * |      8 | u32       | id length (UTF-8 bytes)                   |
 * |     12 | u32       | parent id length (0: no parent)           |
 * |     16 | u32       | content digest length (0: none)           |
 * |     20 | …         | id, parent id, content digest, data       |
 */

export const SEGMENT_BYTES = 16 * 1024 * 1024
export const HEADER_BYTES = 20
const SEGMENT_STRIDE = 2 ** 32

export interface Span {
  buffer: Buffer
  start: number
  end: number
}

export class Arena {
  readonly segments: SharedArrayBuffer[]
  /** bytes used per segment */
  readonly lengths: number[]
  private readonly buffers: Buffer[]
  private readonly views: DataView[]
  /** bytes used in all segments */
  bytes = 0

  constructor(segments: SharedArrayBuffer[] = [], lengths: number[] = []) {
    this.segments = segments
    this.lengths = lengths
    this.buffers = segments.map((s) => Buffer.from(s))
    this.views = segments.map((s) => new DataView(s))
    for (const length of lengths) this.bytes += length
  }

  /** the buffer of a segment (e.g. to read it from a file) */
  buffer(segment: number): Buffer {
    return this.buffers[segment]!
  }

  /** appends an empty segment with room for at least `size` bytes */
  addSegment(size: number): number {
    const segment = new SharedArrayBuffer(Math.max(SEGMENT_BYTES, size))
    this.segments.push(segment)
    this.lengths.push(0)
    this.buffers.push(Buffer.from(segment))
    this.views.push(new DataView(segment))
    return this.segments.length - 1
  }

  /** reserves `size` bytes at the end, returns their address */
  private alloc(size: number): number {
    let segment = this.segments.length - 1
    if (segment < 0 || this.lengths[segment]! + size > this.segments[segment]!.byteLength)
      segment = this.addSegment(size)
    const offset = this.lengths[segment]!
    this.lengths[segment] = offset + size
    this.bytes += size
    return segment * SEGMENT_STRIDE + offset
  }

  write(
    id: string,
    typeIndex: number,
    parent: string | null,
    digest: string | null,
    data: Uint8Array,
  ): number {
    const idLength = Buffer.byteLength(id)
    const parentLength = parent ? Buffer.byteLength(parent) : 0
    const digestLength = digest ? Buffer.byteLength(digest) : 0
    const address = this.alloc(HEADER_BYTES + idLength + parentLength + digestLength + data.length)
    const segment = Math.floor(address / SEGMENT_STRIDE)
    let offset = address - segment * SEGMENT_STRIDE
    const view = this.views[segment]!
    const buffer = this.buffers[segment]!
    view.setUint32(offset, data.length, true)
    view.setUint32(offset + 4, typeIndex, true)
    view.setUint32(offset + 8, idLength, true)
    view.setUint32(offset + 12, parentLength, true)
    view.setUint32(offset + 16, digestLength, true)
    offset += HEADER_BYTES
    offset += buffer.write(id, offset, idLength, "utf8")
    if (parent) offset += buffer.write(parent, offset, parentLength, "utf8")
    if (digest) offset += buffer.write(digest, offset, digestLength, "utf8")
    // (Buffer#copy is a memcpy; TypedArray#set into shared memory is about twice as slow in V8)
    if (Buffer.isBuffer(data)) data.copy(buffer, offset)
    else buffer.set(data, offset)
    return address
  }

  /** copies a record of another arena (compaction) */
  copy(from: Arena, address: number): number {
    const size = from.size(address)
    const source = Math.floor(address / SEGMENT_STRIDE)
    const sourceOffset = address - source * SEGMENT_STRIDE
    const target = this.alloc(size)
    const segment = Math.floor(target / SEGMENT_STRIDE)
    from.buffers[source]!.copy(
      this.buffers[segment]!,
      target - segment * SEGMENT_STRIDE,
      sourceOffset,
      sourceOffset + size,
    )
    return target
  }

  /** size of a record in bytes (header included) */
  size(address: number): number {
    const segment = Math.floor(address / SEGMENT_STRIDE)
    const offset = address - segment * SEGMENT_STRIDE
    const view = this.views[segment]!
    return (
      HEADER_BYTES +
      view.getUint32(offset, true) +
      view.getUint32(offset + 8, true) +
      view.getUint32(offset + 12, true) +
      view.getUint32(offset + 16, true)
    )
  }

  typeIndex(address: number): number {
    const segment = Math.floor(address / SEGMENT_STRIDE)
    return this.views[segment]!.getUint32(address - segment * SEGMENT_STRIDE + 4, true)
  }

  id(address: number): string {
    const segment = Math.floor(address / SEGMENT_STRIDE)
    const offset = address - segment * SEGMENT_STRIDE
    const start = offset + HEADER_BYTES
    return this.buffers[segment]!.toString(
      "utf8",
      start,
      start + this.views[segment]!.getUint32(offset + 8, true),
    )
  }

  parent(address: number): string | null {
    const segment = Math.floor(address / SEGMENT_STRIDE)
    const offset = address - segment * SEGMENT_STRIDE
    const view = this.views[segment]!
    const length = view.getUint32(offset + 12, true)
    if (!length) return null
    const start = offset + HEADER_BYTES + view.getUint32(offset + 8, true)
    return this.buffers[segment]!.toString("utf8", start, start + length)
  }

  digest(address: number): string | undefined {
    const segment = Math.floor(address / SEGMENT_STRIDE)
    const offset = address - segment * SEGMENT_STRIDE
    const view = this.views[segment]!
    const length = view.getUint32(offset + 16, true)
    if (!length) return undefined
    const start =
      offset + HEADER_BYTES + view.getUint32(offset + 8, true) + view.getUint32(offset + 12, true)
    return this.buffers[segment]!.toString("utf8", start, start + length)
  }

  /** where the msgpack data of a record is */
  data(address: number): Span {
    const segment = Math.floor(address / SEGMENT_STRIDE)
    const offset = address - segment * SEGMENT_STRIDE
    const view = this.views[segment]!
    const start =
      offset +
      HEADER_BYTES +
      view.getUint32(offset + 8, true) +
      view.getUint32(offset + 12, true) +
      view.getUint32(offset + 16, true)
    return { buffer: this.buffers[segment]!, start, end: start + view.getUint32(offset, true) }
  }
}
