//! The module's exports (`src/engine.ts` in the package calls them). Inputs are GV bytes JS wrote
//! into memory it got from `goatly_alloc`; outputs are left in one buffer (`goatly_out_ptr` /
//! `goatly_out_len`) until the next call. Each entry passes goatly's global node change tick.

use crate::exec::{Doc, Env, Exec};
use crate::fx::Map as HashMap;
use crate::gv::{Reader, Writer};
use crate::query::{self, Deps, Outcome, Query, Request};
use crate::schema::{self, Schema};
use crate::store::Store;
use crate::val::{Str, Val, RELEASED};
use crate::NoDrop;
use std::cell::RefCell;
use std::rc::Rc;

#[derive(Default)]
struct State {
    schema: Option<Rc<Schema>>,
    docs: HashMap<u32, Rc<Doc>>,
    execs: HashMap<u32, Exec>,
    store: Store,
    q: query::Engine,
    next_doc: u32,
    out: Vec<u8>,
}

thread_local! {
    static STATE: NoDrop<RefCell<State>> = NoDrop::new(RefCell::new(State::default()));
}

fn with<T>(f: impl FnOnce(&mut State) -> T) -> T {
    STATE.with(|s| f(&mut s.borrow_mut()))
}

fn input<'a>(p: *const u8, n: u32) -> &'a [u8] {
    if n == 0 || p.is_null() {
        return &[];
    }
    unsafe { std::slice::from_raw_parts(p, n as usize) }
}

fn decode(b: &[u8]) -> Option<Val> {
    Reader::new(b).val().ok()
}

fn decode_all(b: &[u8]) -> Vec<Val> {
    let mut r = Reader::new(b);
    let mut out = Vec::new();
    while !r.done() {
        match r.val() {
            Ok(v) => out.push(v),
            Err(_) => break,
        }
    }
    out
}

/// Installs the panic hook (once per instance, before anything else): a panic's message goes to
/// JS (`Op::Panic`) before the module traps (`panic = "abort"`), so the trap says what failed.
#[no_mangle]
pub extern "C" fn goatly_init() {
    // (once for all threads: the hook is global; it captures nothing, so its box allocates
    // nothing in this thread's heap)
    static HOOK: std::sync::Once = std::sync::Once::new();
    HOOK.call_once(|| {
        std::panic::set_hook(Box::new(|info| {
            let mut w = Writer::new();
            w.str(info.to_string().as_bytes());
            crate::host::call(crate::host::Op::Panic, &w.b);
        }))
    });
}

/// A thread's engine starts (before any other call): `stack` is its stack and TLS block. Returns
/// the address of its slot's state (0: none), where JS marks it gone (`threads.rs`).
#[no_mangle]
pub extern "C" fn goatly_thread_init(stack_base: u32, stack_len: u32) -> u32 {
    let slot = crate::threads::init(stack_base as usize, stack_len as usize);
    crate::threads::state_ptr(slot) as u32
}

#[no_mangle]
pub extern "C" fn goatly_alloc(n: u32) -> *mut u8 {
    let mut v = Vec::<u8>::with_capacity(n.max(1) as usize);
    let p = v.as_mut_ptr();
    std::mem::forget(v);
    p
}

/// # Safety
/// `p` must come from `goatly_alloc(n)`.
#[no_mangle]
pub unsafe extern "C" fn goatly_free(p: *mut u8, n: u32) {
    if !p.is_null() {
        drop(Vec::from_raw_parts(p, 0, n.max(1) as usize));
    }
}

#[no_mangle]
pub extern "C" fn goatly_out_ptr() -> *const u8 {
    with(|s| s.out.as_ptr())
}

#[no_mangle]
pub extern "C" fn goatly_out_len() -> u32 {
    with(|s| s.out.len() as u32)
}

/// 0: done, 1: an error (its message in the output)
#[no_mangle]
pub extern "C" fn goatly_set_schema(p: *const u8, n: u32) -> u32 {
    let v = decode(input(p, n));
    with(|s| {
        let r = v
            .ok_or_else(|| "schema: bad encoding".to_string())
            .and_then(|v| schema::decode(&v));
        match r {
            Ok(sc) => {
                s.schema = Some(Rc::new(sc));
                s.docs.clear();
                s.q.clear();
                0
            }
            Err(e) => {
                s.out = e.into_bytes();
                1
            }
        }
    })
}

/// a document's id (0: an error, its message in the output)
#[no_mangle]
pub extern "C" fn goatly_add_doc(p: *const u8, n: u32) -> u32 {
    let v = decode(input(p, n));
    with(|s| {
        s.next_doc += 1;
        let id = s.next_doc;
        match v
            .ok_or_else(|| "document: bad encoding".to_string())
            .and_then(|v| Doc::decode(id, &v))
        {
            Ok(d) => {
                s.docs.insert(id, Rc::new(d));
                id
            }
            Err(e) => {
                s.out = e.into_bytes();
                0
            }
        }
    })
}

