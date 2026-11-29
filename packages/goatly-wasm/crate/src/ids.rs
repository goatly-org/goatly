//! The node id table: every persisted node's id once, by ordinal. A canonical lowercase UUID (what
//! createNodeId returns) is kept as 16 bytes, any other id as arena bytes. An open-addressing slot
//! table maps an id to its ordinal. (UUID parsing as goatly-node-index's `index.rs`.)

pub const NONE: u32 = u32::MAX;
/// ordinal → id reference: the high bit set means `strs[ref & !STR]`, else `uuids[ref]`
const STR: u32 = 1 << 31;

/// hex digit values (lowercase only), 0xff: not a hex digit
static HEXV: [u8; 256] = {
    let mut t = [0xffu8; 256];
    let mut i = 0;
    while i < 10 {
        t[b'0' as usize + i] = i as u8;
        i += 1;
    }
    let mut i = 0;
    while i < 6 {
        t[b'a' as usize + i] = 10 + i as u8;
        i += 1;
    }
    t
};
const UUID_AT: [usize; 16] = [0, 2, 4, 6, 9, 11, 14, 16, 19, 21, 24, 26, 28, 30, 32, 34];
const HEX: &[u8; 16] = b"0123456789abcdef";

/// 16 bytes of a canonical lowercase UUID (8-4-4-4-12)
#[inline]
pub fn parse_uuid(s: &[u8]) -> Option<[u8; 16]> {
    if s.len() != 36 || s[8] != b'-' || s[13] != b'-' || s[18] != b'-' || s[23] != b'-' {
        return None;
    }
    let mut out = [0u8; 16];
    let mut bad = 0u8;
    for (j, &i) in UUID_AT.iter().enumerate() {
        let (h, l) = (HEXV[s[i] as usize], HEXV[s[i + 1] as usize]);
        bad |= h | l;
        out[j] = (h << 4) | (l & 15);
    }
    (bad & 0xf0 == 0).then_some(out)
}

pub fn format_uuid(u: &[u8; 16]) -> [u8; 36] {
    let mut t = [b'-'; 36];
    for (j, &i) in UUID_AT.iter().enumerate() {
        t[i] = HEX[(u[j] >> 4) as usize];
        t[i + 1] = HEX[(u[j] & 15) as usize];
    }
    t
}

#[inline]
fn mix(mut h: u64) -> u64 {
    h ^= h >> 33;
    h = h.wrapping_mul(0xff51afd7ed558ccd);
    h ^= h >> 33;
    h = h.wrapping_mul(0xc4ceb9fe1a85ec53);
    h ^ (h >> 33)
}

fn hash_bytes(s: &[u8]) -> u64 {
    let mut h = 0x9e3779b97f4a7c15u64 ^ s.len() as u64;
    let mut c = s.chunks_exact(8);
    for w in &mut c {
        h = mix(h ^ u64::from_le_bytes(w.try_into().unwrap()));
    }
    let mut tail = [0u8; 8];
    tail[..c.remainder().len()].copy_from_slice(c.remainder());
    mix(h ^ u64::from_le_bytes(tail) ^ 0x5157)
}

fn hash_uuid(u: &[u8; 16]) -> u64 {
    mix(u64::from_le_bytes(u[..8].try_into().unwrap())
        ^ mix(u64::from_le_bytes(u[8..].try_into().unwrap())))
}

pub enum Key<'a> {
    Uuid([u8; 16]),
    Str(&'a [u8]),
}

pub fn key_of(s: &[u8]) -> Key<'_> {
    match parse_uuid(s) {
        Some(u) => Key::Uuid(u),
        None => Key::Str(s),
    }
}

#[derive(Default)]
pub struct Ids {
    refs: Vec<u32>,
    uuids: Vec<[u8; 16]>,
    strs: Vec<(u32, u32)>,
    arena: Vec<u8>,
    /// ordinal + 1 per slot (0: empty), power-of-two length
    slots: Vec<u32>,
}

impl Ids {
    pub fn with_capacity(n: usize) -> Ids {
        let mut t = Ids::default();
        t.refs.reserve_exact(n);
        t.uuids.reserve_exact(n);
        t.rehash((n * 2).next_power_of_two().max(1024));
        t
    }

    pub fn len(&self) -> usize {
        self.refs.len()
    }

    pub fn bytes(&self) -> usize {
        self.refs.capacity() * 4
            + self.uuids.capacity() * 16
            + self.strs.capacity() * 8
            + self.arena.capacity()
            + self.slots.len() * 4
    }

