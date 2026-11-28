//! Typed columns of one field path of one node type, built from slim rows with the semantics of
//! query-engine.ts `getValueAt` (the value a filter leaf / sort key / aggregation reads).
//!
//! Per position (the node's place in the type's insertion order):
//! - `tag`: MISSING (undefined), NULL, FALSE, TRUE, NUM, STR, ARR, OBJ (any object value);
//! - `val`: NUM → index into `nums`; STR → dictionary id; ARR → index into `arr_start/arr_len`.
//! Arrays are CSR-like (start + len into `el_tag/el_val`, fully flattened; `F_NESTED` says that
//! flattening happened inside a leaf array). Strings are interned in a dictionary (arena + u32
//! offsets) with a UTF-16 order rank computed once at the end of the pass.
//!
//! Flags mark what the kernels cannot answer exactly; a query that needs such a column reports
//! "unsupported" and the JS engine answers it instead.

use crate::js::cmp_utf16;
use crate::msgpack::{head, map_get, Val};

pub const T_MISSING: u8 = 0;
pub const T_NULL: u8 = 1;
pub const T_FALSE: u8 = 2;
pub const T_TRUE: u8 = 3;
pub const T_NUM: u8 = 4;
pub const T_STR: u8 = 5;
pub const T_ARR: u8 = 6;
pub const T_OBJ: u8 = 7;

/// a value was not a JSON value (Date, BigInt, Map, Set, Buffer, undefined in a list, ...)
pub const F_OPAQUE: u32 = 1;
/// the top-level field was left out of a slim row (too large: the engine reads the whole node)
pub const F_OMITTED: u32 = 2;
/// the path goes through a string (`"abc".length`): JS property semantics
pub const F_STR_PARENT: u32 = 4;
/// the path goes through an array (getValueAt flattens; filters test "some element" instead)
pub const F_THROUGH: u32 = 8;
/// an array value contains arrays (flattened here: `flat(Infinity)` of distinct)
pub const F_NESTED: u32 = 16;
/// an object value (or an object in an array)
pub const F_OBJ: u32 = 32;
pub const F_NUM: u32 = 64;
pub const F_STRS: u32 = 128;
pub const F_BOOL: u32 = 256;
pub const F_ARR: u32 = 512;
/// the column could not be read (malformed row)
pub const F_BROKEN: u32 = 1024;

pub const UNREADABLE: u32 = F_OPAQUE | F_OMITTED | F_STR_PARENT | F_BROKEN;

#[derive(Default, Clone)]
pub struct Dict {
    pub arena: Vec<u8>,
    /// n + 1 offsets into `arena`
    pub off: Vec<u32>,
    /// dictionary id → rank in UTF-16 order
    pub rank: Vec<u32>,
    /// rank → dictionary id
    pub by_rank: Vec<u32>,
    /// (during a pass) open addressing table of ids + 1 (0: empty)
    table: Vec<u32>,
    /// `Number(s)` per id (built when a comparison with a non-string operand needs it)
    pub nums: Vec<f64>,
}

#[inline]
fn hash(b: &[u8]) -> u64 {
    // (FxHash-like over 8-byte words)
    let mut h: u64 = b.len() as u64;
    let mut i = 0;
    while i + 8 <= b.len() {
        let w = u64::from_le_bytes(b[i..i + 8].try_into().unwrap());
        h = (h.rotate_left(5) ^ w).wrapping_mul(0x517cc1b727220a95);
        i += 8;
    }
    let mut t = 0u64;
    for (j, &x) in b[i..].iter().enumerate() {
        t |= (x as u64) << (8 * j);
    }
    h = (h.rotate_left(5) ^ t).wrapping_mul(0x517cc1b727220a95);
    h ^ (h >> 29)
}

