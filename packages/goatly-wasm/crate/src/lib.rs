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
pub mod query;
pub mod schema;
pub mod store;
pub mod timsort;
pub mod val;

use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering};

/// Counts live bytes on top of the system allocator (`goatly_memory`, the memory governor).
pub struct CountingAlloc;

pub static IN_USE: AtomicUsize = AtomicUsize::new(0);

unsafe impl GlobalAlloc for CountingAlloc {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let p = System.alloc(layout);
        if !p.is_null() {
            IN_USE.fetch_add(layout.size(), Ordering::Relaxed);
        }
        p
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        System.dealloc(ptr, layout);
        IN_USE.fetch_sub(layout.size(), Ordering::Relaxed);
    }
    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        let p = System.alloc_zeroed(layout);
        if !p.is_null() {
            IN_USE.fetch_add(layout.size(), Ordering::Relaxed);
        }
        p
    }
    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        let p = System.realloc(ptr, layout, new_size);
        if !p.is_null() {
            IN_USE.fetch_sub(layout.size(), Ordering::Relaxed);
            IN_USE.fetch_add(new_size, Ordering::Relaxed);
        }
        p
    }
}

#[global_allocator]
static GOATLY_ALLOC: CountingAlloc = CountingAlloc;
