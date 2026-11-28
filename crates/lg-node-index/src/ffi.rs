//! The raw extern "C" exports (wasm32 only). One index per instance. Inputs are packed by
//! packages/little-gatsby-wasm/src/node-index.mjs into scratch_in (or an lg_alloc buffer);
//! small results go to scratch_out as u32 slots, large ones to an output buffer the instance owns
//! (valid until the next call that produces one, or `ni_free_out`).
//!
//! All ids and digests cross as utf8 text: Rust detects canonical UUIDs / hex digests and stores
//! them binary (JS does no hex parsing).

use crate::col::ImageBuf;
use crate::hash::hash64;
use crate::index::{flag, NodeIndex, Put, NONE, NO_TYPE};
use core::cell::UnsafeCell;

struct State {
    ix: NodeIndex,
    out: Vec<u8>,
    tmp: Vec<u8>,
}

struct Global(UnsafeCell<Option<State>>);
// SAFETY: wasm32-unknown-unknown without threads: one instance runs on one thread.
unsafe impl Sync for Global {}
static STATE: Global = Global(UnsafeCell::new(None));

fn st() -> &'static mut State {
    // SAFETY: single-threaded instance, and no export re-enters another while holding this.
    unsafe {
        (*STATE.0.get()).get_or_insert_with(|| State { ix: NodeIndex::new(), out: Vec::new(), tmp: Vec::new() })
    }
}

fn scratch_in() -> &'static [u8] {
    // SAFETY: a fixed region of SCRATCH_BYTES that JS writes before the call.
    unsafe { lg_abi::slice(crate::lg_scratch_in(), lg_abi::SCRATCH_BYTES as u32) }
}
fn scratch_out() -> &'static mut [u8] {
    // SAFETY: a fixed region of SCRATCH_BYTES, only written here and read by JS after the call.
    unsafe { lg_abi::slice_mut(crate::lg_scratch_out(), lg_abi::SCRATCH_BYTES as u32) }
}
#[inline]
fn out_u32(i: usize, v: u32) {
    lg_abi::wr_u32(scratch_out(), i * 4, v)
}

struct Rd<'a> {
    b: &'a [u8],
    at: usize,
}
impl<'a> Rd<'a> {
    #[inline]
    fn u16(&mut self) -> u16 {
        let v = u16::from_le_bytes(self.b[self.at..self.at + 2].try_into().unwrap());
        self.at += 2;
        v
    }
    #[inline]
    fn u32(&mut self) -> u32 {
        let v = u32::from_le_bytes(self.b[self.at..self.at + 4].try_into().unwrap());
        self.at += 4;
        v
    }
    #[inline]
    fn bytes(&mut self, n: usize) -> &'a [u8] {
        let v = &self.b[self.at..self.at + n];
        self.at += n;
        v
    }
    /// u16 length (0xFFFF: none) + bytes
    #[inline]
    fn opt_str(&mut self) -> Option<&'a [u8]> {
        match self.u16() {
            0xffff => None,
            n => Some(self.bytes(n as usize)),
        }
    }
}

fn set_out(v: Vec<u8>) -> u32 {
    let s = st();
    s.out = v;
    s.out.as_ptr() as usize as u32
}

#[no_mangle]
pub extern "C" fn ni_reset() {
    let s = st();
    s.ix = NodeIndex::new();
    s.out = Vec::new();
}

fn name_in(len: u32) -> &'static str {
    core::str::from_utf8(&scratch_in()[..len as usize]).unwrap_or("")
}

#[no_mangle]
pub extern "C" fn ni_intern_type(len: u32) -> u32 {
    st().ix.intern_type(name_in(len)) as u32
}
#[no_mangle]
pub extern "C" fn ni_intern_owner(len: u32) -> u32 {
    st().ix.intern_owner(name_in(len)) as u32
}

/// NodeBatch (per node): u16 type, u16 owner, u16 flags (1: location, 2: fields, 4: u32 child
/// count), u16 children, u32 counter, [u32 children (flag 4)], [u32 offLo, u16 offHi, u16 seg,
/// u32 len], u16+id, u16+parent (0xFFFF none), u16+digest (0xFFFF none), children (u16+id)*,
/// [u32 len + fields JSON]. Writes the ordinals to scratch_out (u32 each).
#[no_mangle]
pub extern "C" fn ni_put_batch(count: u32) -> u32 {
    put_batch(scratch_in(), count)
}

