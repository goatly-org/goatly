//! The engine's allocator: a heap per thread. On wasm, engines of several threads can run on one
//! shared memory (`threads.rs`); each allocates from talc heaps of its own, grown with
//! `memory.grow` (atomic: no two threads get the same pages) or with free pages of freed shared
//! tables (`threads::take_free`), without locks. Nothing a thread allocates is freed by another
//! one: values never cross threads, and what threads share (the shared node store) lives in
//! pages of its own (`threads::pages`).
//! Natively the system allocator.

use std::alloc::{GlobalAlloc, Layout};
use std::cell::Cell;

thread_local! {
    /// live bytes this thread allocated (`goatly_memory`, the memory governor)
    static IN_USE: Cell<usize> = const { Cell::new(0) };
}

/// live bytes this thread allocated
pub fn in_use() -> usize {
    IN_USE.with(|c| c.get())
}

#[inline]
fn count(add: usize, sub: usize) {
    IN_USE.with(|c| c.set(c.get().wrapping_add(add).wrapping_sub(sub)));
}

pub struct EngineAlloc;

unsafe impl GlobalAlloc for EngineAlloc {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let p = heap::alloc(layout);
        if !p.is_null() {
            count(layout.size(), 0);
        }
        p
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        heap::dealloc(ptr, layout);
        count(0, layout.size());
    }
    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        let p = heap::realloc(ptr, layout, new_size);
        if !p.is_null() {
            count(new_size, layout.size());
        }
        p
    }
}

#[cfg(not(target_arch = "wasm32"))]
mod heap {
    use std::alloc::{GlobalAlloc, Layout, System};
    pub unsafe fn alloc(l: Layout) -> *mut u8 {
        System.alloc(l)
    }
    pub unsafe fn dealloc(p: *mut u8, l: Layout) {
        System.dealloc(p, l)
    }
    pub unsafe fn realloc(p: *mut u8, l: Layout, n: usize) -> *mut u8 {
        System.realloc(p, l, n)
    }
}

#[cfg(target_arch = "wasm32")]
pub use heap::{adopt, heap_bytes};

#[cfg(target_arch = "wasm32")]
mod heap {
    use std::alloc::Layout;
    use std::cell::{Cell, UnsafeCell};
    use std::ptr::{null_mut, NonNull};
    use talc::{OomHandler, Span, Talc};

    const PAGE: usize = 64 * 1024;

    /// Grows this thread's heap in steps (an eighth of it, at least 1 MiB): growing page by page
    /// cost a memory.grow – a new ArrayBuffer for JS – for nearly every large allocation.
    pub struct Grow {
        /// the last span grown (extended while the next one follows it)
        last: Span,
    }

    impl OomHandler for Grow {
        fn handle_oom(talc: &mut Talc<Self>, layout: Layout) -> Result<(), ()> {
            let required = (layout.size() + 8).max(layout.align() * 2).div_ceil(PAGE);
            let mut delta = required.max(heap_bytes() / PAGE / 8).max(16);
            // (free pages first: a freed table's, whole)
            let base = if let Some((base, len)) = crate::threads::take_free(required * PAGE) {
                delta = len / PAGE;
                base as *mut u8
            } else {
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
                (prev * PAGE) as *mut u8
            };
            let acme = base.wrapping_add(delta * PAGE);
            crate::threads::own(base as usize, delta * PAGE);
            OWNED.with(|o| o.set(o.get() + delta * PAGE));
            if let Some((prev_base, prev_acme)) = talc.oom_handler.last.get_base_acme() {
                if prev_acme == base {
                    talc.oom_handler.last =
                        unsafe { talc.extend(talc.oom_handler.last, Span::new(prev_base, acme)) };
                    return Ok(());
                }
            }
            talc.oom_handler.last = unsafe { talc.claim(Span::new(base, acme)).map_err(|_| ())? };
            Ok(())
        }
    }

    /// Small blocks (at most 256 bytes, 8-aligned) in size classes of 8 bytes, carved from 64 KiB
    /// pages of talc and reused through a free list per class: talc looks through the free
    /// blocks of a size for one aligned to 8, and with many freed small blocks (decoded nodes
    /// coming and going, `val::DECODED`) nearly every small allocation went through thousands
    /// of them. Freed small blocks stay with their class.
    const MAX: usize = 256;
    const SMALL_PAGE: usize = 64 << 10;