impl Dict {
    pub fn len(&self) -> usize {
        self.off.len().saturating_sub(1)
    }
    #[inline]
    pub fn get(&self, id: u32) -> &[u8] {
        &self.arena[self.off[id as usize] as usize..self.off[id as usize + 1] as usize]
    }
    pub fn intern(&mut self, s: &[u8]) -> u32 {
        if self.off.is_empty() {
            self.off.push(0);
        }
        if self.table.len() < 2 * (self.len() + 1) {
            self.grow();
        }
        let mask = self.table.len() - 1;
        let mut i = hash(s) as usize & mask;
        loop {
            let e = self.table[i];
            if e == 0 {
                let id = self.len() as u32;
                self.arena.extend_from_slice(s);
                self.off.push(self.arena.len() as u32);
                self.table[i] = id + 1;
                return id;
            }
            if self.get(e - 1) == s {
                return e - 1;
            }
            i = (i + 1) & mask;
        }
    }
    fn grow(&mut self) {
        let cap = (2 * (self.len() + 1)).next_power_of_two().max(16) * 2;
        self.table = vec![0; cap];
        let mask = cap - 1;
        for id in 0..self.len() as u32 {
            let mut i = hash(self.get(id)) as usize & mask;
            while self.table[i] != 0 {
                i = (i + 1) & mask;
            }
            self.table[i] = id + 1;
        }
    }
    /// ranks in UTF-16 order; drops the hash table (lookups use binary search by rank)
    pub fn finish(&mut self) {
        self.table = Vec::new();
        let n = self.len();
        let mut by_rank: Vec<u32> = (0..n as u32).collect();
        by_rank.sort_unstable_by(|&a, &b| cmp_utf16(self.get(a), self.get(b)));
        let mut rank = vec![0u32; n];
        for (r, &id) in by_rank.iter().enumerate() {
            rank[id as usize] = r as u32;
        }
        self.rank = rank;
        self.by_rank = by_rank;
        self.arena.shrink_to_fit();
        self.off.shrink_to_fit();
    }
    /// the id of `s`, or Err(rank it would have: the number of smaller strings)
    pub fn find(&self, s: &[u8]) -> Result<u32, u32> {
        let (mut lo, mut hi) = (0usize, self.by_rank.len());
        while lo < hi {
            let mid = (lo + hi) / 2;
            match cmp_utf16(self.get(self.by_rank[mid]), s) {
                core::cmp::Ordering::Less => lo = mid + 1,
                core::cmp::Ordering::Greater => hi = mid,
                core::cmp::Ordering::Equal => return Ok(self.by_rank[mid]),
            }
        }
        Err(lo as u32)
    }
    pub fn ensure_nums(&mut self) {
        if self.nums.len() != self.len() {
            self.nums = (0..self.len() as u32).map(|id| crate::js::string_to_number(self.get(id))).collect();
        }
    }
}

#[derive(Default, Clone)]
pub struct Column {
    /// path segments (utf8)
    pub path: Vec<Vec<u8>>,
    pub tag: Vec<u8>,
    pub val: Vec<u32>,
    pub nums: Vec<f64>,
    pub arr_start: Vec<u32>,
    pub arr_len: Vec<u32>,
    pub el_tag: Vec<u8>,
    pub el_val: Vec<u32>,
    pub dict: Dict,
    pub flags: u32,
    /// eq/in postings: dictionary id → ascending positions (CSR), built when needed
    pub post_off: Vec<u32>,
    pub post: Vec<u32>,
    pub complete: bool,
}

/// One item of a value read by getValueAt (scalars, objects, or the start of a nested array).
#[derive(Clone, Copy)]
enum Item<'a> {
    Null,
    Bool(bool),
    Num(f64),
    Str(&'a [u8]),
    Obj,
}