/// a NodeBatch in an lg_alloc buffer (a node too large for scratch_in; JS frees it after)
#[no_mangle]
pub extern "C" fn ni_put_batch_at(ptr: u32, len: u32, count: u32) -> u32 {
    // SAFETY: JS packed `len` bytes at ptr (lg_alloc) and frees them after this call.
    put_batch(unsafe { lg_abi::slice(ptr, len) }, count)
}

fn put_batch(b: &[u8], count: u32) -> u32 {
    let s = st();
    let mut r = Rd { b, at: 0 };
    let mut kids: Vec<&[u8]> = Vec::new();
    for i in 0..count as usize {
        let ty = r.u16();
        let owner = r.u16();
        let fl = r.u16();
        let nk = r.u16() as u32;
        let counter = r.u32();
        // (flag 4: the child count is a u32 after the counter)
        let nk = if fl & 4 != 0 { r.u32() } else { nk };
        let loc = if fl & 1 != 0 {
            let lo = r.u32() as u64;
            let hi = r.u16() as u64;
            let seg = r.u16();
            let len = r.u32();
            Some((seg, lo | (hi << 32), len))
        } else {
            None
        };
        let n = r.u16() as usize;
        let id = r.bytes(n);
        let parent = r.opt_str().filter(|p| !p.is_empty());
        let digest = r.opt_str().filter(|d| !d.is_empty());
        kids.clear();
        for _ in 0..nk {
            let n = r.u16() as usize;
            kids.push(r.bytes(n));
        }
        let fields = if fl & 2 != 0 {
            let n = r.u32() as usize;
            Some(r.bytes(n))
        } else {
            None
        };
        let nd = crate::index::node_digest(&mut s.tmp, digest, parent, &kids, fields);
        let ord = s.ix.put(&Put { id, ty, owner, counter, loc, parent, digest, node_digest: nd });
        out_u32(i, ord);
    }
    count
}

/// 16 B per entry: u32 ord, u32 len, u32 offLo, u16 offHi, u16 seg
#[no_mangle]
pub extern "C" fn ni_set_locations(count: u32) {
    let s = st();
    let mut r = Rd { b: scratch_in(), at: 0 };
    for _ in 0..count {
        let ord = r.u32();
        let len = r.u32();
        let lo = r.u32() as u64;
        let hi = r.u16() as u64;
        let seg = r.u16();
        if (ord as usize) < s.ix.rows.len() {
            s.ix.set_location(ord, seg, lo | (hi << 32), len);
        }
    }
}

/// TouchBatch (per item): u16+id, u16+digest (0xFFFF: any digest). Writes a bitset of "exists
/// with this digest" to scratch_out; `touch`: marks those touched. Returns how many matched.
#[no_mangle]
pub extern "C" fn ni_touch_batch(count: u32, touch: u32) -> u32 {
    let s = st();
    let mut r = Rd { b: scratch_in(), at: 0 };
    let out = scratch_out();
    out[..(count as usize).div_ceil(8)].fill(0);
    let mut same = 0;
    for i in 0..count as usize {
        let n = r.u16() as usize;
        let id = r.bytes(n);
        let (digest, any) = match r.u16() {
            0xffff => (None, true),
            n => (Some(r.bytes(n as usize)), false),
        };
        if s.ix.touch(id, digest, any, touch != 0) {
            out[i >> 3] |= 1 << (i & 7);
            same += 1;
        }
    }
    same
}

/// (u16+id)* ; returns how many existed
#[no_mangle]
pub extern "C" fn ni_delete_batch(count: u32) -> u32 {
    let s = st();
    let mut r = Rd { b: scratch_in(), at: 0 };
    let mut n = 0;
    for _ in 0..count {
        let len = r.u16() as usize;
        if s.ix.delete(r.bytes(len)) {
            n += 1;
        }
    }
    n
}

#[no_mangle]
pub extern "C" fn ni_delete_ord(ord: u32) -> u32 {
    let s = st();
    ((ord as usize) < s.ix.rows.len() && s.ix.delete_ord(ord)) as u32
}

