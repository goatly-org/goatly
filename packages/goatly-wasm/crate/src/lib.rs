//! goatly-engine: goatly's GraphQL engine in WASM (see ../README.md and
//! docs/architecture-engine.md in the repository).
//!
//! It executes every GraphQL operation of a goatly site – page, static and API queries, in builds
//! and in develop – from a schema description and documents goatly compiles (graphql-js parses
//! and validates them): field collection, goatly's own resolvers, the node query engine (filters,
//! sorts, indexes, caches), completion with graphql-js' errors and null propagation, the result
//! JSON and the query's data dependencies. Resolvers written in JS (plugins, `createResolvers`,
//! introspection) are calls into JS; a resolver's promise suspends its field until JS resumes it.
//! Nodes are loaded from goatly's datastore through JS and kept per type.
//!
//! Built as a cdylib for wasm32-unknown-unknown (../scripts/build-wasm.mjs) and natively for
//! `cargo test`.

pub mod abi;
pub mod date;
pub mod exec;
pub mod fx;
pub mod gv;
pub mod host;
pub mod json;
pub mod jsv;
pub mod lru;
pub mod msgpackr;
pub mod query;
pub mod schema;
pub mod store;
pub mod timsort;
pub mod val;

use std::alloc::{GlobalAlloc, Layout};

/// the allocator under the counting one: talc on wasm (dlmalloc grew the memory for many large
/// allocations and was slow to free them), the system's natively
#[cfg(target_arch = "wasm32")]
static INNER: talc::Talck<talc::locking::AssumeUnlockable, Grow> = talc::Talc::new(Grow {
    heap: talc::Span::empty(),
})
.lock();

/// Grows the memory in steps (a sixteenth of it, at least 1 MiB): growing it page by page,
/// as talc's WasmHandler and dlmalloc do, cost a memory.grow – a new ArrayBuffer for JS – for
/// nearly every large allocation.
#[cfg(target_arch = "wasm32")]
pub struct Grow {
    heap: talc::Span,
}

#[cfg(target_arch = "wasm32")]
unsafe impl Send for Grow {}

#[cfg(target_arch = "wasm32")]
impl talc::OomHandler for Grow {
    fn handle_oom(talc: &mut talc::Talc<Self>, layout: Layout) -> Result<(), ()> {
        const PAGE: usize = 64 * 1024;
        let required = (layout.size() + 8).max(layout.align() * 2).div_ceil(PAGE);
        let current = core::arch::wasm32::memory_size::<0>();
        let mut delta = required.max(current / 16).max(16);
        let prev = loop {
            let r = core::arch::wasm32::memory_grow::<0>(delta);
            if r != usize::MAX {
                break r;
            }
            if delta == required {
                return Err(());
            }
            delta = (delta / 2).max(required);
        };
        let base = (prev * PAGE) as *mut u8;
        let acme = base.wrapping_add(delta * PAGE);
        if let Some((prev_base, prev_acme)) = talc.oom_handler.heap.get_base_acme() {
            if prev_acme == base {
                talc.oom_handler.heap =
                    unsafe { talc.extend(talc.oom_handler.heap, talc::Span::new(prev_base, acme)) };
                return Ok(());
            }
        }
        talc.oom_handler.heap = unsafe { talc.claim(talc::Span::new(base, acme)).map_err(|_| ())? };
        Ok(())
    }
}
#[cfg(not(target_arch = "wasm32"))]
static INNER: std::alloc::System = std::alloc::System;
use std::sync::atomic::{AtomicUsize, Ordering};

/// Small blocks (at most 256 bytes, 8-aligned) in size classes of 8 bytes, carved from 64 KiB
/// pages of talc and reused through a free list per class: talc looks through the free blocks of
/// a size for one aligned to 8, and with many freed small blocks (decoded nodes coming and going,
/// `val::DECODED`) nearly every small allocation went through thousands of them. Freed small
/// blocks stay with their class.
#[cfg(target_arch = "wasm32")]
mod small {
    use super::INNER;
    use std::alloc::{GlobalAlloc, Layout};
    use std::ptr::null_mut;

    const MAX: usize = 256;
    const PAGE: usize = 64 << 10;

    static mut FREE: [*mut u8; MAX / 8 + 1] = [null_mut(); MAX / 8 + 1];
    static mut BUMP: *mut u8 = null_mut();
    static mut END: *mut u8 = null_mut();

    /// the class of a layout (None: talc's)
    #[inline]
    pub fn class(l: &Layout) -> Option<usize> {
        (l.size() <= MAX && l.align() <= 8).then(|| l.size().max(1).div_ceil(8))
    }

    #[inline]
    pub unsafe fn alloc(c: usize) -> *mut u8 {
        let head = FREE[c];
        if !head.is_null() {
            FREE[c] = *(head as *mut *mut u8);
            return head;
        }
        let size = c * 8;
        if BUMP.is_null() || (END as usize) - (BUMP as usize) < size {
            let p = INNER.alloc(Layout::from_size_align_unchecked(PAGE, 8));
            if p.is_null() {
                return p;
            }
            BUMP = p;
            END = p.add(PAGE);
        }
        let p = BUMP;
        BUMP = BUMP.add(size);
        p
    }

    #[inline]
    pub unsafe fn free(p: *mut u8, c: usize) {
        *(p as *mut *mut u8) = FREE[c];
        FREE[c] = p;
    }
}

#[inline]
unsafe fn raw_alloc(layout: Layout) -> *mut u8 {
    #[cfg(target_arch = "wasm32")]
    if let Some(c) = small::class(&layout) {
        return small::alloc(c);
    }
    INNER.alloc(layout)
}

#[inline]
unsafe fn raw_dealloc(ptr: *mut u8, layout: Layout) {
    #[cfg(target_arch = "wasm32")]
    if let Some(c) = small::class(&layout) {
        return small::free(ptr, c);
    }
    INNER.dealloc(ptr, layout)
}

/// Counts live bytes on top of the system allocator (`goatly_memory`, the memory governor).
pub struct CountingAlloc;

pub static IN_USE: AtomicUsize = AtomicUsize::new(0);

unsafe impl GlobalAlloc for CountingAlloc {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let p = raw_alloc(layout);
        if !p.is_null() {
            IN_USE.fetch_add(layout.size(), Ordering::Relaxed);
        }
        p
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        raw_dealloc(ptr, layout);
        IN_USE.fetch_sub(layout.size(), Ordering::Relaxed);
    }
    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        #[cfg(target_arch = "wasm32")]
        let new = Layout::from_size_align_unchecked(new_size, layout.align());
        #[cfg(target_arch = "wasm32")]
        let p = if small::class(&layout).is_some() || small::class(&new).is_some() {
            if small::class(&layout) == small::class(&new) {
                ptr
            } else {
                let p = raw_alloc(new);
                if !p.is_null() {
                    std::ptr::copy_nonoverlapping(ptr, p, layout.size().min(new_size));
                    raw_dealloc(ptr, layout);
                }
                p
            }
        } else {
            INNER.realloc(ptr, layout, new_size)
        };
        #[cfg(not(target_arch = "wasm32"))]
        let p = INNER.realloc(ptr, layout, new_size);
        if !p.is_null() {
            IN_USE.fetch_sub(layout.size(), Ordering::Relaxed);
            IN_USE.fetch_add(new_size, Ordering::Relaxed);
        }
        p
    }
}

#[global_allocator]
static GOATLY_ALLOC: CountingAlloc = CountingAlloc;
