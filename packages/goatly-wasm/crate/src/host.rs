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
    /// iterable while it reads it). Input coercion (`gql/values.rs`: a variable that is an
    /// iterable JS value where a list is expected) asks with exec -1: no execution, the value is
    /// answered as plain data (GV: arrays, plain objects, handles for the rest).
    Next = 17,
    /// a format string, a locale → `@dateformat`'s compiled English program (strings and
    /// `{ t: token }`), or null where dayjs formats
    DateProgram = 18,
    /// a panic's message (before the module traps: JS adds it to the trap's error)
    Panic = 19,
    /// `gql/scalars.rs`, for goatly's `Date` and every scalar that isn't built in:
    /// request: scalar type (its index in the schema IR's types, a number), value (GV) →
    /// `type.parseValue(value)`. Answer:
    /// - `[true, result]`: it returned `result` (undefined included: an invalid value);
    /// - `[false, message, isGraphQLError, error]`: it threw `error` (answered as an Error
    ///   handle, GV tag 14, whatever was thrown): `message` is `String(error?.message)`, a
    ///   string; `isGraphQLError` is `error instanceof GraphQLError` (a boolean). graphql-js
    ///   reports a GraphQLError's message as it is and wraps any other as
    ///   `Expected type "T". ${message}`.
    ///
    /// Any other answer counts as a thrown error without a message.
    ParseValue = 20,
    /// `gql/scalars.rs`, for goatly's `Date` and every scalar that isn't built in:
    /// request: scalar type (index), value node (graphql-js' ValueNode written by
    /// `gql::emit::write_value`), variables (a plain object of the coerced variable values, or
    /// undefined) → `type.parseLiteral(node, variables)`, answered like `ParseValue`.
    ParseLiteral = 21,
    /// index → the value only JS has at that index of the schema IR's table (a default value:
    /// `dvjs`, an enum's internal value: `vjs`; `schema::Ext::Js`), answered as it is (GV)
    JsValue = 22,
    /// `gql/inspect.rs`: a JS value (a handle: `Val::Js` or an Error), depth (a number: how many
    /// values enclose it in the value being inspected, graphql-js' `seenValues.length`; 0 at the
    /// top) → a string: graphql-js' `formatValue(value, seenValues)` with that many enclosing
    /// values, i.e. `inspect(value)` at depth 0; deeper, objects and arrays below depth 2 are
    /// `[Object]` / `[Array]` (`[Circular]` can't be told from here: a port of
    /// `jsutils/inspect.js` that starts at `depth`)
    Inspect = 23,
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
    static FAILURE: std::cell::RefCell<Option<Val>> = const { std::cell::RefCell::new(None) };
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
    static ANSWER: std::cell::RefCell<Vec<u8>> = const { std::cell::RefCell::new(Vec::new()) };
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
