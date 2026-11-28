//! lg-data: the data side of little-gatsby's query workers in WASM (see README.md and
//! packages/little-gatsby-wasm/DATA-SIDE-DESIGN.md).
//!
//! The main thread builds a node store from the logfile datastore's data file (a projection of
//! the fields the registered plans read; long strings stay on disk), builds the indexes the plans
//! use and seals it in one shared memory. Every query worker attaches to that memory and runs a
//! batch of pages per call: one crossing returns each page's finished `data` JSON and its
//! dependencies.
//!
//! Built as a cdylib for wasm32-wasip1-threads (scripts/build-data.mjs) and natively for
//! `cargo test`.

pub mod abi;
pub mod date;
pub mod exec;
pub mod ids;
pub mod index;
pub mod io;
pub mod json;
pub mod msgpackr;
pub mod plan;
pub mod store;
pub mod val;


use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering};

/// Counts live bytes on top of the system allocator (lg-abi's CountingAlloc, copied: the spike
/// crates' FFI state is not shared-safe and this crate does not depend on them).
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
static LG_ALLOC: CountingAlloc = CountingAlloc;