    struct Small {
        free: [*mut u8; MAX / 8 + 1],
        bump: *mut u8,
        end: *mut u8,
    }

    thread_local! {
        static TALC: UnsafeCell<Talc<Grow>> =
            const { UnsafeCell::new(Talc::new(Grow { last: Span::empty() })) };
        static SMALL: UnsafeCell<Small> = const {
            UnsafeCell::new(Small { free: [null_mut(); MAX / 8 + 1], bump: null_mut(), end: null_mut() })
        };
        /// bytes of the memory this thread's heap holds (grown or adopted)
        static OWNED: Cell<usize> = const { Cell::new(0) };
    }

    #[inline]
    fn talc<R>(f: impl FnOnce(&mut Talc<Grow>) -> R) -> R {
        // (the allocator is not re-entered: talc and its handler don't allocate)
        TALC.with(|t| f(unsafe { &mut *t.get() }))
    }

    /// bytes of the memory this thread's heap holds
    pub fn heap_bytes() -> usize {
        OWNED.with(|o| o.get())
    }

    /// Takes the memory of a thread that is gone into this thread's heap (its blocks are free:
    /// nothing outside a thread points into its heap).
    ///
    /// # Safety
    /// No thread may use `base..base + len` any more.
    pub unsafe fn adopt(base: usize, len: usize) {
        let span = Span::new(base as *mut u8, (base + len) as *mut u8);
        if talc(|t| t.claim(span)).is_ok() {
            OWNED.with(|o| o.set(o.get() + len));
        }
    }

    #[inline]
    fn class(l: &Layout) -> Option<usize> {
        (l.size() <= MAX && l.align() <= 8).then(|| l.size().max(1).div_ceil(8))
    }

    #[inline]
    unsafe fn small_alloc(c: usize) -> *mut u8 {
        SMALL.with(|s| {
            let s = &mut *s.get();
            let head = s.free[c];
            if !head.is_null() {
                s.free[c] = *(head as *mut *mut u8);
                return head;
            }
            let size = c * 8;
            if s.bump.is_null() || (s.end as usize) - (s.bump as usize) < size {
                let p = big_alloc(Layout::from_size_align_unchecked(SMALL_PAGE, 8));
                if p.is_null() {
                    return p;
                }
                s.bump = p;
                s.end = p.add(SMALL_PAGE);
            }
            let p = s.bump;
            s.bump = s.bump.add(size);
            p
        })
    }

    #[inline]
    unsafe fn small_free(p: *mut u8, c: usize) {
        SMALL.with(|s| {
            let s = &mut *s.get();
            *(p as *mut *mut u8) = s.free[c];
            s.free[c] = p;
        })
    }

    #[inline]
    unsafe fn big_alloc(l: Layout) -> *mut u8 {
        talc(|t| t.malloc(l).map_or(null_mut(), |p| p.as_ptr()))
    }

    pub unsafe fn alloc(l: Layout) -> *mut u8 {
        match class(&l) {
            Some(c) => small_alloc(c),
            None => big_alloc(l),
        }
    }

    pub unsafe fn dealloc(p: *mut u8, l: Layout) {
        match class(&l) {
            Some(c) => small_free(p, c),
            None => talc(|t| t.free(NonNull::new_unchecked(p), l)),
        }
    }

    pub unsafe fn realloc(p: *mut u8, l: Layout, n: usize) -> *mut u8 {
        let new = Layout::from_size_align_unchecked(n, l.align());
        match (class(&l), class(&new)) {
            (None, None) if n >= l.size() => talc(|t| {
                t.grow(NonNull::new_unchecked(p), l, n)
                    .map_or(null_mut(), |p| p.as_ptr())
            }),
            (None, None) => {
                talc(|t| t.shrink(NonNull::new_unchecked(p), l, n));
                p
            }
            (a, b) if a.is_some() && a == b => p,
            _ => {
                let q = alloc(new);
                if !q.is_null() {
                    std::ptr::copy_nonoverlapping(p, q, l.size().min(n));
                    dealloc(p, l);
                }
                q
            }
        }
    }
}
