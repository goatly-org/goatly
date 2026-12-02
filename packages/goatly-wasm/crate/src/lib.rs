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
pub mod gql;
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

/// Counts live bytes on top of the system allocator (`goatly_memory`, the memory governor).
pub struct CountingAlloc;

pub static IN_USE: AtomicUsize = AtomicUsize::new(0);

unsafe impl GlobalAlloc for CountingAlloc {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let p = INNER.alloc(layout);
        if !p.is_null() {
            IN_USE.fetch_add(layout.size(), Ordering::Relaxed);
        }
        p
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        INNER.dealloc(ptr, layout);
        IN_USE.fetch_sub(layout.size(), Ordering::Relaxed);
    }
    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        let p = INNER.alloc_zeroed(layout);
        if !p.is_null() {
            IN_USE.fetch_add(layout.size(), Ordering::Relaxed);
        }
        p
    }
    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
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
