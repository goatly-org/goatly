//! Engines of several threads on one shared memory (wasm32-wasip1-threads).
//!
//! JS instantiates the module once per thread on the same `WebAssembly.Memory`, gives each
//! instance a stack and a TLS block (pages it grows the memory by) and then calls
//! `goatly_thread_init`. Everything an engine keeps is in `thread_local!`s (its TLS block) or in
//! its own heap (`alloc.rs`); statics (in the data segment) are shared by all threads: this
//! module's slot table and the shared node store (`shared.rs`).
//!
//! A thread records the memory it owns (its heap, its stack and TLS block) in a slot of the
//! table. When a thread is gone (its worker exited, or its engine was released), JS marks its slot
//! (`GONE`); the next thread that starts adopts that memory into its heap. A trapped engine's
//! slot is marked `BROKEN` and never adopted (its heap may be inconsistent).
//!
//! Natively (`cargo test`) every thread has a slot of its own and nothing is recorded.

use std::cell::Cell;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering::SeqCst};

pub const SLOTS: usize = 64;
const SPANS: usize = 256;

/// a slot's state: the generation in the high bits, the status in the low two
pub const FREE: u32 = 0;
pub const ALIVE: u32 = 1;
pub const GONE: u32 = 2;
pub const BROKEN: u32 = 3;

#[repr(C)]
pub struct Slot {
    pub state: AtomicU32,
    /// the token of the thread releasing what a gone thread of this slot held (0: none)
    cleanup: AtomicU32,
    /// the state of the gone thread whose holds were released (`shared::release_slot`)
    swept: AtomicU32,
    n: AtomicU32,
    /// (base, length) of each span of memory the thread owns
    spans: [[AtomicU32; 2]; SPANS],
}

impl Slot {
    const fn new() -> Slot {
        Slot {
            state: AtomicU32::new(FREE),
            cleanup: AtomicU32::new(0),
            swept: AtomicU32::new(0),
            n: AtomicU32::new(0),
            spans: [const { [AtomicU32::new(0), AtomicU32::new(0)] }; SPANS],
        }
    }
}

static TABLE: [Slot; SLOTS] = [const { Slot::new() }; SLOTS];

/// no slot (all taken: what the thread owns is not recorded, and not adopted when it is gone)
pub const NONE: u32 = u32::MAX;

thread_local! {
    /// this thread's slot, and its state while it is alive
    static ME: Cell<(u32, u32)> = const { Cell::new((NONE, 0)) };
}

/// this thread's slot and its state (NONE: none)
pub fn me() -> (u32, u32) {
    ME.with(|m| m.get())
}

/// This thread's token for an owner word: its slot and generation (`UNKNOWN`: it has no slot).
pub fn token() -> u32 {
    let (slot, state) = me();
    if slot == NONE {
        UNKNOWN
    } else {
        ((state >> 2) & 0xFF_FFFF) << 6 | slot
    }
}

/// the token of a thread without a slot (always taken as alive)
pub const UNKNOWN: u32 = 0x3FFF_FFFF;

/// whether the thread of a token is still alive
pub fn token_alive(token: u32) -> bool {
    if token == UNKNOWN {
        return true;
    }
    let state = TABLE[(token & 63) as usize].state.load(SeqCst);
    state & 3 == ALIVE && (state >> 2) & 0xFF_FFFF == token >> 6
}

/// whether the thread whose slot and state these are is still alive
pub fn alive(slot: u32, state: u32) -> bool {
    match TABLE.get(slot as usize) {
        Some(s) => s.state.load(SeqCst) == state,
        None => false,
    }
}

/// Records memory this thread owns (its heap grew, its stack and TLS block).
pub fn own(base: usize, len: usize) {
    let (slot, _) = me();
    let Some(s) = TABLE.get(slot as usize) else {
        return;
    };
    let i = s.n.load(SeqCst) as usize;
    if i < SPANS {
        s.spans[i][0].store(base as u32, SeqCst);
        s.spans[i][1].store(len as u32, SeqCst);
        s.n.store(i as u32 + 1, SeqCst);
    }
}

