//! The boundary ABI every spike crate exports to JS (see packages/little-gatsby-wasm/src/abi.mjs).
//!
//! - Exports take and return only i32/i64/f64.
//! - `lg_scratch_in()` / `lg_scratch_out()`: fixed 1 MiB regions (never move) for batched inputs
//!   (JS writes with `TextEncoder.encodeInto`) and small multi-value results (u32/f64 slots).
//! - `lg_alloc(len)` / `lg_free(ptr, len)`: buffers for images and large batches.
//! - `lg_bytes_in_use()` / `lg_bytes_committed()`: live bytes of the allocator and the linear
//!   memory size, for memory accounting (WASM memory is invisible to V8's heap statistics).
//!
//! A crate calls `lg_abi::export_abi!();` once at its root to get these exports.

use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering};

pub const SCRATCH_BYTES: usize = 1 << 20;

/// Counts live bytes on top of the system allocator (dlmalloc on wasm32-unknown-unknown).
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

/// Bytes currently allocated (live), as f64 for the ABI.
pub fn bytes_in_use() -> f64 {
    IN_USE.load(Ordering::Relaxed) as f64
}

/// Linear memory size in bytes (wasm32), or the live bytes natively.
pub fn bytes_committed() -> f64 {
    #[cfg(target_arch = "wasm32")]
    {
        (core::arch::wasm32::memory_size(0) * 65536) as f64
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        bytes_in_use()
    }
}

/// A fixed region handed to JS once; it never moves (leaked Box).
pub fn leak_region(len: usize) -> *mut u8 {
    Box::leak(vec![0u8; len].into_boxed_slice()).as_mut_ptr()
}

/// Reads a u32 (little-endian) at `off` of `buf`.
#[inline]
pub fn rd_u32(buf: &[u8], off: usize) -> u32 {
    u32::from_le_bytes(buf[off..off + 4].try_into().unwrap())
}

/// Writes a u32 (little-endian) at `off` of `buf`.
#[inline]
pub fn wr_u32(buf: &mut [u8], off: usize, v: u32) {
    buf[off..off + 4].copy_from_slice(&v.to_le_bytes());
}

/// Exports the ABI functions and installs the counting allocator. Call once per cdylib crate.
#[macro_export]
macro_rules! export_abi {
    () => {
        #[global_allocator]
        static LG_ALLOC: $crate::CountingAlloc = $crate::CountingAlloc;

        static mut LG_SCRATCH_IN: *mut u8 = core::ptr::null_mut();
        static mut LG_SCRATCH_OUT: *mut u8 = core::ptr::null_mut();

        /// Fixed input region (1 MiB).
        #[no_mangle]
        pub extern "C" fn lg_scratch_in() -> u32 {
            unsafe {
                if LG_SCRATCH_IN.is_null() {
                    LG_SCRATCH_IN = $crate::leak_region($crate::SCRATCH_BYTES);
                }
                LG_SCRATCH_IN as usize as u32
            }
        }

        /// Fixed output region (1 MiB).
        #[no_mangle]
        pub extern "C" fn lg_scratch_out() -> u32 {
            unsafe {
                if LG_SCRATCH_OUT.is_null() {
                    LG_SCRATCH_OUT = $crate::leak_region($crate::SCRATCH_BYTES);
                }
                LG_SCRATCH_OUT as usize as u32
            }
        }

        /// Allocates `len` bytes (align 8); JS owns it until `lg_free`.
        #[no_mangle]
        pub extern "C" fn lg_alloc(len: u32) -> u32 {
            let layout = std::alloc::Layout::from_size_align(len.max(1) as usize, 8).unwrap();
            unsafe { std::alloc::alloc(layout) as usize as u32 }
        }

        #[no_mangle]
        pub extern "C" fn lg_free(ptr: u32, len: u32) {
            let layout = std::alloc::Layout::from_size_align(len.max(1) as usize, 8).unwrap();
            unsafe { std::alloc::dealloc(ptr as usize as *mut u8, layout) }
        }

        #[no_mangle]
        pub extern "C" fn lg_bytes_in_use() -> f64 {
            $crate::bytes_in_use()
        }

        #[no_mangle]
        pub extern "C" fn lg_bytes_committed() -> f64 {
            $crate::bytes_committed()
        }
    };
}

/// Pointer + length into the instance's memory as a slice (wasm32: ptr is an address).
///
/// # Safety
/// `ptr..ptr+len` must be a live region written by JS (scratch or `lg_alloc`).
pub unsafe fn slice<'a>(ptr: u32, len: u32) -> &'a [u8] {
    core::slice::from_raw_parts(ptr as usize as *const u8, len as usize)
}

/// # Safety
/// As `slice`, and not aliased.
pub unsafe fn slice_mut<'a>(ptr: u32, len: u32) -> &'a mut [u8] {
    core::slice::from_raw_parts_mut(ptr as usize as *mut u8, len as usize)
}