#[no_mangle]
pub extern "C" fn goatly_drop_doc(id: u32) {
    with(|s| {
        s.docs.remove(&id);
    })
}

fn write_requests(out: &mut Vec<u8>, reqs: &[Request]) {
    let mut w = Writer::new();
    w.list(reqs.len());
    for r in reqs {
        w.list(5);
        w.num(r.id as f64).str(&r.ty);
        w.list(r.types.len());
        for t in r.types.iter() {
            w.str(t);
        }
        w.val(&r.filter);
        w.val(&r.sort);
    }
    *out = w.b;
}

/// runs `f` on an execution taken out of the state (JS can't call in meanwhile)
fn on_exec(id: u32, tick: f64, f: impl FnOnce(&mut Exec, &mut Env)) -> u32 {
    with(|s| {
        let mut ex = match s.execs.remove(&id) {
            Some(e) => e,
            None => return u32::MAX,
        };
        s.store.enter(tick);
        {
            let mut env = Env {
                store: &mut s.store,
                q: &mut s.q,
            };
            f(&mut ex, &mut env);
        }
        let reqs = std::mem::take(&mut ex.requests);
        write_requests(&mut s.out, &reqs);
        let pending = ex.pending() as u32;
        s.execs.insert(id, ex);
        pending
    })
}

/// starts execution `id` (chosen by JS) of a document: 0 when there is no such document or
/// schema, else 1; the output holds the requests it is blocked on. `flags`: 1 JSON result, 2
/// strict (every resolver in JS)
#[no_mangle]
pub extern "C" fn goatly_exec_start(tick: f64, id: u32, doc: u32, flags: u32) -> u32 {
    let ok = with(|s| {
        let (d, sc) = match (s.docs.get(&doc), &s.schema) {
            (Some(d), Some(sc)) => (d.clone(), sc.clone()),
            _ => return false,
        };
        s.execs
            .insert(id, Exec::new(id, d, sc, flags & 1 != 0, flags & 2 != 0));
        let idle = s.store.let_go_idle();
        s.q.forget_shared(&idle);
        true
    });
    if !ok {
        return 0;
    }
    on_exec(id, tick, |ex, env| ex.start(env));
    1
}

/// the number of pending slots (u32::MAX: no such execution)
#[no_mangle]
pub extern "C" fn goatly_exec_pending(exec: u32) -> u32 {
    with(|s| {
        s.execs
            .get(&exec)
            .map(|e| e.pending() as u32)
            .unwrap_or(u32::MAX)
    })
}

/// a promise of the execution settled (`ok`: fulfilled with the value, else rejected with it)
#[no_mangle]
pub extern "C" fn goatly_exec_resume(
    tick: f64,
    exec: u32,
    promise: u32,
    ok: u32,
    p: *const u8,
    n: u32,
) -> u32 {
    let v = decode(input(p, n)).unwrap_or(Val::Undef);
    on_exec(exec, tick, |ex, env| ex.resume(env, promise, ok != 0, v))
}

/// the views a request of the execution waited for are there
#[no_mangle]
pub extern "C" fn goatly_exec_retry(tick: f64, exec: u32, req: u32) -> u32 {
    on_exec(exec, tick, |ex, env| ex.retry(env, req))
}

/// the result (see `Exec::finish`); the execution is dropped
#[no_mangle]
pub extern "C" fn goatly_exec_finish(exec: u32) -> u32 {
    with(|s| match s.execs.remove(&exec) {
        Some(ex) => {
            s.out = ex.finish();
            1
        }
        None => 0,
    })
}

#[no_mangle]
pub extern "C" fn goatly_exec_drop(exec: u32) {
    with(|s| {
        s.execs.remove(&exec);
    })
}

/// `[tick, ids, views, dependency node ids, dependency types]` of a request
#[no_mangle]
pub extern "C" fn goatly_views_put(req: u32, p: *const u8, n: u32) {
    let vals = decode_all(input(p, n));
    let get = |i: usize| vals.get(i).cloned().unwrap_or(Val::Undef);
    let tick = match get(0) {
        Val::Num(t) => t,
        _ => f64::NAN,
    };
    let list = |i: usize| match vals.get(i) {
        Some(Val::List(l)) => &l[..],
        _ => &[],
    };
    let deps = Deps {
        nodes: crate::schema::strs(&get(3)).to_vec(),
        conns: crate::schema::strs(&get(4)).to_vec(),
    };
    with(|s| s.q.put_views(req, tick, list(1), list(2), deps));
}

/// a request whose views an earlier `goatly_views_put` already gave (the same view set)
#[no_mangle]
pub extern "C" fn goatly_views_share(req: u32) {
    with(|s| s.q.share_views(req));
}

