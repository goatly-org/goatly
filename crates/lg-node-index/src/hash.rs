//! Internal hashes: a fast 64-bit hash (slot table, node digests, image checksum) and CRC-32
//! (log frames). Neither is a public hash: they never reach node ids or user-visible digests, so
//! they may change with the cache format version.
//!
//! The 64-bit hash is a word-at-a-time multiply/rotate mix with the murmur3 finalizer. It only
//! needs native 64-bit multiplies (wasm `i64.mul`), unlike xxh3/wyhash whose 64x64->128 multiply
//! becomes a libcall on wasm32. Ids are mostly UUIDv5 (already uniform), so quality needs are
//! modest; the finalizer gives full avalanche for the low bits the slot table uses.

const K1: u64 = 0x87c3_7b91_1142_53d5;
const K2: u64 = 0x4cf5_ad43_2745_937f;

#[inline(always)]
pub fn fmix(mut h: u64) -> u64 {
    h ^= h >> 33;
    h = h.wrapping_mul(0xff51_afd7_ed55_8ccd);
    h ^= h >> 33;
    h = h.wrapping_mul(0xc4ce_b9fe_1a85_ec53);
    h ^= h >> 33;
    h
}

#[inline(always)]
fn word(h: u64, w: u64) -> u64 {
    (h ^ w.wrapping_mul(K1)).rotate_left(31).wrapping_mul(K2)
}

/// 64-bit hash of `bytes` with `seed`.
pub fn hash64(bytes: &[u8], seed: u64) -> u64 {
    let mut h = seed ^ (bytes.len() as u64).wrapping_mul(K2);
    let mut chunks = bytes.chunks_exact(8);
    for c in &mut chunks {
        h = word(h, u64::from_le_bytes(c.try_into().unwrap()));
    }
    let rest = chunks.remainder();
    if !rest.is_empty() {
        let mut tail = [0u8; 8];
        tail[..rest.len()].copy_from_slice(rest);
        h = word(h, u64::from_le_bytes(tail) ^ 0xa5);
    }
    fmix(h)
}

/// Hash of a binary UUID (two words, no length mixing needed: always 16 bytes).
#[inline(always)]
pub fn hash_uuid(u: &[u8; 16]) -> u64 {
    let a = u64::from_le_bytes(u[..8].try_into().unwrap());
    let b = u64::from_le_bytes(u[8..].try_into().unwrap());
    fmix(word(word(0x9e37_79b9_7f4a_7c15, a), b))
}

const fn crc_table() -> [u32; 256] {
    let mut t = [0u32; 256];
    let mut i = 0;
    while i < 256 {
        let mut c = i as u32;
        let mut k = 0;
        while k < 8 {
            c = if c & 1 != 0 { 0xedb8_8320 ^ (c >> 1) } else { c >> 1 };
            k += 1;
        }
        t[i] = c;
        i += 1;
    }
    t
}
static CRC: [u32; 256] = crc_table();

/// Continues a CRC-32 (IEEE) over `bytes`; start with `0`.
pub fn crc32_update(crc: u32, bytes: &[u8]) -> u32 {
    let mut c = !crc;
    for &b in bytes {
        c = CRC[((c ^ b as u32) & 0xff) as usize] ^ (c >> 8);
    }
    !c
}

pub fn crc32(bytes: &[u8]) -> u32 {
    crc32_update(0, bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn crc_known_value() {
        assert_eq!(crc32(b"123456789"), 0xcbf4_3926);
        assert_eq!(crc32_update(crc32(b"1234"), b"56789"), 0xcbf4_3926);
    }
    #[test]
    fn hash_differs() {
        assert_ne!(hash64(b"a", 0), hash64(b"b", 0));
        assert_ne!(hash64(b"", 0), hash64(b"\0", 0));
        assert_ne!(hash64(b"abcdefgh", 0), hash64(b"abcdefgh\0", 0));
    }
}