/// Takes a slot for this thread: one of a thread that is gone (its memory becomes this thread's
/// heap), else a free one. `stack`: this thread's stack and TLS block. Returns the slot (NONE:
/// none was free).
pub fn init(stack_base: usize, stack_len: usize) -> u32 {
    if me().0 != NONE {
        return me().0;
    }
    let take = |want: u32| {
        for (i, s) in TABLE.iter().enumerate() {
            let st = s.state.load(SeqCst);
            if st & 3 != want {
                continue;
            }
            let next = ((st >> 2) + 1) << 2 | ALIVE;
            if s.state.compare_exchange(st, next, SeqCst, SeqCst).is_ok() {
                return Some((i as u32, next));
            }
        }
        None
    };
    // (nothing here allocates before the slot is taken: the heap's first pages are recorded)
    let (slot, state, adopt, was_gone) = match take(GONE) {
        Some((i, state)) => (
            i,
            state,
            TABLE[i as usize].n.load(SeqCst).min(SPANS as u32),
            true,
        ),
        None => match take(FREE) {
            Some((i, state)) => {
                TABLE[i as usize].n.store(0, SeqCst);
                (i, state, 0, false)
            }
            None => return NONE,
        },
    };
    ME.with(|m| m.set((slot, state)));
    // (what the gone thread held in the shared store is released before this one holds anything)
    if was_gone {
        cleanup(slot, None, || crate::shared::release_slot(slot));
    }
    // (the spans stay recorded: they are this thread's now)
    #[cfg(target_arch = "wasm32")]
    for sp in &TABLE[slot as usize].spans[..adopt as usize] {
        let (base, len) = (sp[0].load(SeqCst) as usize, sp[1].load(SeqCst) as usize);
        // (safe: the thread that owned it is gone, nothing points into its heap)
        unsafe { crate::alloc::adopt(base, len) };
    }
    #[cfg(not(target_arch = "wasm32"))]
    let _ = adopt;
    own(stack_base, stack_len);
    slot
}

/// Slots of threads that are gone (or broken) whose holds in the shared store are not released
/// yet, with their states.
pub fn unswept() -> impl Iterator<Item = (u32, u32)> {
    TABLE.iter().enumerate().filter_map(|(i, s)| {
        let st = s.state.load(SeqCst);
        (matches!(st & 3, GONE | BROKEN) && s.swept.load(SeqCst) != st).then_some((i as u32, st))
    })
}

/// Runs `release` for a slot whose thread is gone: once per gone thread, by one thread at a time.
/// `state`: the gone thread's state (skipped when the slot changed since); None: this thread just
/// took the slot (it waits for a thread releasing it to finish).
pub fn cleanup(slot: u32, state: Option<u32>, release: impl FnOnce()) {
    let s = &TABLE[slot as usize];
    let me = token();
    loop {
        let holder = s.cleanup.load(SeqCst);
        if holder == 0 || !token_alive(holder) {
            if s.cleanup
                .compare_exchange(holder, me, SeqCst, SeqCst)
                .is_ok()
            {
                break;
            }
            continue;
        }
        if state.is_some() {
            // (another thread releases it)
            return;
        }
        std::hint::spin_loop();
    }
    let st = s.state.load(SeqCst);
    match state {
        Some(gone) if st != gone || s.swept.load(SeqCst) == gone => {}
        _ => {
            release();
            s.swept.store(state.unwrap_or(st), SeqCst);
        }
    }
    s.cleanup.store(0, SeqCst);
}

/// the address of a slot's state (JS marks a gone thread's slot there)
pub fn state_ptr(slot: u32) -> *const AtomicU32 {
    match TABLE.get(slot as usize) {
        Some(s) => &s.state,
        None => std::ptr::null(),
    }
}

// ---- pages for shared data ------------------------------------------------------------------

pub const PAGE: usize = 64 * 1024;

/// Free spans of pages (of freed shared tables): `base page << 32 | pages`, 0: an empty cell.
/// Each change is one compare-and-swap (no lock a terminated thread could leave taken): a thread
/// stopped between two of them only loses the span it held.
static FREE_SPANS: [AtomicU64; FREE_CELLS] = [const { AtomicU64::new(0) }; FREE_CELLS];
const FREE_CELLS: usize = 1024;

