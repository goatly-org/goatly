//! Raw extern "C" exports (wasm32-unknown-unknown). Inputs arrive in `lg_scratch_in` (or an
//! `lg_alloc` buffer the caller names by ptr/len), results go to `lg_scratch_out`. All functions
//! are synchronous and allocation-free after the first namespace registration, so JS views stay
//! valid across calls except after `hash_ns_*` (which may grow the namespace table).
//!
//! Safety: every `ptr,len` pair names memory JS wrote into this instance (scratch or lg_alloc);
//! the batch readers bounds-check against the 1 MiB scratch region.

use crate::{create_node_id, murmur2, partition_hash_utf16, sha1, uuid_text, uuidv5_bytes, xxh3, Namespace};
use crate::{lg_scratch_in, lg_scratch_out};
use lg_abi::{rd_u32, slice, slice_mut, wr_u32, SCRATCH_BYTES};

static mut NAMESPACES: Vec<Namespace> = Vec::new();

#[inline(always)]
fn out() -> &'static mut [u8] {
    // SAFETY: the out region is a leaked 1 MiB box; single-threaded instance.
    unsafe { slice_mut(lg_scratch_out(), SCRATCH_BYTES as u32) }
}
#[inline(always)]
fn input() -> &'static [u8] {
    // SAFETY: as `out` (the in region is written only by JS between calls).
    unsafe { slice(lg_scratch_in(), SCRATCH_BYTES as u32) }
}
#[inline(always)]
fn ns(slot: u32) -> &'static Namespace {
    // SAFETY: single-threaded; the Vec is only pushed to by hash_ns_*, never while borrowed.
    unsafe { &(&*core::ptr::addr_of!(NAMESPACES))[slot as usize] }
}
fn push_ns(n: Namespace) -> u32 {
    // SAFETY: single-threaded instance, no outstanding borrows during an export call.
    unsafe {
        let v = &mut *core::ptr::addr_of_mut!(NAMESPACES);
        v.push(n);
        (v.len() - 1) as u32
    }
}

/// Registers a `createNodeId` namespace string (utf8 at ptr,len); returns its slot.
#[no_mangle]
pub extern "C" fn hash_ns_name(ptr: u32, len: u32) -> u32 {
    push_ns(Namespace::gatsby(unsafe { slice(ptr, len) }))
}

/// Registers a raw 16-byte namespace (for `uuidv5(name, namespaceUuid)`); returns its slot.
#[no_mangle]
pub extern "C" fn hash_ns_uuid(ptr: u32) -> u32 {
    let mut b = [0u8; 16];
    b.copy_from_slice(unsafe { slice(ptr, 16) });
    push_ns(Namespace::raw(b))
}

/// createNodeId(name, slot) of the utf8 name at ptr,len: writes 36 bytes to scratch_out[0..36].
#[no_mangle]
pub extern "C" fn hash_create_node_id(slot: u32, ptr: u32, len: u32) {
    let id = create_node_id(unsafe { slice(ptr, len) }, ns(slot));
    out()[..36].copy_from_slice(&id);
}

/// Plain uuidv5 (no Gatsby empty-id special case) of ptr,len in slot: 36 bytes to scratch_out.
#[no_mangle]
pub extern "C" fn hash_uuidv5(slot: u32, ptr: u32, len: u32) {
    let b = uuidv5_bytes(unsafe { slice(ptr, len) }, &ns(slot).bytes);
    uuid_text(&b, &mut out()[..36]);
}

/// Walks `[u32 count]([u32 len][bytes])*` in scratch_in (lg-abi encodeStrings), calling f(i, item).
fn each_string(mut f: impl FnMut(usize, &[u8])) -> u32 {
    let inp = input();
    let count = rd_u32(inp, 0) as usize;
    let mut off = 4;
    for i in 0..count {
        let len = rd_u32(inp, off) as usize;
        off += 4;
        f(i, &inp[off..off + len]);
        off += len;
    }
    count as u32
}