    fn hash(&self, ord: u32) -> u64 {
        let r = self.refs[ord as usize];
        if r & STR != 0 {
            let (o, l) = self.strs[(r & !STR) as usize];
            hash_bytes(&self.arena[o as usize..(o + l) as usize])
        } else {
            hash_uuid(&self.uuids[r as usize])
        }
    }

    fn rehash(&mut self, n: usize) {
        self.slots = vec![0; n];
        let mask = n - 1;
        for ord in 0..self.refs.len() as u32 {
            let mut i = self.hash(ord) as usize & mask;
            while self.slots[i] != 0 {
                i = (i + 1) & mask;
            }
            self.slots[i] = ord + 1;
        }
    }

    fn eq(&self, ord: u32, k: &Key) -> bool {
        let r = self.refs[ord as usize];
        match k {
            Key::Uuid(u) => r & STR == 0 && &self.uuids[r as usize] == u,
            Key::Str(s) => {
                r & STR != 0 && {
                    let (o, l) = self.strs[(r & !STR) as usize];
                    &self.arena[o as usize..(o + l) as usize] == *s
                }
            }
        }
    }

    fn key_hash(k: &Key) -> u64 {
        match k {
            Key::Uuid(u) => hash_uuid(u),
            Key::Str(s) => hash_bytes(s),
        }
    }

    /// the ordinal of an id, or NONE
    pub fn lookup(&self, id: &[u8]) -> u32 {
        if self.slots.is_empty() {
            return NONE;
        }
        let k = key_of(id);
        let mask = self.slots.len() - 1;
        let mut i = Self::key_hash(&k) as usize & mask;
        loop {
            let s = self.slots[i];
            if s == 0 {
                return NONE;
            }
            if self.eq(s - 1, &k) {
                return s - 1;
            }
            i = (i + 1) & mask;
        }
    }

    /// appends an id (the next ordinal); false when it is in the table already
    pub fn push(&mut self, id: &[u8]) -> bool {
        if self.slots.is_empty() {
            self.rehash(1024);
        }
        if self.lookup(id) != NONE {
            // (the ordinal is taken anyway: rows stay aligned; the id resolves to its first node)
            let r = self.push_ref(id);
            self.refs.push(r);
            return false;
        }
        let r = self.push_ref(id);
        self.refs.push(r);
        if self.refs.len() * 2 > self.slots.len() {
            self.rehash(self.slots.len() * 2);
        } else {
            let ord = self.refs.len() as u32 - 1;
            let mask = self.slots.len() - 1;
            let mut i = self.hash(ord) as usize & mask;
            while self.slots[i] != 0 {
                i = (i + 1) & mask;
            }
            self.slots[i] = ord + 1;
        }
        true
    }

    fn push_ref(&mut self, id: &[u8]) -> u32 {
        match parse_uuid(id) {
            Some(u) => {
                self.uuids.push(u);
                (self.uuids.len() - 1) as u32
            }
            None => {
                let o = self.arena.len() as u32;
                self.arena.extend_from_slice(id);
                self.strs.push((o, id.len() as u32));
                (self.strs.len() - 1) as u32 | STR
            }
        }
    }

    /// appends the id text of an ordinal
    pub fn write(&self, ord: u32, out: &mut Vec<u8>) {
        let r = self.refs[ord as usize];
        if r & STR != 0 {
            let (o, l) = self.strs[(r & !STR) as usize];
            out.extend_from_slice(&self.arena[o as usize..(o + l) as usize]);
        } else {
            out.extend_from_slice(&format_uuid(&self.uuids[r as usize]));
        }
    }

    /// the id text of an ordinal (owned)
    pub fn text(&self, ord: u32) -> Vec<u8> {
        let mut v = Vec::with_capacity(36);
        self.write(ord, &mut v);
        v
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn table() {
        let mut t = Ids::with_capacity(4);
        let ids: Vec<String> = (0..5000)
            .map(|i| {
                if i % 2 == 0 {
                    format!("{:08x}-0000-4000-8000-{:012x}", i, i * 7)
                } else {
                    format!("node-{i}")
                }
            })
            .collect();
        for id in &ids {
            assert!(t.push(id.as_bytes()));
        }
        for (i, id) in ids.iter().enumerate() {
            assert_eq!(t.lookup(id.as_bytes()), i as u32);
            assert_eq!(t.text(i as u32), id.as_bytes());
        }
        assert_eq!(t.lookup(b"missing"), NONE);
        // (an uppercase UUID is a string id of its own)
        assert_ne!(ids[2], ids[2].to_uppercase());
        assert_eq!(t.lookup(ids[2].to_uppercase().as_bytes()), NONE);
    }
}