/// What getValueAt returns for a row.
enum Got<'a> {
    Missing,
    One(Item<'a>),
    Arr(Vec<Item<'a>>),
}

impl Column {
    pub fn new(path: Vec<Vec<u8>>, rows: usize) -> Self {
        Column { path, tag: vec![T_MISSING; rows], val: vec![0; rows], ..Default::default() }
    }

    pub fn head(&self) -> &[u8] {
        &self.path[0]
    }

    /// Sets the value of `pos` from the value of the path's head field (`v` at `p`, the position
    /// after its header). A later row of the same node replaces the earlier one.
    pub fn set_from(&mut self, b: &[u8], pos: usize, v: Val<'_>) {
        let mut flags = 0;
        let got = match get_value_at(b, v, &self.path[1..], &mut flags) {
            Some(g) => g,
            None => {
                self.flags |= F_BROKEN;
                Got::Missing
            }
        };
        self.flags |= flags;
        match got {
            Got::Missing => {
                self.tag[pos] = T_MISSING;
            }
            Got::One(item) => {
                let (t, x) = self.item(item);
                self.tag[pos] = t;
                self.val[pos] = x;
            }
            Got::Arr(items) => {
                self.flags |= F_ARR;
                self.tag[pos] = T_ARR;
                self.val[pos] = self.arr_start.len() as u32;
                self.arr_start.push(self.el_tag.len() as u32);
                self.arr_len.push(items.len() as u32);
                for item in items {
                    let (t, x) = self.item(item);
                    self.el_tag.push(t);
                    self.el_val.push(x);
                }
            }
        }
    }

    pub fn set_missing(&mut self, pos: usize) {
        self.tag[pos] = T_MISSING;
    }

    fn item(&mut self, item: Item<'_>) -> (u8, u32) {
        match item {
            Item::Null => (T_NULL, 0),
            Item::Bool(x) => {
                self.flags |= F_BOOL;
                (if x { T_TRUE } else { T_FALSE }, 0)
            }
            Item::Num(x) => {
                self.flags |= F_NUM;
                self.nums.push(x);
                (T_NUM, self.nums.len() as u32 - 1)
            }
            Item::Str(s) => {
                self.flags |= F_STRS;
                (T_STR, self.dict.intern(s))
            }
            Item::Obj => {
                self.flags |= F_OBJ;
                (T_OBJ, 0)
            }
        }
    }

    pub fn finish(&mut self) {
        self.dict.finish();
        self.nums.shrink_to_fit();
        self.el_tag.shrink_to_fit();
        self.el_val.shrink_to_fit();
        self.arr_start.shrink_to_fit();
        self.arr_len.shrink_to_fit();
        self.complete = true;
    }

    #[inline]
    pub fn elems(&self, a: u32) -> core::ops::Range<usize> {
        let s = self.arr_start[a as usize] as usize;
        s..s + self.arr_len[a as usize] as usize
    }

    /// eq/in postings of string values (each position once per value, ascending)
    pub fn ensure_postings(&mut self) {
        if !self.post_off.is_empty() || !self.complete {
            return;
        }
        let nd = self.dict.len();
        let mut count = vec![0u32; nd + 1];
        let mut seen: Vec<u32> = vec![u32::MAX; nd];
        let n = self.tag.len();
        for pos in 0..n {
            match self.tag[pos] {
                T_STR => count[self.val[pos] as usize] += 1,
                T_ARR => {
                    for e in self.elems(self.val[pos]) {
                        if self.el_tag[e] == T_STR {
                            let id = self.el_val[e] as usize;
                            if seen[id] != pos as u32 {
                                seen[id] = pos as u32;
                                count[id] += 1;
                            }
                        }
                    }
                }
                _ => {}
            }
        }
        let mut off = vec![0u32; nd + 1];
        for i in 0..nd {
            off[i + 1] = off[i] + count[i];
        }
        let mut fill = off.clone();
        let mut post = vec![0u32; off[nd] as usize];
        seen.iter_mut().for_each(|s| *s = u32::MAX);
        for pos in 0..n {
            match self.tag[pos] {
                T_STR => {
                    let id = self.val[pos] as usize;
                    post[fill[id] as usize] = pos as u32;
                    fill[id] += 1;
                }
                T_ARR => {
                    for e in self.elems(self.val[pos]) {
                        if self.el_tag[e] == T_STR {
                            let id = self.el_val[e] as usize;
                            if seen[id] != pos as u32 {
                                seen[id] = pos as u32;
                                post[fill[id] as usize] = pos as u32;
                                fill[id] += 1;
                            }
                        }
                    }
                }
                _ => {}
            }
        }
        self.post_off = off;
        self.post = post;
    }

    pub fn postings(&self, id: u32) -> &[u32] {
        &self.post[self.post_off[id as usize] as usize..self.post_off[id as usize + 1] as usize]
    }

    pub fn bytes(&self) -> usize {
        self.tag.capacity()
            + 4 * self.val.capacity()
            + 8 * self.nums.capacity()
            + 4 * (self.arr_start.capacity() + self.arr_len.capacity())
            + self.el_tag.capacity()
            + 4 * self.el_val.capacity()
            + self.dict.arena.capacity()
            + 4 * (self.dict.off.capacity() + self.dict.rank.capacity() + self.dict.by_rank.capacity())
            + 4 * (self.post_off.capacity() + self.post.capacity())
    }
}

fn item_of<'a>(v: Val<'a>, flags: &mut u32) -> Option<Item<'a>> {
    Some(match v {
        Val::Nil => Item::Null,
        Val::Bool(x) => Item::Bool(x),
        Val::Num(x) => Item::Num(x),
        Val::Str(s) => Item::Str(s),
        Val::Map { .. } => Item::Obj,
        Val::Opaque => {
            *flags |= F_OPAQUE;
            Item::Null
        }
        Val::Arr { .. } => return None,
    })
}