/// createNodeId of every name packed in scratch_in, all in namespace `slot`: 36 bytes each,
/// contiguous, to scratch_out. Returns the count (max 29,127 per call: 1 MiB / 36).
#[no_mangle]
pub extern "C" fn hash_create_node_id_batch(slot: u32) -> u32 {
    let n = ns(slot);
    let o = out();
    each_string(|i, s| o[36 * i..36 * i + 36].copy_from_slice(&create_node_id(s, n)))
}

/// partitionHash over `units` UTF-16 code units at ptr (parts joined by a 0 unit).
#[no_mangle]
pub extern "C" fn hash_partition_utf16(ptr: u32, units: u32) -> u32 {
    // SAFETY: ptr is 2-aligned (JS writes through a Uint16Array view).
    let u = unsafe { core::slice::from_raw_parts(ptr as usize as *const u16, units as usize) };
    partition_hash_utf16(u)
}

/// partitionHash of many keys: scratch_in = [u32 count]([u32 units][u16 * units, padded to 4 B])*;
/// u32 per key to scratch_out. Returns the count.
#[no_mangle]
pub extern "C" fn hash_partition_batch() -> u32 {
    let base = lg_scratch_in() as usize;
    let inp = input();
    let o = out();
    let count = rd_u32(inp, 0) as usize;
    let mut off = 4;
    for i in 0..count {
        let units = rd_u32(inp, off) as usize;
        off += 4;
        // SAFETY: off is 4-aligned inside scratch_in and units*2 bytes were written by JS.
        let u = unsafe { core::slice::from_raw_parts((base + off) as *const u16, units) };
        wr_u32(o, 4 * i, partition_hash_utf16(u));
        off += (units * 2 + 3) & !3;
    }
    count as u32
}

/// Gatsby's murmurhash over latin1-masked bytes at ptr,len.
#[no_mangle]
pub extern "C" fn hash_murmur2(ptr: u32, len: u32, seed: u32) -> u32 {
    murmur2(unsafe { slice(ptr, len) }, seed)
}

/// XXH3-64 of ptr,len: u64 LE to scratch_out[0..8] and 16 hex chars to scratch_out[8..24].
#[no_mangle]
pub extern "C" fn hash_xxh3_64(ptr: u32, len: u32) {
    let h = xxh3::xxh3_64(unsafe { slice(ptr, len) });
    let o = out();
    o[..8].copy_from_slice(&h.to_le_bytes());
    o[8..24].copy_from_slice(&xxh3::hex64(h));
}

/// XXH3-128 of ptr,len: low64, high64 LE to scratch_out[0..16], 32 hex chars to [16..48].
#[no_mangle]
pub extern "C" fn hash_xxh3_128(ptr: u32, len: u32) {
    let h = xxh3::xxh3_128(unsafe { slice(ptr, len) });
    let o = out();
    o[..8].copy_from_slice(&h.0.to_le_bytes());
    o[8..16].copy_from_slice(&h.1.to_le_bytes());
    o[16..48].copy_from_slice(&xxh3::hex128(h));
}

/// XXH3-64 of every string packed in scratch_in: u64 LE each to scratch_out. Returns the count.
#[no_mangle]
pub extern "C" fn hash_xxh3_64_batch() -> u32 {
    let o = out();
    each_string(|i, s| o[8 * i..8 * i + 8].copy_from_slice(&xxh3::xxh3_64(s).to_le_bytes()))
}

/// `hashString` (first 16 hex chars of SHA-1) of ptr,len to scratch_out[0..16]. Comparison only.
#[no_mangle]
pub extern "C" fn hash_sha1_16hex(ptr: u32, len: u32) {
    out()[..16].copy_from_slice(&sha1::sha1_16hex(unsafe { slice(ptr, len) }));
}

/// hashString of every string packed in scratch_in: 16 hex bytes each to scratch_out.
#[no_mangle]
pub extern "C" fn hash_sha1_16hex_batch() -> u32 {
    let o = out();
    each_string(|i, s| o[16 * i..16 * i + 16].copy_from_slice(&sha1::sha1_16hex(s)))
}