/// `nodeModel` queries: `[type, types, filter, sort, firstOnly]` → 0 and `[ids, dependency
/// node ids, dependency types]`, 1 and the request it is blocked on, or 3 and the error a call
/// into JS threw (a datastore read, a `regex` that doesn't compile)
#[no_mangle]
pub extern "C" fn goatly_query(tick: f64, p: *const u8, n: u32) -> u32 {
    let vals = decode_all(input(p, n));
    let get = |i: usize| vals.get(i).cloned().unwrap_or(Val::Undef);
    with(|s| {
        let schema = match &s.schema {
            Some(sc) => sc.clone(),
            None => return 2,
        };
        s.store.enter(tick);
        let types = crate::schema::strs(&get(1));
        let q = Query {
            ty: get(0)
                .as_str()
                .map(crate::val::s)
                .unwrap_or_else(|| crate::val::s(b"")),
            types: types.clone(),
            filter: get(2),
            sort: get(3),
            first_only: matches!(get(4), Val::Bool(true)),
        };
        crate::host::take_failure();
        let outcome = s.q.run(&mut s.store, &schema, &q);
        // (a datastore read or a filter that threw: the query fails with that error)
        if let Some(e) = crate::host::take_failure() {
            s.store.forget_nodes();
            s.q.clear();
            let mut w = Writer::new();
            w.val(&e);
            s.out = w.b;
            return 3;
        }
        match outcome {
            Outcome::Blocked(r) => {
                write_requests(&mut s.out, &[r]);
                1
            }
            Outcome::Found(f) => {
                let mut w = Writer::new();
                let ids: Vec<&[u8]> = if q.first_only {
                    f.nodes.iter().take(1).map(|n| n.id()).collect()
                } else {
                    f.nodes.iter().map(|n| n.id()).collect()
                };
                w.list(ids.len());
                for id in &ids {
                    w.str(id);
                }
                let mut nodes: Vec<Str> =
                    f.deps.as_ref().map(|d| d.nodes.clone()).unwrap_or_default();
                let mut conns: Vec<Str> =
                    f.deps.as_ref().map(|d| d.conns.clone()).unwrap_or_default();
                match f.nodes.first() {
                    Some(n) if q.first_only && !f.sorted => nodes.push(n.id_str()),
                    _ => conns.extend(types.iter().cloned()),
                }
                w.list(nodes.len());
                for x in &nodes {
                    w.str(x);
                }
                w.list(conns.len());
                for x in &conns {
                    w.str(x);
                }
                s.out = w.b;
                0
            }
        }
    })
}

/// drops the nodes and caches (another datastore)
#[no_mangle]
pub extern "C" fn goatly_reset() {
    with(|s| {
        s.store.clear();
        s.q.clear();
    })
}

/// the handles released since the last call (u32 LE each, in the output)
#[no_mangle]
pub extern "C" fn goatly_released() -> u32 {
    let ids = RELEASED.with(|r| std::mem::take(&mut *r.borrow_mut()));
    with(|s| {
        s.out.clear();
        for id in &ids {
            s.out.extend_from_slice(&id.to_le_bytes());
        }
        ids.len() as u32
    })
}

/// bytes allocated by the engine
#[no_mangle]
pub extern "C" fn goatly_memory() -> f64 {
    crate::alloc::in_use() as f64
}

/// bytes of the memory this thread's heap holds (on a memory of its own: about all of it)
#[no_mangle]
pub extern "C" fn goatly_heap_bytes() -> f64 {
    #[cfg(target_arch = "wasm32")]
    return crate::alloc::heap_bytes() as f64;
    #[cfg(not(target_arch = "wasm32"))]
    0.0
}

/// bytes of the shared node store's tables, for all threads
#[no_mangle]
pub extern "C" fn goatly_shared_bytes() -> f64 {
    crate::shared::TABLE_BYTES.load(std::sync::atomic::Ordering::SeqCst) as f64
}

/// Makes this engine read types from the shared node store (on a memory shared with engines that
/// read the same data: the query workers'): `epoch` names the data (NaN: no sharing), `baseline`
/// is goatly's change tick now (a type changed after it is loaded by the engine for itself).
#[no_mangle]
pub extern "C" fn goatly_set_shared(epoch: f64, baseline: f64) {
    crate::shared::set(epoch, baseline);
}

/// bytes of free pages of the memory (freed tables of the shared node store: the next tables
/// and the threads' heaps take them before they grow the memory)
#[no_mangle]
pub extern "C" fn goatly_free_bytes() -> f64 {
    crate::threads::FREE_BYTES.load(std::sync::atomic::Ordering::SeqCst) as f64
}

/// nodes the engine holds
#[no_mangle]
pub extern "C" fn goatly_node_count() -> u32 {
    with(|s| s.store.node_count() as u32)
}