/// ordinal of the id at scratch_in (NONE: unknown)
#[no_mangle]
pub extern "C" fn ni_lookup(len: u32) -> u32 {
    st().ix.lookup(&scratch_in()[..len as usize]).unwrap_or(NONE)
}

fn write_info(ix: &NodeIndex, ord: u32, out: &mut [u8], at: usize) {
    let r = ix.row(ord);
    lg_abi::wr_u32(out, at, ord);
    lg_abi::wr_u32(out, at + 4, r.flags as u32 | ((r.ty as u32) << 16));
    lg_abi::wr_u32(out, at + 8, r.owner as u32 | ((r.seg as u32) << 16));
    lg_abi::wr_u32(out, at + 12, r.parent);
    lg_abi::wr_u32(out, at + 16, r.len);
    lg_abi::wr_u32(out, at + 20, r.off as u32);
    lg_abi::wr_u32(out, at + 24, (r.off >> 32) as u32);
}

/// Locates the id at scratch_in: 0 unknown/not a node, 1 written (location valid), 2 pending.
/// scratch_out: u32 ord, u32 flags|type<<16, u32 owner|seg<<16, u32 parent, u32 len, u32 offLo,
/// u32 offHi.
#[no_mangle]
pub extern "C" fn ni_locate(len: u32) -> u32 {
    let ix = &st().ix;
    let Some(ord) = ix.lookup(&scratch_in()[..len as usize]) else { return 0 };
    if !ix.is_live(ord) {
        return 0;
    }
    write_info(ix, ord, scratch_out(), 0);
    if ix.row(ord).flags & flag::HAS_LOC != 0 { 1 } else { 2 }
}

/// node info of an ordinal (as ni_locate); 0 when the ordinal is not a node
#[no_mangle]
pub extern "C" fn ni_info(ord: u32) -> u32 {
    let ix = &st().ix;
    if ord as usize >= ix.rows.len() || !ix.is_live(ord) {
        return 0;
    }
    write_info(ix, ord, scratch_out(), 0);
    if ix.row(ord).flags & flag::HAS_LOC != 0 { 1 } else { 2 }
}

/// (u16+id)* at scratch_in → 16 B per id at scratch_out: u32 ord (NONE: not a node), u32 len (0:
/// pending), u32 offLo, u16 offHi, u16 seg
#[no_mangle]
pub extern "C" fn ni_locate_batch(count: u32) -> u32 {
    let ix = &st().ix;
    let mut r = Rd { b: scratch_in(), at: 0 };
    let out = scratch_out();
    let mut found = 0;
    for i in 0..count as usize {
        let n = r.u16() as usize;
        let id = r.bytes(n);
        let at = i * 16;
        match ix.lookup(id).filter(|&o| ix.is_live(o)) {
            Some(o) => {
                let row = ix.row(o);
                let has = row.flags & flag::HAS_LOC != 0;
                lg_abi::wr_u32(out, at, o);
                lg_abi::wr_u32(out, at + 4, if has { row.len } else { 0 });
                lg_abi::wr_u32(out, at + 8, row.off as u32);
                lg_abi::wr_u32(out, at + 12, ((row.off >> 32) as u32 & 0xffff) | ((row.seg as u32) << 16));
                found += 1;
            }
            None => {
                lg_abi::wr_u32(out, at, NONE);
                lg_abi::wr_u32(out, at + 4, 0);
            }
        }
    }
    found
}

/// the live ordinals of a type in insertion order → out buffer (returns its ptr); count in
/// scratch_out[0]
#[no_mangle]
pub extern "C" fn ni_type_ordinals(ty: u32) -> u32 {
    let s = st();
    let mut v: Vec<u8> = Vec::with_capacity(s.ix.types.get(ty as usize).map_or(0, |t| t.live as usize) * 4);
    let mut n = 0;
    for o in s.ix.type_ordinals(ty as u16) {
        v.extend_from_slice(&o.to_le_bytes());
        n += 1;
    }
    out_u32(0, n);
    set_out(v)
}