/// bytes in free spans
pub static FREE_BYTES: AtomicU64 = AtomicU64::new(0);

fn span_of(cell: u64) -> (usize, usize) {
    (
        ((cell >> 32) as usize) * PAGE,
        (cell as u32 as usize) * PAGE,
    )
}

/// A free span of at least `len` bytes (whole, maybe more): None when there is none.
pub fn take_free(len: usize) -> Option<(usize, usize)> {
    let pages = len.div_ceil(PAGE) as u64;
    // (the smallest that fits: large spans stay for large tables)
    loop {
        let mut best: Option<(usize, u64)> = None;
        for (i, c) in FREE_SPANS.iter().enumerate() {
            let v = c.load(SeqCst);
            if v != 0
                && (v as u32 as u64) >= pages
                && best.is_none_or(|(_, b)| (v as u32) < (b as u32))
            {
                best = Some((i, v));
            }
        }
        let (i, v) = best?;
        if FREE_SPANS[i].compare_exchange(v, 0, SeqCst, SeqCst).is_ok() {
            let (base, len) = span_of(v);
            FREE_BYTES.fetch_sub(len as u64, SeqCst);
            return Some((base, len));
        }
    }
}

/// Gives pages back (`base` and `len` whole pages): merged with free spans next to them.
pub fn give_free(base: usize, len: usize) {
    let (mut first, mut pages) = ((base / PAGE) as u64, (len / PAGE) as u64);
    // (merging: a neighbour taken out of its cell, then put back with this span)
    'merge: loop {
        for c in FREE_SPANS.iter() {
            let v = c.load(SeqCst);
            if v == 0 {
                continue;
            }
            let (b, n) = (v >> 32, v as u32 as u64);
            if (b + n == first || first + pages == b)
                && c.compare_exchange(v, 0, SeqCst, SeqCst).is_ok()
            {
                FREE_BYTES.fetch_sub(n * PAGE as u64, SeqCst);
                first = first.min(b);
                pages += n;
                continue 'merge;
            }
        }
        break;
    }
    for c in FREE_SPANS.iter() {
        if c.compare_exchange(0, first << 32 | pages, SeqCst, SeqCst)
            .is_ok()
        {
            FREE_BYTES.fetch_add(pages * PAGE as u64, SeqCst);
            return;
        }
    }
    // (every cell is taken: the span is lost)
}

/// `len` bytes of whole pages for shared data: a free span (the rest of it freed again), else new
/// pages. None: the memory can't grow.
pub fn pages(len: usize) -> Option<usize> {
    let len = len.div_ceil(PAGE) * PAGE;
    if let Some((base, got)) = take_free(len) {
        if got > len {
            give_free(base + len, got - len);
        }
        return Some(base);
    }
    grow(len)
}

#[cfg(target_arch = "wasm32")]
fn grow(len: usize) -> Option<usize> {
    let prev = core::arch::wasm32::memory_grow::<0>(len / PAGE);
    (prev != usize::MAX).then(|| prev * PAGE)
}

#[cfg(not(target_arch = "wasm32"))]
fn grow(len: usize) -> Option<usize> {
    // (natively: leaked, as pages on wasm are never given back to the system; aligned to a page)
    let v: &'static mut [u8] = Box::leak(vec![0u8; len + PAGE].into_boxed_slice());
    Some((v.as_mut_ptr() as usize).div_ceil(PAGE) * PAGE)
}

/// Small data shared by all threads that stays as long as the memory (the keys of the shared
/// store's entries): bump-allocated by each thread in pages of its own.
pub struct Arena;

thread_local! {
    static BUMP: Cell<(usize, usize)> = const { Cell::new((0, 0)) };
}

impl Arena {
    /// `len` bytes (8-aligned): None when the memory can't grow
    pub fn alloc(len: usize) -> Option<*mut u8> {
        let len = len.div_ceil(8) * 8;
        BUMP.with(|b| {
            let (mut at, mut end) = b.get();
            if end - at < len {
                let size = len.max(PAGE).div_ceil(PAGE) * PAGE;
                at = pages(size)?;
                end = at + size;
            }
            b.set((at + len, end));
            Some(at as *mut u8)
        })
    }
}
