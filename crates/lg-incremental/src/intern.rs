//! Byte-string interning: an arena + offsets + per-entry hash + an open-addressing slot table.
//! Ordinals are dense and stable (append only), so they can be stored in other tables and images.

use crate::hash::hash64;

/// Open addressing, linear probing; a slot holds ordinal + 1 (0 = empty). Load factor <= 1/2.
#[derive(Clone, Default)]
pub struct Index {
    pub slots: Vec<u32>,
}

impl Index {
    pub fn with_capacity(n: usize) -> Self {
        let cap = (n.max(8) * 2).next_power_of_two();
        Index { slots: vec![0; cap] }
    }

    #[inline]
    pub fn find(&self, h: u64, mut eq: impl FnMut(u32) -> bool) -> Option<u32> {
        if self.slots.is_empty() {
            return None;
        }
        let mask = self.slots.len() - 1;
        let mut i = (h as usize) & mask;
        loop {
            let s = self.slots[i];
            if s == 0 {
                return None;
            }
            if eq(s - 1) {
                return Some(s - 1);
            }
            i = (i + 1) & mask;
        }
    }

    /// Inserts `ord` (absent). `len` is the entry count after the insert; `hashes` of all entries.
    pub fn insert(&mut self, h: u64, ord: u32, len: usize, hashes: &[u64]) {
        if self.slots.is_empty() || len * 2 > self.slots.len() {
            let mut next = Index { slots: vec![0; (len.max(8) * 2).next_power_of_two()] };
            for (o, &hh) in hashes.iter().enumerate().take(ord as usize) {
                next.place(hh, o as u32);
            }
            *self = next;
        }
        self.place(h, ord);
    }

    #[inline]
    fn place(&mut self, h: u64, ord: u32) {
        let mask = self.slots.len() - 1;
        let mut i = (h as usize) & mask;
        while self.slots[i] != 0 {
            i = (i + 1) & mask;
        }
        self.slots[i] = ord + 1;
    }

    pub fn rebuild(hashes: &[u64]) -> Self {
        let mut ix = Index::with_capacity(hashes.len());
        for (o, &h) in hashes.iter().enumerate() {
            ix.place(h, o as u32);
        }
        ix
    }
}

#[derive(Clone)]
pub struct Interner {
    pub arena: Vec<u8>,
    /// start offsets, len + 1 entries (the last one is arena.len())
    pub offs: Vec<u32>,
    pub hashes: Vec<u64>,
    pub index: Index,
}

impl Default for Interner {
    fn default() -> Self {
        Interner { arena: Vec::new(), offs: vec![0], hashes: Vec::new(), index: Index::default() }
    }
}

impl Interner {
    #[inline]
    pub fn len(&self) -> usize {
        self.hashes.len()
    }
    #[inline]
    pub fn is_empty(&self) -> bool {
        self.hashes.is_empty()
    }
    #[inline]
    pub fn get(&self, i: u32) -> &[u8] {
        &self.arena[self.offs[i as usize] as usize..self.offs[i as usize + 1] as usize]
    }
    #[inline]
    pub fn find_h(&self, s: &[u8], h: u64) -> Option<u32> {
        self.index.find(h, |o| self.hashes[o as usize] == h && self.get(o) == s)
    }
    #[inline]
    pub fn find(&self, s: &[u8]) -> Option<u32> {
        self.find_h(s, hash64(s))
    }
    /// (ordinal, inserted)
    pub fn intern_h(&mut self, s: &[u8], h: u64) -> (u32, bool) {
        if let Some(o) = self.find_h(s, h) {
            return (o, false);
        }
        (self.push_h(s, h), true)
    }
    pub fn intern(&mut self, s: &[u8]) -> (u32, bool) {
        self.intern_h(s, hash64(s))
    }
    /// Appends without a lookup (caller knows it is absent).
    pub fn push_h(&mut self, s: &[u8], h: u64) -> u32 {
        let o = self.hashes.len() as u32;
        self.arena.extend_from_slice(s);
        self.offs.push(self.arena.len() as u32);
        self.hashes.push(h);
        self.index.insert(h, o, self.hashes.len(), &self.hashes);
        o
    }
    /// Appends without indexing (bulk load); call `reindex` afterwards.
    pub fn push_unindexed(&mut self, s: &[u8]) {
        self.arena.extend_from_slice(s);
        self.offs.push(self.arena.len() as u32);
        self.hashes.push(hash64(s));
    }
    pub fn reindex(&mut self) {
        self.index = Index::rebuild(&self.hashes);
    }
    pub fn with_capacity(n: usize, bytes: usize) -> Self {
        let mut offs = Vec::with_capacity(n + 1);
        offs.push(0);
        Interner {
            arena: Vec::with_capacity(bytes),
            offs,
            hashes: Vec::with_capacity(n),
            index: Index::with_capacity(n),
        }
    }
    pub fn heap_bytes(&self) -> usize {
        self.arena.capacity() + self.offs.capacity() * 4 + self.hashes.capacity() * 8 + self.index.slots.capacity() * 4
    }
}
