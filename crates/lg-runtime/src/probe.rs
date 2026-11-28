//! A toy open-addressed hash table over byte-string ids (36-B UUID strings in the benches), so the
//! cost of one boundary crossing + one lookup can be measured against a JS `Map.get`.
//!
//! Layout (all plain `Vec`s, no per-entry allocation):
//! - `bytes`: the id bytes, appended in insertion order;
//! - `offs`: `n + 1` u32 offsets into `bytes` (id `i` is `bytes[offs[i]..offs[i+1]]`);
//! - `slots`: power-of-two array of u64 `(hash_hi32 << 32) | (ordinal + 1)`, 0 = empty, linear
//!   probing, load factor <= 0.5.
//!
//! Ordinals are dense (0..n) in insertion order; a lookup returns the ordinal or -1.

#[derive(Default)]
pub struct ProbeTable {
    bytes: Vec<u8>,
    offs: Vec<u32>,
    slots: Vec<u64>,
    mask: usize,
}

/// 64-bit hash of a short byte string: 8-byte chunks folded with rotate-xor-multiply (64-bit
/// multiplies only: wasm32 has a native i64.mul but no 64x64->128 multiply, a u128 product costs
/// a `__multi3` call per chunk), plus a final avalanche (murmur3 fmix64). Deterministic: the
/// private and the shared build give identical tables.
#[inline]
pub fn hash_bytes(b: &[u8]) -> u64 {
    const K: u64 = 0x9e37_79b9_7f4a_7c15;
    let mut h: u64 = (b.len() as u64) ^ 0xa076_1d64_78bd_642f;
    let mut chunks = b.chunks_exact(8);
    for c in &mut chunks {
        let v = u64::from_le_bytes(c.try_into().unwrap());
        h = (h.rotate_left(23) ^ v).wrapping_mul(K);
    }
    let rest = chunks.remainder();
    if !rest.is_empty() {
        let mut t = [0u8; 8];
        t[..rest.len()].copy_from_slice(rest);
        h = (h.rotate_left(23) ^ u64::from_le_bytes(t)).wrapping_mul(K);
    }
    h ^= h >> 33;
    h = h.wrapping_mul(0xff51_afd7_ed55_8ccd);
    h ^= h >> 33;
    h = h.wrapping_mul(0xc4ce_b9fe_1a85_ec53);
    h ^ (h >> 33)
}

/// byte-string equality in 8-byte words (on wasm32 `[u8] == [u8]` lowers to compiler-builtins'
/// byte-at-a-time `memcmp`, ~1 ns per byte; this is ~5x fewer operations for 36-B ids)
#[inline]
pub fn eq_bytes(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut ca = a.chunks_exact(8);
    let mut cb = b.chunks_exact(8);
    for (x, y) in (&mut ca).zip(&mut cb) {
        if u64::from_le_bytes(x.try_into().unwrap()) != u64::from_le_bytes(y.try_into().unwrap()) {
            return false;
        }
    }
    ca.remainder() == cb.remainder()
}

impl ProbeTable {
    /// an empty table sized for `capacity` ids
    pub fn with_capacity(capacity: usize) -> Self {
        let slots = (capacity.max(8) * 2).next_power_of_two();
        let mut offs = Vec::with_capacity(capacity + 1);
        offs.push(0);
        ProbeTable { bytes: Vec::with_capacity(capacity * 36), offs, slots: vec![0; slots], mask: slots - 1 }
    }

    pub fn len(&self) -> usize {
        self.offs.len().saturating_sub(1)
    }
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    #[inline]
    fn key(&self, ord: usize) -> &[u8] {
        &self.bytes[self.offs[ord] as usize..self.offs[ord + 1] as usize]
    }

    fn grow(&mut self) {
        let cap = self.slots.len() * 2;
        let mut slots = vec![0u64; cap];
        let mask = cap - 1;
        for ord in 0..self.len() {
            let h = hash_bytes(self.key(ord));
            let mut i = h as usize & mask;
            while slots[i] != 0 {
                i = (i + 1) & mask;
            }
            slots[i] = ((h >> 32) << 32) | (ord as u64 + 1);
        }
        self.slots = slots;
        self.mask = mask;
    }

    /// inserts `id` (if new); returns its ordinal
    pub fn insert(&mut self, id: &[u8]) -> u32 {
        if (self.len() + 1) * 2 > self.slots.len() {
            self.grow();
        }
        let h = hash_bytes(id);
        let tag = (h >> 32) << 32;
        let mut i = h as usize & self.mask;
        loop {
            let s = self.slots[i];
            if s == 0 {
                let ord = self.len() as u32;
                self.bytes.extend_from_slice(id);
                self.offs.push(self.bytes.len() as u32);
                self.slots[i] = tag | (ord as u64 + 1);
                return ord;
            }
            if s & 0xffff_ffff_0000_0000 == tag {
                let ord = (s as u32 - 1) as usize;
                if eq_bytes(self.key(ord), id) {
                    return ord as u32;
                }
            }
            i = (i + 1) & self.mask;
        }
    }

    /// the ordinal of `id`, or -1
    #[inline]
    pub fn lookup(&self, id: &[u8]) -> i64 {
        if self.slots.is_empty() {
            return -1;
        }
        let h = hash_bytes(id);
        let tag = (h >> 32) << 32;
        let mut i = h as usize & self.mask;
        loop {
            let s = self.slots[i];
            if s == 0 {
                return -1;
            }
            if s & 0xffff_ffff_0000_0000 == tag {
                let ord = (s as u32 - 1) as usize;
                if eq_bytes(self.key(ord), id) {
                    return ord as i64;
                }
            }
            i = (i + 1) & self.mask;
        }
    }

    /// bytes held by the table (capacity, not length)
    pub fn heap_bytes(&self) -> usize {
        self.bytes.capacity() + self.offs.capacity() * 4 + self.slots.capacity() * 8
    }
}

/// Iterates a packed string list `[u32 count]([u32 len][bytes])*` (the format of
/// `Core.encodeStrings`). Yields at most `max` entries; stops early on a truncated buffer.
pub fn packed_strings(buf: &[u8], max: usize) -> impl Iterator<Item = &[u8]> {
    let count = if buf.len() >= 4 { lg_abi::rd_u32(buf, 0) as usize } else { 0 };
    let mut off = 4usize;
    (0..count.min(max)).map_while(move |_| {
        if off + 4 > buf.len() {
            return None;
        }
        let len = lg_abi::rd_u32(buf, off) as usize;
        let start = off + 4;
        if start + len > buf.len() {
            return None;
        }
        off = start + len;
        Some(&buf[start..start + len])
    })
}

/// Iterates a *columnar* packed string list `[u32 count][u32 len]*count [bytes...]` (the format of
/// `encodeStringsColumnar` in src/runtime.mjs: one `encodeInto` for the whole batch). Yields at
/// most `max` entries; stops early on a truncated buffer.
pub fn packed_strings_columnar(buf: &[u8], max: usize) -> impl Iterator<Item = &[u8]> {
    let count = if buf.len() >= 4 { lg_abi::rd_u32(buf, 0) as usize } else { 0 };
    let count = count.min(max).min(buf.len().saturating_sub(4) / 4);
    let mut off = 4 + count * 4;
    (0..count).map_while(move |i| {
        let len = lg_abi::rd_u32(buf, 4 + i * 4) as usize;
        if off + len > buf.len() {
            return None;
        }
        let s = &buf[off..off + len];
        off += len;
        Some(s)
    })
}
