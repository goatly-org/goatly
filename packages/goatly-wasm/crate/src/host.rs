//! Calls into JS. One import does it all: `host_call(op, ptr, len)` hands JS a request (GV,
//! `gv.rs`) and returns the length of its response, which `host_read(dst)` then copies into the
//! engine's memory. JS never calls the engine while it answers (it only reads the request and
//! encodes its answer), so the engine's state can't change under a call.
//!
//! Natively (`cargo test`) a test installs the host with `set_native_host`.

use crate::gv::{Reader, Writer};
use crate::val::Val;

/// what a call asks JS for (the request's GV values, in order; `src/engine.ts` answers)
#[repr(u32)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Op {
    /// exec, group, source, path → the resolver's result
    Resolve = 1,
    /// exec, group, source (a JS value), path → `source[fieldName]` (a function is called)
    Get = 2,
    /// exec, type, value → the serialized leaf (a value, JSON text in JSON mode, or an error)
    Serialize = 3,
    /// exec, group, abstract type, value, path → the runtime type's index (or an error)
    ResolveType = 4,
    /// exec, group, type, value, path → true / false (or an error)
    IsTypeOf = 5,
    /// type, chunk → [stamp, done, nodes…] (nodes as values or raw records, `RAW`)
    LoadType = 6,
    /// id, slim, raw → [stamp, node | null] (slim: its large fields left out; raw: the
    /// datastore's encoded record where it has one, `RAW`)
    LoadNode = 7,
    /// type → its change tick
    TypeStamp = 8,
    /// pattern, string → whether the `regex` filter matches
    Regex = 9,
    /// pattern, string → whether the `glob` filter matches
    Glob = 10,
    /// doc, group, parent type, field (index, or -1 for a meta field), field node indexes
    RegisterGroup = 12,
    /// exec, group → the field's arguments (graphql-js' getArgumentValues)
    Args = 13,
    /// exec, condition → whether the selection is included (@skip / @include with variables)
    Cond = 14,
    /// a JS value → an iterator over it (a handle), or null when it isn't iterable
    Items = 15,
    /// a read of SitePage nodes (types, or an id) → the global change tick after it (goatly
    /// creates SitePage nodes when they are first read)
    Reading = 16,
    /// exec, an iterator → `[done, value]` of its next item (graphql-js completes the items of an
    /// iterable while it reads it)
    Next = 17,
    /// a format string, a locale → `@dateformat`'s compiled English program (strings and
    /// `{ t: token }`), or null where dayjs formats
    DateProgram = 18,
    /// a panic's message (before the module traps: JS adds it to the trap's error)
    Panic = 19,
    /// address, value, milliseconds → waits while the i32 at the address is the value (Atomics.wait)
    Wait = 20,
    /// address → wakes the threads waiting at the address (Atomics.notify)
    Notify = 21,
}

/// waits (at most `ms`) while the i32 at `at` is `value` (another thread changes it and notifies)
pub fn wait(at: &std::sync::atomic::AtomicU32, value: u32, ms: f64) {
    let mut w = Writer::new();
    w.num(at as *const _ as usize as f64)
        .num(value as i32 as f64)
        .num(ms);
    call(Op::Wait, &w.b);
}

/// wakes the threads waiting at `at`
pub fn notify(at: &std::sync::atomic::AtomicU32) {
    let mut w = Writer::new();
    w.num(at as *const _ as usize as f64);
    call(Op::Notify, &w.b);
}

#[cfg(target_arch = "wasm32")]
#[link(wasm_import_module = "goatly")]
extern "C" {
    fn host_call(op: u32, ptr: *const u8, len: u32) -> u32;
    fn host_read(dst: *mut u8);
}

#[cfg(not(target_arch = "wasm32"))]
type NativeHost = Box<dyn FnMut(Op, &[u8]) -> Vec<u8>>;

#[cfg(not(target_arch = "wasm32"))]
thread_local! {
    static NATIVE: std::cell::RefCell<Option<NativeHost>> = const { std::cell::RefCell::new(None) };
}

#[cfg(not(target_arch = "wasm32"))]
pub fn set_native_host(f: impl FnMut(Op, &[u8]) -> Vec<u8> + 'static) {
    NATIVE.with(|h| *h.borrow_mut() = Some(Box::new(f)));
}

thread_local! {
    /// the first error a store or filter call into JS answered with since `take_failure`
    static FAILURE: crate::NoDrop<std::cell::RefCell<Option<Val>>> =
        const { crate::NoDrop::new(std::cell::RefCell::new(None)) };
}

/// Whether an answer is an error JS threw (a datastore read, a `regex` pattern that doesn't
/// compile, …): one is kept for `take_failure`. The callers read on as if nothing was found; the
/// field (or `nodeModel` query) that made the call then fails with it.
pub fn failed(v: &Val) -> bool {
    if !matches!(v, Val::Error(_)) {
        return false;
    }
    FAILURE.with(|f| {
        f.borrow_mut().get_or_insert_with(|| v.clone());
    });
    true
}

/// the error kept by `failed` (and none kept after this)
pub fn take_failure() -> Option<Val> {
    FAILURE.with(|f| f.borrow_mut().take())
}

thread_local! {
    /// the answers of `call_with`, reused (a fresh Vec per large answer made the allocator grow
    /// the memory again and again)
    static ANSWER: crate::NoDrop<std::cell::RefCell<Vec<u8>>> =
        const { crate::NoDrop::new(std::cell::RefCell::new(Vec::new())) };
}

/// A request: `f` reads its answer in a reused buffer. `f` must not call JS itself.
pub fn call_with<T>(op: Op, req: &[u8], f: impl FnOnce(&[u8]) -> T) -> T {
    #[cfg(target_arch = "wasm32")]
    {
        let n = unsafe { host_call(op as u32, req.as_ptr(), req.len() as u32) } as usize;
        ANSWER.with(|a| {
            let mut buf = a.borrow_mut();
            buf.clear();
            buf.reserve(n);
            if n > 0 {
                unsafe {
                    host_read(buf.as_mut_ptr());
                    buf.set_len(n);
                }
            }
            let r = f(&buf);
            // (an answer of several MB is not kept)
            if buf.capacity() > 16 << 20 {
                *buf = Vec::new();
            }
            r
        })
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        let out = call(op, req);
        f(&out)
    }
}

/// a request: its response's bytes
pub fn call(op: Op, req: &[u8]) -> Vec<u8> {
    #[cfg(target_arch = "wasm32")]
    unsafe {
        let n = host_call(op as u32, req.as_ptr(), req.len() as u32) as usize;
        let mut out = Vec::with_capacity(n);
        if n > 0 {
            host_read(out.as_mut_ptr());
            out.set_len(n);
        }
        out
    }
    #[cfg(not(target_arch = "wasm32"))]
    NATIVE.with(|h| match h.borrow_mut().as_mut() {
        Some(f) => f(op, req),
        None => Vec::new(),
    })
}

/// a request whose response is one value
pub fn call_val(op: Op, w: &Writer) -> Val {
    call_with(op, &w.b, |out| Reader::new(out).val().unwrap_or(Val::Undef))
}
