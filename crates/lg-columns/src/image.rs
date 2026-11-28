//! Images of a type's column state (what a query worker loads instead of scanning the slim rows):
//!
//! ```text
//! header  := "LGIM", u32 version, u32 kind (3 = columns), u32 reserved, u64 generation,
//!            u64 checksum (of everything after the header), u64 body length
//! body    := vec(ords), vec(pos_of), u64 colCount, column*, u64 orderCount, order*
//! column  := u64 segCount, vec(u8)*, u64 flags, vec(tag) vec(val) vec(nums) vec(arr_start) vec(arr_len)
//!            vec(el_tag) vec(el_val) vec(arena) vec(off) vec(rank) vec(by_rank) vec(post_off)
//!            vec(post)
//! order   := u64 keyCount, (u64 col, u64 desc)*, u64 has, [vec(order) vec(rank)]
//! vec(T)  := u64 count, count * T (little-endian), padded to 8 bytes
//! ```
//! Only complete columns are written. Loading copies each vector out of the image (memcpy speed).

use crate::column::{Column, Dict};
use crate::engine::{Order, TypeState};

const MAGIC: &[u8; 4] = b"LGIM";
const VERSION: u32 = 1;
const KIND_COLUMNS: u32 = 3;
const HEADER: usize = 40;

#[cfg(target_endian = "big")]
compile_error!("images are little-endian");

trait Pod: Copy + Default {}
impl Pod for u8 {}
impl Pod for u32 {}
impl Pod for f64 {}

fn put<T: Pod>(o: &mut Vec<u8>, v: &[T]) {
    o.extend_from_slice(&(v.len() as u64).to_le_bytes());
    // SAFETY: T is a plain-old-data number type (u8/u32/f64) without padding; reading its bytes
    // is always valid; the target is little-endian (checked above).
    let bytes = unsafe { core::slice::from_raw_parts(v.as_ptr() as *const u8, core::mem::size_of_val(v)) };
    o.extend_from_slice(bytes);
    while o.len() % 8 != 0 {
        o.push(0);
    }
}

fn w(o: &mut Vec<u8>, v: u64) {
    o.extend_from_slice(&v.to_le_bytes());
}

struct Rd<'a> {
    b: &'a [u8],
    p: usize,
}

impl<'a> Rd<'a> {
    fn u32(&mut self) -> Option<u32> {
        let v = u32::from_le_bytes(self.b.get(self.p..self.p + 4)?.try_into().ok()?);
        self.p += 4;
        Some(v)
    }
    fn u64(&mut self) -> Option<u64> {
        let v = u64::from_le_bytes(self.b.get(self.p..self.p + 8)?.try_into().ok()?);
        self.p += 8;
        Some(v)
    }
    fn vec<T: Pod>(&mut self) -> Option<Vec<T>> {
        let n = self.u64()? as usize;
        let size = n.checked_mul(core::mem::size_of::<T>())?;
        let src = self.b.get(self.p..self.p + size)?;
        let mut v = vec![T::default(); n];
        // SAFETY: `v` has room for exactly `size` bytes, every bit pattern is a valid u8/u32/f64,
        // and the source and destination don't overlap (a fresh allocation).
        unsafe { core::ptr::copy_nonoverlapping(src.as_ptr(), v.as_mut_ptr() as *mut u8, size) };
        self.p += size;
        self.p = (self.p + 7) & !7;
        Some(v)
    }
}

fn checksum(b: &[u8]) -> u64 {
    let mut h: u64 = 0x9e3779b97f4a7c15;
    let mut chunks = b.chunks_exact(8);
    for c in &mut chunks {
        h = (h ^ u64::from_le_bytes(c.try_into().unwrap())).wrapping_mul(0x100000001b3).rotate_left(23);
    }
    for &x in chunks.remainder() {
        h = (h ^ x as u64).wrapping_mul(0x100000001b3);
    }
    h
}