/// ids as text: out = u32 lens[count] then the bytes; scratch_out: count, byteLen, allAscii,
/// textOffset (from the returned ptr)
fn ids_out(ix: &NodeIndex, ords: impl Iterator<Item = u32>, hint: usize) -> Vec<u8> {
    let mut lens: Vec<u8> = Vec::with_capacity(hint * 4);
    let mut text: Vec<u8> = Vec::with_capacity(hint * 36);
    let mut n = 0u32;
    for o in ords {
        let before = text.len();
        if o as usize >= ix.rows.len() {
            lens.extend_from_slice(&0u32.to_le_bytes());
        } else {
            ix.id_text(o, &mut text);
            lens.extend_from_slice(&((text.len() - before) as u32).to_le_bytes());
        }
        n += 1;
    }
    let ascii = text.is_ascii();
    let text_off = lens.len() as u32;
    let byte_len = text.len() as u32;
    lens.extend_from_slice(&text);
    out_u32(0, n);
    out_u32(1, byte_len);
    out_u32(2, ascii as u32);
    out_u32(3, text_off);
    lens
}

#[no_mangle]
pub extern "C" fn ni_ids_of_type(ty: u32) -> u32 {
    let s = st();
    let hint = s.ix.types.get(ty as usize).map_or(0, |t| t.live as usize);
    let v = ids_out(&s.ix, s.ix.type_ordinals(ty as u16), hint);
    set_out(v)
}

/// ids of `count` ordinals (u32) at `ptr` (scratch_in or an lg_alloc buffer)
#[no_mangle]
pub extern "C" fn ni_ids_of(ptr: u32, count: u32) -> u32 {
    // SAFETY: JS wrote `count` u32s at ptr.
    let b = unsafe { lg_abi::slice(ptr, count * 4) };
    let v = ids_out(&st().ix, (0..count as usize).map(|i| lg_abi::rd_u32(b, i * 4)), count as usize);
    set_out(v)
}

/// id text of an ordinal → scratch_out; returns its length (NONE: no such ordinal)
#[no_mangle]
pub extern "C" fn ni_id_of(ord: u32) -> u32 {
    let s = st();
    if ord as usize >= s.ix.rows.len() {
        return NONE;
    }
    s.tmp.clear();
    s.ix.id_text(ord, &mut s.tmp);
    scratch_out()[..s.tmp.len()].copy_from_slice(&s.tmp);
    s.tmp.len() as u32
}

/// contentDigest text of a node → scratch_out; returns its length (NONE: not a node or no digest)
#[no_mangle]
pub extern "C" fn ni_digest_of(ord: u32) -> u32 {
    let s = st();
    if ord as usize >= s.ix.rows.len() || !s.ix.is_live(ord) {
        return NONE;
    }
    s.tmp.clear();
    if !s.ix.digest_text(ord, &mut s.tmp) {
        return NONE;
    }
    scratch_out()[..s.tmp.len()].copy_from_slice(&s.tmp);
    s.tmp.len() as u32
}

/// stale nodes: `mask_len` bytes at scratch_in (1: owner index is a stateful source plugin);
/// `skip`: SitePage's type index (0xFFFF none). → out ptr of u32 ordinals, count in scratch_out[0]
#[no_mangle]
pub extern "C" fn ni_stale(mask_len: u32, skip: u32) -> u32 {
    let mask: Vec<bool> = scratch_in()[..mask_len as usize].iter().map(|&b| b != 0).collect();
    let s = st();
    let ords = s.ix.stale(&mask, if skip > 0xffff { NO_TYPE } else { skip as u16 });
    out_u32(0, ords.len() as u32);
    let mut v = Vec::with_capacity(ords.len() * 4);
    for o in ords {
        v.extend_from_slice(&o.to_le_bytes());
    }
    set_out(v)
}

#[no_mangle]
pub extern "C" fn ni_clear_touched() {
    st().ix.clear_touched()
}

#[no_mangle]
pub extern "C" fn ni_mark() -> u32 {
    st().ix.mark()
}

/// rows changed since the token → 16 B each: u32 ord, u16 type, u16 flags, u64 nodeDigest; count
/// in scratch_out[0]
#[no_mangle]
pub extern "C" fn ni_changed_since(token: u32) -> u32 {
    let s = st();
    let mut v = Vec::new();
    let mut n = 0;
    for (o, r) in s.ix.changed_since(token) {
        v.extend_from_slice(&o.to_le_bytes());
        v.extend_from_slice(&r.ty.to_le_bytes());
        v.extend_from_slice(&r.flags.to_le_bytes());
        v.extend_from_slice(&r.node_digest.to_le_bytes());
        n += 1;
    }
    out_u32(0, n);
    set_out(v)
}

