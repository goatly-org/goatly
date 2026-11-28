//! lg-runtime: the loader/boundary probe crate of the spike and the shared-memory feasibility gate.
//!
//! Built twice (see README.md):
//! - private: wasm32-unknown-unknown, the standard ABI of `lg_abi::export_abi!()`;
//! - shared:  wasm32-wasip1-threads (`cfg(target_os = "wasi")`; `target_feature = "atomics"` is
//!   not a stable cfg), imported shared memory. The ABI
//!   exports are defined here instead, with *per-thread* scratch regions (thread-locals), since one
//!   linear memory is used by several instances (one per thread).
//!
//! Natively (cargo test) the same code runs with std threads standing in for worker threads.

// private build: the standard ABI
#[cfg(all(target_arch = "wasm32", not(target_os = "wasi")))]
lg_abi::export_abi!();

pub mod probe;
#[cfg(any(not(target_arch = "wasm32"), target_os = "wasi"))]
pub mod snapshot;

use probe::{packed_strings, packed_strings_columnar, ProbeTable};
use std::sync::Mutex;

// ---- the ABI for the shared build (and natively, for the tests) --------------------------------
#[cfg(any(not(target_arch = "wasm32"), target_os = "wasi"))]
mod threaded_abi {
    use std::cell::Cell;

    #[global_allocator]
    static LG_ALLOC: lg_abi::CountingAlloc = lg_abi::CountingAlloc;

    thread_local! {
        static SCRATCH_IN: Cell<*mut u8> = const { Cell::new(core::ptr::null_mut()) };
        static SCRATCH_OUT: Cell<*mut u8> = const { Cell::new(core::ptr::null_mut()) };
    }

    fn region(c: &'static std::thread::LocalKey<Cell<*mut u8>>) -> *mut u8 {
        c.with(|c| {
            if c.get().is_null() {
                c.set(lg_abi::leak_region(lg_abi::SCRATCH_BYTES));
            }
            c.get()
        })
    }

    /// this thread's input region (1 MiB; one per thread in the shared build)
    #[no_mangle]
    pub extern "C" fn lg_scratch_in() -> u32 {
        region(&SCRATCH_IN) as usize as u32
    }
    /// this thread's output region (1 MiB)
    #[no_mangle]
    pub extern "C" fn lg_scratch_out() -> u32 {
        region(&SCRATCH_OUT) as usize as u32
    }
    /// frees this thread's scratch regions (shared build: call before a worker exits, or its
    /// 2 MiB stay allocated in the shared heap; the next lg_scratch_* call allocates them again)
    #[no_mangle]
    pub extern "C" fn lg_thread_release() {
        for c in [&SCRATCH_IN, &SCRATCH_OUT] {
            c.with(|c| {
                let p = c.replace(core::ptr::null_mut());
                if !p.is_null() {
                    // SAFETY: p is the leaked Box<[u8]> of leak_region(SCRATCH_BYTES).
                    drop(unsafe {
                        Box::from_raw(core::ptr::slice_from_raw_parts_mut(p, lg_abi::SCRATCH_BYTES))
                    });
                }
            })
        }
        crate::release_thread_buffers();
    }
    pub(crate) fn scratch_in() -> *mut u8 {
        region(&SCRATCH_IN)
    }
    pub(crate) fn scratch_out() -> *mut u8 {
        region(&SCRATCH_OUT)
    }

    #[no_mangle]
    pub extern "C" fn lg_alloc(len: u32) -> u32 {
        let layout = std::alloc::Layout::from_size_align(len.max(1) as usize, 8).unwrap();
        // SAFETY: non-zero size layout; the caller frees with the same len.
        unsafe { std::alloc::alloc(layout) as usize as u32 }
    }
    #[no_mangle]
    pub extern "C" fn lg_free(ptr: u32, len: u32) {
        let layout = std::alloc::Layout::from_size_align(len.max(1) as usize, 8).unwrap();
        // SAFETY: ptr came from lg_alloc(len).
        unsafe { std::alloc::dealloc(ptr as usize as *mut u8, layout) }
    }
    #[no_mangle]
    pub extern "C" fn lg_bytes_in_use() -> f64 {
        lg_abi::bytes_in_use()
    }
    #[no_mangle]
    pub extern "C" fn lg_bytes_committed() -> f64 {
        lg_abi::bytes_committed()
    }
}
#[cfg(any(not(target_arch = "wasm32"), target_os = "wasi"))]
pub use threaded_abi::*;

#[cfg(all(target_arch = "wasm32", not(target_os = "wasi")))]
fn scratch_in() -> *mut u8 {
    lg_scratch_in() as usize as *mut u8
}
#[cfg(all(target_arch = "wasm32", not(target_os = "wasi")))]
fn scratch_out() -> *mut u8 {
    lg_scratch_out() as usize as *mut u8
}

