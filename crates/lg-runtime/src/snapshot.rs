//! Sealed generations: the snapshot-isolation primitive of the shared-memory mode.
//!
//! The main thread writes into a private *staging* table (here a toy `u32 -> u32` array) and
//! publishes it with `seal(gen)`: an immutable copy is built and its pointer is published with a
//! `SeqCst` swap. A worker `pin()`s the current snapshot, reads only from it, and `unpin()`s when
//! done. Writes to staging after a seal are invisible to every pinned reader until the next seal
//! *and* a re-pin. Superseded snapshots are freed by the next `seal` once no reader holds them (a
//! retired list under a mutex; the read path takes no lock).
//!
//! Reclamation uses *hazard slots* (one `AtomicPtr` per reader thread, `MAX_READERS`): a reader
//! publishes the pointer it is about to use in its slot, then re-checks that it is still CURRENT;
//! `seal` frees a retired snapshot only when no slot holds it. (Review fix: the first version
//! incremented a pin count *inside* the snapshot after loading CURRENT – a seal between that load
//! and the increment could free the snapshot, so the increment wrote into freed memory, and an
//! allocator reusing the address for the next snapshot made the re-check pass on an ABA pointer.
//! With hazard slots the reader never touches the snapshot before it is validated.)
//!
//! This is the gate's model of "persist data for the query workers" (build/index.ts) becoming
//! `seal`, and the worker's `ds.load()` (bootstrap.ts) becoming `pin`.

use std::cell::Cell;
use std::sync::atomic::{AtomicBool, AtomicPtr, AtomicU32, Ordering};
use std::sync::Mutex;

pub struct Snapshot {
    pub gen: u32,
    pub data: Box<[u32]>,
}

/// reader threads that can pin at the same time (one hazard slot each)
pub const MAX_READERS: usize = 64;
#[allow(clippy::declare_interior_mutable_const)]
const NO_HAZARD: AtomicPtr<Snapshot> = AtomicPtr::new(core::ptr::null_mut());
/// the snapshot each reader slot holds (null: none)
static HAZARD: [AtomicPtr<Snapshot>; MAX_READERS] = [NO_HAZARD; MAX_READERS];
#[allow(clippy::declare_interior_mutable_const)]
const FREE_SLOT: AtomicBool = AtomicBool::new(false);
/// claimed hazard slots
static SLOT_USED: [AtomicBool; MAX_READERS] = [FREE_SLOT; MAX_READERS];

static CURRENT: AtomicPtr<Snapshot> = AtomicPtr::new(core::ptr::null_mut());
/// the generation of CURRENT (a header word other threads can poll without pinning)
static SEALED_GEN: AtomicU32 = AtomicU32::new(0);
static RETIRED: Mutex<Vec<usize>> = Mutex::new(Vec::new());
/// the staging table: written by the sealing thread only
static STAGING: Mutex<Vec<u32>> = Mutex::new(Vec::new());

thread_local! {
    static PINNED: Cell<*const Snapshot> = const { Cell::new(core::ptr::null()) };
    /// this thread's hazard slot (usize::MAX: none claimed yet)
    static SLOT: Cell<usize> = const { Cell::new(usize::MAX) };
}

fn my_slot() -> usize {
    SLOT.with(|c| {
        if c.get() == usize::MAX {
            let i = (0..MAX_READERS)
                .find(|&i| SLOT_USED[i].compare_exchange(false, true, Ordering::AcqRel, Ordering::Relaxed).is_ok())
                .expect("lg-runtime snapshot: more than MAX_READERS reader threads");
            c.set(i);
        }
        c.get()
    })
}

/// unpins and gives this thread's hazard slot back (lg_thread_release)
pub fn release_slot() {
    unpin();
    SLOT.with(|c| {
        let i = c.replace(usize::MAX);
        if i != usize::MAX {
            SLOT_USED[i].store(false, Ordering::Release);
        }
    })
}

/// resets the staging table to `n` zeros
pub fn kv_reset(n: usize) {
    let mut s = STAGING.lock().unwrap();
    s.clear();
    s.resize(n, 0);
}