/// Pushes the elements of the array value `v`, fully flattened (nested arrays set F_NESTED).
fn push_elems<'a>(b: &'a [u8], n: u32, body: usize, out: &mut Vec<Item<'a>>, flags: &mut u32, depth: u32) -> Option<()> {
    let mut p = body;
    for _ in 0..n {
        let (v, q) = head(b, p)?;
        match v {
            Val::Arr { n, body } => {
                *flags |= F_NESTED;
                if depth > 32 {
                    *flags |= F_BROKEN;
                } else {
                    push_elems(b, n, body, out, flags, depth + 1)?;
                }
            }
            _ => out.push(item_of(v, flags).unwrap()),
        }
        let _ = q;
        p = crate::msgpack::skip(b, p)?;
    }
    Some(())
}

/// query-engine.ts getValueAt(value, rest) on msgpack: `None` = malformed.
fn get_value_at<'a>(b: &'a [u8], v: Val<'a>, rest: &[Vec<u8>], flags: &mut u32) -> Option<Got<'a>> {
    let mut cur = v;
    for (i, seg) in rest.iter().enumerate() {
        match cur {
            Val::Nil => return Some(Got::Missing),
            Val::Arr { n, body } => {
                // values = current.map(c => getValueAt(c, rest)).filter(v => v !== undefined).flat()
                *flags |= F_THROUGH;
                let mut out = Vec::new();
                let mut p = body;
                for _ in 0..n {
                    let (c, _) = head(b, p)?;
                    match get_value_at(b, c, &rest[i..], flags)? {
                        Got::Missing => {}
                        Got::One(item) => out.push(item),
                        Got::Arr(items) => out.extend(items),
                    }
                    p = crate::msgpack::skip(b, p)?;
                }
                return Some(Got::Arr(out));
            }
            Val::Map { n, body } => match map_get(b, n, body, seg)? {
                Some((x, _)) => cur = x,
                None => return Some(Got::Missing),
            },
            Val::Str(_) => {
                *flags |= F_STR_PARENT;
                return Some(Got::Missing);
            }
            Val::Opaque => {
                *flags |= F_OPAQUE;
                return Some(Got::Missing);
            }
            // (numbers and booleans have no such own property)
            Val::Num(_) | Val::Bool(_) => return Some(Got::Missing),
        }
    }
    Some(match cur {
        Val::Arr { n, body } => {
            let mut out = Vec::with_capacity(n as usize);
            push_elems(b, n, body, &mut out, flags, 0)?;
            Got::Arr(out)
        }
        _ => Got::One(item_of(cur, flags).unwrap()),
    })
}
