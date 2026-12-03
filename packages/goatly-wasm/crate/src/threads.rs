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
use std::sync::atomic::{AtomicU32, Ordering::SeqCst};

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
    n: AtomicU32,
    /// (base, length) of each span of memory the thread owns
    spans: [[AtomicU32; 2]; SPANS],
}

impl Slot {
    const fn new() -> Slot {
        Slot {
            state: AtomicU32::new(FREE),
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
    let (slot, state, adopt) = match take(GONE) {
        Some((i, state)) => (i, state, TABLE[i as usize].n.load(SeqCst).min(SPANS as u32)),
        None => match take(FREE) {
            Some((i, state)) => {
                TABLE[i as usize].n.store(0, SeqCst);
                (i, state, 0)
            }
            None => return NONE,
        },
    };
    ME.with(|m| m.set((slot, state)));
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

/// the address of a slot's state (JS marks a gone thread's slot there)
pub fn state_ptr(slot: u32) -> *const AtomicU32 {
    match TABLE.get(slot as usize) {
        Some(s) => &s.state,
        None => std::ptr::null(),
    }
}

/// Pages of memory taken for data every thread reads (the shared node store): never freed, by
/// no thread's heap. Each thread bump-allocates in pages of its own.
pub struct Arena;

/// bytes of memory taken for shared data, by all threads
pub static ARENA_BYTES: AtomicU32 = AtomicU32::new(0);

thread_local! {
    static BUMP: Cell<(usize, usize)> = const { Cell::new((0, 0)) };
}

impl Arena {
    /// `len` bytes (8-aligned) that stay as long as the memory: None when it can't grow
    pub fn alloc(len: usize) -> Option<*mut u8> {
        let len = len.div_ceil(8) * 8;
        BUMP.with(|b| {
            let (mut at, mut end) = b.get();
            if end - at < len {
                let (base, size) = grow(len.max(1 << 20))?;
                at = base;
                end = base + size;
            }
            b.set((at + len, end));
            Some(at as *mut u8)
        })
    }

    /// a copy of `bytes` in the arena
    pub fn copy(bytes: &[u8]) -> Option<&'static [u8]> {
        if bytes.is_empty() {
            return Some(&[]);
        }
        let p = Arena::alloc(bytes.len())?;
        unsafe {
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), p, bytes.len());
            Some(std::slice::from_raw_parts(p, bytes.len()))
        }
    }
}

#[cfg(target_arch = "wasm32")]
fn grow(len: usize) -> Option<(usize, usize)> {
    const PAGE: usize = 64 * 1024;
    let pages = len.div_ceil(PAGE);
    let prev = core::arch::wasm32::memory_grow::<0>(pages);
    if prev == usize::MAX {
        return None;
    }
    ARENA_BYTES.fetch_add((pages * PAGE) as u32, SeqCst);
    Some((prev * PAGE, pages * PAGE))
}

#[cfg(not(target_arch = "wasm32"))]
fn grow(len: usize) -> Option<(usize, usize)> {
    // (natively: leaked, as on wasm)
    let v: &'static mut [u64] = Box::leak(vec![0u64; len.div_ceil(8)].into_boxed_slice());
    ARENA_BYTES.fetch_add(len as u32, SeqCst);
    Some((v.as_mut_ptr() as usize, v.len() * 8))
}