fn scratch_in_slice() -> &'static [u8] {
    // SAFETY: a leaked 1 MiB region of this thread, written by JS before the call.
    unsafe { core::slice::from_raw_parts(scratch_in(), lg_abi::SCRATCH_BYTES) }
}
fn scratch_out_slice() -> &'static mut [u8] {
    // SAFETY: as above; only this thread's export calls write it, one at a time.
    unsafe { core::slice::from_raw_parts_mut(scratch_out(), lg_abi::SCRATCH_BYTES) }
}

// ---- panics -------------------------------------------------------------------------------------
#[cfg(target_arch = "wasm32")]
#[link(wasm_import_module = "env")]
extern "C" {
    fn host_panic(ptr: u32, len: u32);
}

/// installs a panic hook that reports the message through the `env.host_panic` import (then the
/// module aborts: panic = "abort"). Call once per instance.
#[no_mangle]
pub extern "C" fn lg_runtime_init() {
    #[cfg(target_arch = "wasm32")]
    std::panic::set_hook(Box::new(|info| {
        let msg = info.to_string();
        // SAFETY: a host import taking a (ptr, len) of this memory.
        unsafe { host_panic(msg.as_ptr() as usize as u32, msg.len() as u32) }
    }));
}

/// panics on purpose (tests the host_panic path)
#[no_mangle]
pub extern "C" fn lg_runtime_panic_test() {
    panic!("lg-runtime panic test");
}

// ---- the probe table ----------------------------------------------------------------------------
/// The one table of this instance (private build) or of the shared memory (shared build).
///
/// Contract (shared build): it is written only by the thread that owns it (the main thread,
/// `probe_reset` / `probe_hash_insert`) *before* it hands the table to readers through a
/// happens-before edge (a `seal`, or a JS `Atomics.store`/`postMessage` after the inserts).
/// Readers never write. This is the sealed-generation discipline without paying a lock per lookup.
struct ProbeCell(core::cell::UnsafeCell<Option<ProbeTable>>);
// SAFETY: see the contract above (single writer before publication, read-only afterwards).
unsafe impl Sync for ProbeCell {}
static PROBE: ProbeCell = ProbeCell(core::cell::UnsafeCell::new(None));

fn probe() -> &'static Option<ProbeTable> {
    // SAFETY: read-only access under the contract of ProbeCell.
    unsafe { &*PROBE.0.get() }
}
#[allow(clippy::mut_from_ref)]
fn probe_mut() -> &'static mut ProbeTable {
    // SAFETY: the owning thread only, before publication (ProbeCell contract).
    unsafe { (*PROBE.0.get()).get_or_insert_with(|| ProbeTable::with_capacity(0)) }
}

/// drops the table and starts an empty one sized for `capacity` ids
#[no_mangle]
pub extern "C" fn probe_reset(capacity: u32) {
    // SAFETY: ProbeCell contract (owning thread).
    unsafe {
        // (drop the old table FIRST: `= Some(new)` builds the new one while the old is alive, a 2x
        // peak that the linear memory keeps committed forever – review fix)
        *PROBE.0.get() = None;
        *PROBE.0.get() = Some(ProbeTable::with_capacity(capacity as usize))
    }
}

/// inserts the `n` ids packed in scratch_in (`[u32 count]([u32 len][bytes])*`); returns the table
/// size afterwards
#[no_mangle]
pub extern "C" fn probe_hash_insert(n: u32) -> u32 {
    let t = probe_mut();
    for id in packed_strings(scratch_in_slice(), n as usize) {
        t.insert(id);
    }
    t.len() as u32
}

/// as `probe_hash_insert`, for the columnar format `[u32 count][u32 len]*count [bytes...]`
#[no_mangle]
pub extern "C" fn probe_hash_insert_cols(n: u32) -> u32 {
    let t = probe_mut();
    for id in packed_strings_columnar(scratch_in_slice(), n as usize) {
        t.insert(id);
    }
    t.len() as u32
}

/// the ordinal of the id at ptr..ptr+len, or -1
#[no_mangle]
pub extern "C" fn probe_lookup(ptr: u32, len: u32) -> f64 {
    match probe() {
        // SAFETY: JS wrote len bytes at ptr (scratch or lg_alloc).
        Some(t) => t.lookup(unsafe { lg_abi::slice(ptr, len) }) as f64,
        None => -1.0,
    }
}