/// writes into staging (unsealed: invisible to readers)
pub fn kv_put(key: usize, val: u32) {
    let mut s = STAGING.lock().unwrap();
    if key >= s.len() {
        s.resize(key + 1, 0);
    }
    s[key] = val;
}

/// fills staging with `val(key) = gen * mul + key` (a bulk writer for the tests)
pub fn kv_fill(gen: u32, mul: u32) {
    let mut s = STAGING.lock().unwrap();
    for (k, v) in s.iter_mut().enumerate() {
        *v = gen.wrapping_mul(mul).wrapping_add(k as u32);
    }
}

/// publishes staging as generation `gen`; returns the number of retired snapshots freed
pub fn seal(gen: u32) -> u32 {
    let data = STAGING.lock().unwrap().clone().into_boxed_slice();
    let snap = Box::into_raw(Box::new(Snapshot { gen, data }));
    // (SeqCst: totally ordered with the readers' hazard store + re-check, see `pin`)
    let old = CURRENT.swap(snap, Ordering::SeqCst);
    SEALED_GEN.store(gen, Ordering::Release);
    let mut retired = RETIRED.lock().unwrap();
    if !old.is_null() {
        retired.push(old as usize);
    }
    let before = retired.len();
    retired.retain(|&p| {
        let held = HAZARD.iter().any(|h| h.load(Ordering::SeqCst) as usize == p);
        if !held {
            // SAFETY: p came from Box::into_raw, is no longer CURRENT and is in no hazard slot: a
            // reader that loaded it before the swap fails its re-check and never dereferences it.
            drop(unsafe { Box::from_raw(p as *mut Snapshot) });
        }
        held
    });
    (before - retired.len()) as u32
}

/// the last sealed generation (0: none)
pub fn sealed_gen() -> u32 {
    SEALED_GEN.load(Ordering::Acquire)
}

/// pins the current snapshot for this thread (re-pinning releases the previous one); returns its
/// generation, or 0 when nothing is sealed yet
pub fn pin() -> u32 {
    let slot = &HAZARD[my_slot()];
    loop {
        let p = CURRENT.load(Ordering::SeqCst);
        if p.is_null() {
            slot.store(core::ptr::null_mut(), Ordering::SeqCst);
            PINNED.with(|c| c.set(core::ptr::null()));
            return 0;
        }
        // publish, then validate: if CURRENT still is p, any later seal's scan sees the slot
        slot.store(p, Ordering::SeqCst);
        if CURRENT.load(Ordering::SeqCst) == p {
            PINNED.with(|c| c.set(p));
            // SAFETY: p is held in our hazard slot and was CURRENT after we published it.
            return unsafe { &*p }.gen;
        }
    }
}

pub fn unpin() {
    PINNED.with(|c| c.set(core::ptr::null()));
    SLOT.with(|c| {
        if c.get() != usize::MAX {
            HAZARD[c.get()].store(core::ptr::null_mut(), Ordering::SeqCst);
        }
    })
}

fn with_pinned<R>(f: impl FnOnce(Option<&Snapshot>) -> R) -> R {
    PINNED.with(|c| {
        let p = c.get();
        // SAFETY: a pinned snapshot is in this thread's hazard slot, so it is not freed.
        f(if p.is_null() { None } else { Some(unsafe { &*p }) })
    })
}

/// the generation this thread has pinned (0: none)
pub fn pinned_gen() -> u32 {
    with_pinned(|s| s.map_or(0, |s| s.gen))
}

/// a value of the pinned snapshot (u32::MAX: no pin or out of range)
pub fn kv_get(key: usize) -> u32 {
    with_pinned(|s| s.and_then(|s| s.data.get(key).copied()).unwrap_or(u32::MAX))
}

/// counts entries of the pinned snapshot that differ from `gen * mul + key` (u32::MAX: no pin)
pub fn kv_check(gen: u32, mul: u32) -> u32 {
    with_pinned(|s| match s {
        None => u32::MAX,
        Some(s) => s
            .data
            .iter()
            .enumerate()
            .filter(|&(k, &v)| v != gen.wrapping_mul(mul).wrapping_add(k as u32))
            .count() as u32,
    })
}

/// snapshots waiting to be freed (pinned by a reader)
pub fn retired_count() -> u32 {
    RETIRED.lock().unwrap().len() as u32
}
