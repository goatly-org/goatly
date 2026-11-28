//! lg-hash: bit-identical public hashes of little-gatsby (UUID v5 node ids of
//! utils/create-node-id.ts, partitionHash of utils/partition-hash.ts, Gatsby's MurmurHash2 of
//! utils/murmurhash.ts), the `hashString` SHA-1 digest of build/incremental.ts (for comparison
//! only), and XXH3-64/128 as the reference implementation of the spike's internal digests.
//!
//! The pure functions live at the crate root (and in `sha1` / `xxh3`) so the parity tests run
//! natively; `ffi` holds the raw extern "C" exports (wasm32 only). See README.md for the ABI.

#[cfg(target_arch = "wasm32")]
lg_abi::export_abi!();

pub mod sha1;
pub mod xxh3;

#[cfg(target_arch = "wasm32")]
mod ffi;

/// Gatsby's seed namespace: `638f7a53-c567-4eca-8fc1-b23efb1cfb2b` (create-node-id.ts:4).
pub const SEED: [u8; 16] = [
    0x63, 0x8f, 0x7a, 0x53, 0xc5, 0x67, 0x4e, 0xca, 0x8f, 0xc1, 0xb2, 0x3e, 0xfb, 0x1c, 0xfb, 0x2b,
];

/// RFC 4122 UUID v5 bytes of `name` (utf8) in the namespace given as 16 bytes.
pub fn uuidv5_bytes(name: &[u8], ns: &[u8; 16]) -> [u8; 16] {
    let mut h = sha1::Sha1::new();
    h.update(ns);
    h.update(name);
    let d = h.finish();
    let mut out = [0u8; 16];
    out.copy_from_slice(&d[..16]);
    out[6] = (out[6] & 0x0f) | 0x50;
    out[8] = (out[8] & 0x3f) | 0x80;
    out
}

/// The 36-char lowercase text form (8-4-4-4-12) of UUID bytes.
pub fn uuid_text(b: &[u8; 16], out: &mut [u8]) {
    let mut j = 0;
    for (i, &byte) in b.iter().enumerate() {
        if i == 4 || i == 6 || i == 8 || i == 10 {
            out[j] = b'-';
            j += 1;
        }
        out[j] = sha1::HEX[(byte >> 4) as usize];
        out[j + 1] = sha1::HEX[(byte & 15) as usize];
        j += 2;
    }
}

/// UUID v5 text of `name` in `ns` (the `uuidv5` export of create-node-id.ts, as 36 bytes).
pub fn uuidv5(name: &[u8], ns: &[u8; 16]) -> [u8; 36] {
    let mut out = [0u8; 36];
    uuid_text(&uuidv5_bytes(name, ns), &mut out);
    out
}

/// A namespace of `createNodeId`: the UUID v5 of the namespace string under Gatsby's seed.
#[derive(Clone, Copy)]
pub struct Namespace {
    pub bytes: [u8; 16],
    /// the namespace string was "" (create-node-id.ts:68: id "" in namespace "" is v5("", SEED))
    pub empty: bool,
}

impl Namespace {
    pub fn gatsby(name: &[u8]) -> Self {
        Namespace { bytes: uuidv5_bytes(name, &SEED), empty: name.is_empty() }
    }
    pub fn raw(bytes: [u8; 16]) -> Self {
        Namespace { bytes, empty: false }
    }
}

/// `createNodeId(id, namespace)` for a string id (utf8): 36 bytes of UUID text.
pub fn create_node_id(id: &[u8], ns: &Namespace) -> [u8; 36] {
    if id.is_empty() && ns.empty {
        return uuidv5(b"", &SEED);
    }
    uuidv5(id, &ns.bytes)
}

/// `partitionHash(...parts)` over the UTF-16 code units of the parts joined by a 0 unit (the TS
/// separator step `h = imul(h, FNV_PRIME)` equals hashing a 0 unit: `h ^ 0 == h`).
pub fn partition_hash_utf16(units: &[u16]) -> u32 {
    let mut h: u32 = 0x811c_9dc5;
    for &u in units {
        h = (h ^ u as u32).wrapping_mul(0x0100_0193);
    }
    h = (h ^ (h >> 16)).wrapping_mul(0x85eb_ca6b);
    h = (h ^ (h >> 13)).wrapping_mul(0xc2b2_ae35);
    h ^ (h >> 16)
}

/// Gatsby's MurmurHash2 (32-bit) over bytes that are already `charCodeAt(i) & 0xff`; `len_units`
/// is the string length (equals bytes.len(): one byte per UTF-16 unit).
pub fn murmur2(bytes: &[u8], seed: u32) -> u32 {
    const M: u32 = 0x5bd1_e995;
    let mut l = bytes.len();
    let mut h = seed ^ (l as u32);
    let mut i = 0;
    while l >= 4 {
        let mut k = u32::from_le_bytes([bytes[i], bytes[i + 1], bytes[i + 2], bytes[i + 3]]);
        k = k.wrapping_mul(M);
        k ^= k >> 24;
        k = k.wrapping_mul(M);
        h = h.wrapping_mul(M) ^ k;
        l -= 4;
        i += 4;
    }
    if l == 3 {
        h ^= (bytes[i + 2] as u32) << 16;
    }
    if l >= 2 {
        h ^= (bytes[i + 1] as u32) << 8;
    }
    if l >= 1 {
        h ^= bytes[i] as u32;
        h = h.wrapping_mul(M);
    }
    h ^= h >> 13;
    h = h.wrapping_mul(M);
    h ^ (h >> 15)
}