/// looks up the `count` ids packed in scratch_in; writes one f64 per id (ordinal or -1) to
/// scratch_out; returns the number of ids found
#[no_mangle]
pub extern "C" fn lookup_batch(count: u32) -> u32 {
    let count = (count as usize).min(lg_abi::SCRATCH_BYTES / 8);
    let out = scratch_out_slice();
    let Some(t) = probe() else { return 0 };
    let mut found = 0;
    for (i, id) in packed_strings(scratch_in_slice(), count).enumerate() {
        let o = t.lookup(id);
        found += (o >= 0) as u32;
        out[i * 8..i * 8 + 8].copy_from_slice(&(o as f64).to_le_bytes());
    }
    found
}

/// as `lookup_batch`, for the columnar format `[u32 count][u32 len]*count [bytes...]`
#[no_mangle]
pub extern "C" fn lookup_batch_cols(count: u32) -> u32 {
    let count = (count as usize).min(lg_abi::SCRATCH_BYTES / 8);
    let out = scratch_out_slice();
    let Some(t) = probe() else { return 0 };
    let mut found = 0;
    for (i, id) in packed_strings_columnar(scratch_in_slice(), count).enumerate() {
        let o = t.lookup(id);
        found += (o >= 0) as u32;
        out[i * 8..i * 8 + 8].copy_from_slice(&(o as f64).to_le_bytes());
    }
    found
}

/// the probe table's bytes (capacity)
#[no_mangle]
pub extern "C" fn probe_bytes() -> f64 {
    probe().as_ref().map_or(0, |t| t.heap_bytes()) as f64
}

// ---- ordinal lists --------------------------------------------------------------------------------
thread_local! {
    /// this thread's result buffer (per thread: several instances share the memory in shared
    /// mode). A raw pointer to a leaked Vec, NOT a `RefCell<Vec>`: a thread-local with a destructor
    /// registers a TLS dtor on first use, and on wasm32-wasip1-threads (instances driven from JS,
    /// no pthread runtime) the first `RefCell<Vec>` version hung the calling thread in our test –
    /// see README caveats. Thread-locals here hold only `Cell`s of plain values.
    static ORDS: core::cell::Cell<*mut Vec<u32>> = const { core::cell::Cell::new(core::ptr::null_mut()) };
}

/// a result list of `n` ordinals (the table's ordinals in reverse insertion order – standing in
/// for a query result): writes `[u32 ptr, u32 len]` to scratch_out and returns ptr. The buffer is
/// reused by the next call (JS reads it as a view, or copies it, before calling again).
#[no_mangle]
pub extern "C" fn slice_ordinals(n: u32) -> u32 {
    slice_ordinals_impl(n) as u32
}

/// frees this thread's result buffer (see lg_thread_release)
#[allow(dead_code)]
pub(crate) fn release_thread_buffers() {
    ORDS.with(|c| {
        let p = c.replace(core::ptr::null_mut());
        if !p.is_null() {
            // SAFETY: the Box leaked by slice_ordinals_impl.
            drop(unsafe { Box::from_raw(p) });
        }
    });
    #[cfg(any(not(target_arch = "wasm32"), target_os = "wasi"))]
    snapshot::release_slot();
}

/// as `slice_ordinals`, returning the native pointer (tests)
pub(crate) fn slice_ordinals_impl(n: u32) -> usize {
    let total = probe().as_ref().map_or(0, |t| t.len()) as u32;
    let n = n.min(total);
    let ptr = ORDS.with(|c| {
        if c.get().is_null() {
            c.set(Box::leak(Box::new(Vec::new())));
        }
        // SAFETY: this thread's leaked Vec; no other reference to it exists during this call.
        let v = unsafe { &mut *c.get() };
        v.clear();
        v.extend((0..n).map(|i| total - 1 - i));
        v.as_ptr() as usize
    });
    let out = scratch_out_slice();
    lg_abi::wr_u32(out, 0, ptr as u32);
    lg_abi::wr_u32(out, 4, n);
    ptr
}

// ---- memory growth --------------------------------------------------------------------------------
static REGIONS: Mutex<Vec<Box<[u8]>>> = Mutex::new(Vec::new());

/// allocates `pages` × 64 KiB through the allocator (growing the memory), fills it with
/// `(i * 31 + 7) & 0xff` and keeps it; writes `[u32 ptr, u32 len]` to scratch_out; returns ptr
#[no_mangle]
pub extern "C" fn grow_test(pages: u32) -> u32 {
    grow_test_impl(pages).as_ptr() as usize as u32
}