pub fn serialize(t: &TypeState, generation: u64, out: &mut Vec<u8>) {
    out.clear();
    out.resize(HEADER, 0);
    put(out, &t.ords);
    put(out, &t.pos_of);
    let cols: Vec<&Column> = t.cols.iter().filter(|c| c.complete).collect();
    // (orders refer to column indexes: renumber to the complete ones)
    let index_of = |i: usize| cols.iter().position(|c| core::ptr::eq(*c, &t.cols[i]));
    w(out, cols.len() as u64);
    for c in &cols {
        w(out, c.path.len() as u64);
        for s in &c.path {
            put(out, s);
        }
        w(out, c.flags as u64);
        put(out, &c.tag);
        put(out, &c.val);
        put(out, &c.nums);
        put(out, &c.arr_start);
        put(out, &c.arr_len);
        put(out, &c.el_tag);
        put(out, &c.el_val);
        put(out, &c.dict.arena);
        put(out, &c.dict.off);
        put(out, &c.dict.rank);
        put(out, &c.dict.by_rank);
        put(out, &c.post_off);
        put(out, &c.post);
    }
    let orders: Vec<&Order> = t.orders.iter().filter(|o| o.keys.iter().all(|&(i, _)| index_of(i).is_some())).collect();
    w(out, orders.len() as u64);
    for o in orders {
        w(out, o.keys.len() as u64);
        for &(i, d) in &o.keys {
            w(out, index_of(i).unwrap() as u64);
            w(out, d as u64);
        }
        match &o.perm {
            Some((a, b)) => {
                w(out, 1);
                put(out, a);
                put(out, b);
            }
            None => w(out, 0),
        }
    }
    let body_len = (out.len() - HEADER) as u64;
    let sum = checksum(&out[HEADER..]);
    out[0..4].copy_from_slice(MAGIC);
    out[4..8].copy_from_slice(&VERSION.to_le_bytes());
    out[8..12].copy_from_slice(&KIND_COLUMNS.to_le_bytes());
    out[16..24].copy_from_slice(&generation.to_le_bytes());
    out[24..32].copy_from_slice(&sum.to_le_bytes());
    out[32..40].copy_from_slice(&body_len.to_le_bytes());
}

/// the type state and generation of an image (None: not an image of this version, or corrupt)
pub fn load(b: &[u8]) -> Option<(TypeState, u64)> {
    if b.len() < HEADER || &b[0..4] != MAGIC {
        return None;
    }
    let mut h = Rd { b, p: 4 };
    if h.u32()? != VERSION || h.u32()? != KIND_COLUMNS {
        return None;
    }
    h.p = 16;
    let generation = h.u64()?;
    let sum = h.u64()?;
    let len = h.u64()? as usize;
    let body = b.get(HEADER..HEADER + len)?;
    if checksum(body) != sum {
        return None;
    }
    // (offsets in the body are relative to the image start: keep `b`, start after the header)
    let mut r = Rd { b: &b[..HEADER + len], p: HEADER };
    let ords = r.vec::<u32>()?;
    let pos_of = r.vec::<u32>()?;
    let ncols = r.u64()?;
    let mut cols = Vec::with_capacity(ncols as usize);
    for _ in 0..ncols {
        let nseg = r.u64()?;
        let mut path = Vec::new();
        for _ in 0..nseg {
            path.push(r.vec::<u8>()?);
        }
        let flags = r.u64()? as u32;
        let mut c = Column { path, flags, complete: true, ..Default::default() };
        c.tag = r.vec()?;
        c.val = r.vec()?;
        c.nums = r.vec()?;
        c.arr_start = r.vec()?;
        c.arr_len = r.vec()?;
        c.el_tag = r.vec()?;
        c.el_val = r.vec()?;
        let mut d = Dict::default();
        d.arena = r.vec()?;
        d.off = r.vec()?;
        d.rank = r.vec()?;
        d.by_rank = r.vec()?;
        c.dict = d;
        c.post_off = r.vec()?;
        c.post = r.vec()?;
        if c.tag.len() != ords.len() {
            return None;
        }
        cols.push(c);
    }
    let norders = r.u64()?;
    let mut orders = Vec::new();
    for _ in 0..norders {
        let nk = r.u64()?;
        let mut keys = Vec::new();
        for _ in 0..nk {
            let i = r.u64()? as usize;
            let d = r.u64()? != 0;
            if i >= cols.len() {
                return None;
            }
            keys.push((i, d));
        }
        let perm = if r.u64()? == 1 {
            Some((r.vec()?, r.vec()?))
        } else {
            None
        };
        orders.push(Order { keys, perm });
    }
    let mut t = TypeState { ords, pos_of, ..Default::default() };
    t.cols = cols;
    t.orders = orders;
    Some((t, generation))
}
