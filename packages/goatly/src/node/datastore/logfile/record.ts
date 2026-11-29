/**
 * A node record in a segment file (little endian):
 *
 * | offset | size | content                                  |
 * | -----: | ---- | ---------------------------------------- |
 * |      0 | u32  | data length (msgpack)                    |
 * |      4 | u32  | type index (into the store's type table) |
 * |      8 | u32  | id length (UTF-8 bytes)                  |
 * |     12 | u32  | parent id length (0: no parent)          |
 * |     16 | u32  | content digest length (0: none)          |
 * |     20 | …    | id, parent id, content digest, data      |
 *
 * Records are only appended: an updated node gets a new record, the old one becomes garbage until
 * the file is compacted.
 */
export const HEADER_BYTES = 20

export interface Header {
  dataLength: number
  typeIndex: number
  idLength: number
  parentLength: number
  digestLength: number
}

export function readHeader(buffer: Buffer, offset = 0): Header {
  return {
    dataLength: buffer.readUInt32LE(offset),
    typeIndex: buffer.readUInt32LE(offset + 4),
    idLength: buffer.readUInt32LE(offset + 8),
    parentLength: buffer.readUInt32LE(offset + 12),
    digestLength: buffer.readUInt32LE(offset + 16),
  }
}

/** size of a record in bytes, header included */
export function recordSize(header: Header): number {
  return (
    HEADER_BYTES + header.idLength + header.parentLength + header.digestLength + header.dataLength
  )
}

/** where the record's strings and data start (relative to the record) */
export function parentStart(header: Header) {
  return HEADER_BYTES + header.idLength
}
export function digestStart(header: Header) {
  return HEADER_BYTES + header.idLength + header.parentLength
}
export function dataStart(header: Header) {
  return HEADER_BYTES + header.idLength + header.parentLength + header.digestLength
}

/** `dataStart` and `recordSize` of the record at `offset` of `buffer`, read in place (no header object) */
export function dataStartAt(buffer: Buffer, offset: number) {
  return (
    HEADER_BYTES +
    buffer.readUInt32LE(offset + 8) +
    buffer.readUInt32LE(offset + 12) +
    buffer.readUInt32LE(offset + 16)
  )
}
export function recordSizeAt(buffer: Buffer, offset: number) {
  return dataStartAt(buffer, offset) + buffer.readUInt32LE(offset)
}

/** bytes a record needs */
export function encodedSize(
  id: string,
  parent: string | null,
  digest: string | null,
  data: Uint8Array,
) {
  return (
    HEADER_BYTES +
    Buffer.byteLength(id) +
    (parent ? Buffer.byteLength(parent) : 0) +
    (digest ? Buffer.byteLength(digest) : 0) +
    data.length
  )
}

/** writes a record at `offset` of `buffer` (which has room for it), returns its size */
export function writeRecord(
  buffer: Buffer,
  offset: number,
  id: string,
  typeIndex: number,
  parent: string | null,
  digest: string | null,
  data: Uint8Array,
): number {
  let position = offset + HEADER_BYTES
  const idLength = buffer.write(id, position, "utf8")
  position += idLength
  const parentLength = parent ? buffer.write(parent, position, "utf8") : 0
  position += parentLength
  const digestLength = digest ? buffer.write(digest, position, "utf8") : 0
  position += digestLength
  if (Buffer.isBuffer(data)) data.copy(buffer, position)
  else buffer.set(data, position)
  position += data.length
  buffer.writeUInt32LE(data.length, offset)
  buffer.writeUInt32LE(typeIndex, offset + 4)
  buffer.writeUInt32LE(idLength, offset + 8)
  buffer.writeUInt32LE(parentLength, offset + 12)
  buffer.writeUInt32LE(digestLength, offset + 16)
  return position - offset
}