/// as `grow_test`, returning the region (tests)
pub(crate) fn grow_test_impl(pages: u32) -> &'static [u8] {
    let len = pages as usize * 65536;
    let mut b = vec![0u8; len].into_boxed_slice();
    for (i, x) in b.iter_mut().enumerate() {
        *x = (i.wrapping_mul(31).wrapping_add(7) & 0xff) as u8;
    }
    let ptr = b.as_ptr();
    REGIONS.lock().unwrap().push(b);
    let out = scratch_out_slice();
    lg_abi::wr_u32(out, 0, ptr as usize as u32);
    lg_abi::wr_u32(out, 4, len as u32);
    // SAFETY: the Box is kept in REGIONS until grow_free (the tests don't hold it across that).
    unsafe { core::slice::from_raw_parts(ptr, len) }
}

/// frees every region of `grow_test` (the memory itself never shrinks)
#[no_mangle]
pub extern "C" fn grow_free() {
    REGIONS.lock().unwrap().clear();
}

/// sum of the bytes at ptr..ptr+len (touches every page; used to fault a region in)
#[no_mangle]
pub extern "C" fn region_sum(ptr: u32, len: u32) -> f64 {
    // SAFETY: a live region of this memory.
    sum_bytes(unsafe { lg_abi::slice(ptr, len) })
}

pub(crate) fn sum_bytes(s: &[u8]) -> f64 {
    s.chunks(4096).map(|c| c.iter().map(|&b| b as u64).sum::<u64>()).sum::<u64>() as f64
}

/// the number of bytes at ptr..ptr+len that differ from the grow_test pattern
#[no_mangle]
pub extern "C" fn region_check(ptr: u32, len: u32) -> u32 {
    // SAFETY: a live region of this memory.
    check_pattern(unsafe { lg_abi::slice(ptr, len) })
}

pub(crate) fn check_pattern(s: &[u8]) -> u32 {
    s.iter()
        .enumerate()
        .filter(|&(i, &b)| b != (i.wrapping_mul(31).wrapping_add(7) & 0xff) as u8)
        .count() as u32
}

/// does nothing (the cost of one crossing)
#[no_mangle]
pub extern "C" fn lg_nop() -> u32 {
    0
}

// ---- allocator stress -----------------------------------------------------------------------------
/// `n` allocations of pseudo-random sizes (8 B .. 4 KiB) with a ring of 64 live blocks: each block
/// is filled with `tag` and verified before it is freed. Returns the number of corrupted blocks.
#[no_mangle]
pub extern "C" fn alloc_stress(n: u32, seed: u32, tag: u32) -> u32 {
    let tag = tag as u8;
    let mut x = seed.max(1);
    let mut rnd = move || {
        x ^= x << 13;
        x ^= x >> 17;
        x ^= x << 5;
        x
    };
    let mut ring: Vec<Option<Vec<u8>>> = (0..64).map(|_| None).collect();
    let mut bad = 0;
    for i in 0..n as usize {
        let slot = &mut ring[i & 63];
        if let Some(b) = slot.take() {
            bad += b.iter().any(|&v| v != tag) as u32;
        }
        let len = 8 + (rnd() as usize % 4089);
        *slot = Some(vec![tag; len]);
    }
    for b in ring.into_iter().flatten() {
        bad += b.iter().any(|&v| v != tag) as u32;
    }
    bad
}

// ---- sealed generations (shared build and native only) -------------------------------------------
#[cfg(any(not(target_arch = "wasm32"), target_os = "wasi"))]
mod seal_abi {
    use crate::snapshot as s;
    #[no_mangle]
    pub extern "C" fn kv_reset(n: u32) {
        s::kv_reset(n as usize)
    }
    #[no_mangle]
    pub extern "C" fn kv_put(key: u32, val: u32) {
        s::kv_put(key as usize, val)
    }
    #[no_mangle]
    pub extern "C" fn kv_fill(gen: u32, mul: u32) {
        s::kv_fill(gen, mul)
    }
    /// publishes the staging table as generation `gen`; returns the retired snapshots freed
    #[no_mangle]
    pub extern "C" fn seal(gen: u32) -> u32 {
        s::seal(gen)
    }
    #[no_mangle]
    pub extern "C" fn sealed_gen() -> u32 {
        s::sealed_gen()
    }
    #[no_mangle]
    pub extern "C" fn pin() -> u32 {
        s::pin()
    }
    #[no_mangle]
    pub extern "C" fn unpin() {
        s::unpin()
    }
    #[no_mangle]
    pub extern "C" fn pinned_gen() -> u32 {
        s::pinned_gen()
    }
    #[no_mangle]
    pub extern "C" fn kv_get(key: u32) -> u32 {
        s::kv_get(key as usize)
    }
    #[no_mangle]
    pub extern "C" fn kv_check(gen: u32, mul: u32) -> u32 {
        s::kv_check(gen, mul)
    }
    #[no_mangle]
    pub extern "C" fn retired_count() -> u32 {
        s::retired_count()
    }
}

#[cfg(test)]
mod tests;