#[no_mangle]
pub extern "C" fn ni_type_tick(ty: u32) -> u32 {
    st().ix.types.get(ty as usize).map_or(0, |t| t.tick)
}
#[no_mangle]
pub extern "C" fn ni_type_live(ty: u32) -> u32 {
    st().ix.types.get(ty as usize).map_or(0, |t| t.live)
}
/// getTypes() order: the type index at position `i` (NONE past the end); ni_view_count() entries
#[no_mangle]
pub extern "C" fn ni_view_type(i: u32) -> u32 {
    st().ix.view.get(i as usize).map_or(NONE, |&t| t as u32)
}
#[no_mangle]
pub extern "C" fn ni_view_count() -> u32 {
    st().ix.view.len() as u32
}
#[no_mangle]
pub extern "C" fn ni_type_count() -> u32 {
    st().ix.types.len() as u32
}
#[no_mangle]
pub extern "C" fn ni_live() -> u32 {
    st().ix.live
}
#[no_mangle]
pub extern "C" fn ni_rows() -> u32 {
    st().ix.rows.len() as u32
}
#[no_mangle]
pub extern "C" fn ni_max_counter() -> u32 {
    st().ix.max_counter
}
#[no_mangle]
pub extern "C" fn ni_generation() -> f64 {
    st().ix.generation as f64
}
#[no_mangle]
pub extern "C" fn ni_heap_bytes() -> f64 {
    st().ix.heap_bytes() as f64
}

/// name of type / owner `i` → scratch_out; returns the length (NONE: none)
#[no_mangle]
pub extern "C" fn ni_name(kind: u32, i: u32) -> u32 {
    let ix = &st().ix;
    let names = if kind == 0 { &ix.type_names } else { &ix.owner_names };
    match names.get(i as usize) {
        Some(n) => {
            scratch_out()[..n.len()].copy_from_slice(n.as_bytes());
            n.len() as u32
        }
        None => NONE,
    }
}

#[no_mangle]
pub extern "C" fn ni_owner_count() -> u32 {
    st().ix.owner_names.len() as u32
}

/// the image → out ptr; length in scratch_out[0]
#[no_mangle]
pub extern "C" fn ni_serialize_image(schema_lo: u32, schema_hi: u32) -> u32 {
    let s = st();
    let img = s.ix.serialize_image(schema_lo as u64 | ((schema_hi as u64) << 32));
    out_u32(0, img.len() as u32);
    set_out(img)
}

/// Loads the image in an lg_alloc(len) buffer, which the index takes over (also on failure: freed).
/// Returns 1 when loaded.
#[no_mangle]
pub extern "C" fn ni_load_image(ptr: u32, len: u32, verify: u32) -> u32 {
    // SAFETY: JS passes a buffer from lg_alloc(len) and does not free it.
    let buf = unsafe { ImageBuf::adopt(ptr as usize as *mut u8, len as usize) };
    st().ix.load_image(buf, verify != 0).is_ok() as u32
}

/// the changes since the last persist as a log frame → out ptr; length in scratch_out[0]
#[no_mangle]
pub extern "C" fn ni_append_log_frame() -> u32 {
    let s = st();
    let f = s.ix.append_log_frame();
    out_u32(0, f.len() as u32);
    set_out(f)
}

/// replays the frames at ptr..ptr+len (the JS caller frees the buffer); returns the bytes of the
/// valid prefix, frames applied in scratch_out[0]
#[no_mangle]
pub extern "C" fn ni_replay_frames(ptr: u32, len: u32) -> u32 {
    // SAFETY: JS wrote `len` bytes at ptr.
    let b = unsafe { lg_abi::slice(ptr, len) };
    let (n, frames) = st().ix.replay_frames(b);
    out_u32(0, frames);
    n as u32
}

#[no_mangle]
pub extern "C" fn ni_free_out() {
    st().out = Vec::new();
}

/// hash64 of bytes at scratch_in (JS-side checks of the internal hash)
#[no_mangle]
pub extern "C" fn ni_hash64(len: u32, seed: u32) -> f64 {
    (hash64(&scratch_in()[..len as usize], seed as u64) >> 11) as f64
}
