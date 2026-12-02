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
    static STATE: RefCell<State> = RefCell::new(State::default());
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
    std::panic::set_hook(Box::new(|info| {
        let mut w = Writer::new();
        w.str(info.to_string().as_bytes());
        crate::host::call(crate::host::Op::Panic, &w.b);
    }));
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

fn write_error(w: &mut Writer, e: &crate::gql::Error) {
    w.list(2);
    w.str(e.message.as_bytes());
    w.list(e.locs.len());
    for l in &e.locs {
        w.num(l.id as f64);
    }
}

/// Parses (and validates) a document. `flags`: 1 validate against the schema, 2 register it for
/// execution (when it has exactly one operation, a query), 4 find whether it selects SitePage
/// nodes. The output, by the status returned:
/// - 0, a syntax error: `message, position` (a UTF-16 offset)
/// - 1, validation errors: `[[message, [node ids]]…]`, then the AST (graphql-js' form,
///   `gql/emit.rs`)
/// - 2, valid: `doc id (0: not registered), operation count, the operation's type (of the only
///   one, else undefined), its variables' names, selects SitePage nodes`, then the AST
/// - 3: no schema (with validation or registration)
#[no_mangle]
pub extern "C" fn goatly_prepare(p: *const u8, n: u32, flags: u32) -> u32 {
    use crate::gql::front::{self, Prepared};
    let source = input(p, n);
    with(|s| {
        let schema = match &s.schema {
            Some(sc) => sc.clone(),
            None if flags & 3 != 0 => return 3,
            None => Rc::new(crate::schema::Schema::empty()),
        };
        let mut w = Writer::new();
        let status = match front::prepare(&schema, source, flags & 1 != 0) {
            Prepared::Syntax(e) => {
                w.str(e.message.as_bytes());
                w.num(e.locs.first().map(|l| l.start).unwrap_or(0) as f64);
                0
            }
            Prepared::Invalid(doc, errors) => {
                w.list(errors.len());
                for e in &errors {
                    write_error(&mut w, e);
                }
                crate::gql::emit::write_document(&mut w, &doc);
                1
            }
            Prepared::Valid(doc) => {
                let ops = front::operations(&doc);
                let only = if ops.len() == 1 { ops.first() } else { None };
                let mut id = 0;
                if let Some(op) = only {
                    if flags & 2 != 0 && op.operation == crate::gql::ast::OperationType::Query {
                        s.next_doc += 1;
                        id = s.next_doc;
                        let d = Doc::compile(id, &schema, doc.clone(), op.clone());
                        s.docs.insert(id, Rc::new(d));
                    }
                }
                w.num(id as f64).num(ops.len() as f64);
                match only {
                    Some(op) => w.str(op.operation.as_str().as_bytes()),
                    None => w.tag(crate::gv::UNDEF),
                };
                let vars: Vec<&[u8]> = only
                    .map(|op| {
                        op.variable_definitions
                            .iter()
                            .map(|v| &v.variable.name.value[..])
                            .collect()
                    })
                    .unwrap_or_default();
                w.list(vars.len());
                for v in vars {
                    w.str(v);
                }
                w.bool(flags & 4 != 0 && front::selects_site_pages(&schema, &doc));
                crate::gql::emit::write_document(&mut w, &doc);
                2
            }
        };
        s.out = w.b;
        status
    })
}

/// The definitions of a document (query extraction): 0 and `message, position` for a syntax
/// error, else 1 and `[[kind, name, operation type, printed, [spread names]]…]`
#[no_mangle]
pub extern "C" fn goatly_summary(p: *const u8, n: u32) -> u32 {
    let source = input(p, n);
    let mut w = Writer::new();
    let status = match crate::gql::parser::parse(source) {
        Err(e) => {
            w.str(e.message.as_bytes());
            w.num(e.locs.first().map(|l| l.start).unwrap_or(0) as f64);
            0
        }
        Ok(doc) => {
            let defs = crate::gql::front::summary(&doc);
            w.list(defs.len());
            for d in &defs {
                w.list(5);
                w.str(d.kind.as_bytes());
                match &d.name {
                    Some(n) => w.str(n),
                    None => w.tag(crate::gv::UNDEF),
                };
                match d.operation {
                    Some(o) => w.str(o.as_bytes()),
                    None => w.tag(crate::gv::UNDEF),
                };
                w.str(d.printed.as_bytes());
                w.list(d.spreads.len());
                for x in &d.spreads {
                    w.str(x);
                }
            }
            1
        }
    };
    with(|s| s.out = w.b);
    status
}

/// graphql-js' printSchema of the schema (in the output; 0: no schema)
#[no_mangle]
pub extern "C" fn goatly_print_schema() -> u32 {
    with(|s| match &s.schema {
        Some(sc) => {
            s.out = crate::gql::print_schema::print_schema(sc).into_bytes();
            1
        }
        None => 0,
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

/// Creates execution `id` (chosen by JS) of a document with the variables (GV: an object of the
/// operation's variables JS has). 0: there is no such document or schema; 1: created, the
/// output holds the coerced variables (GV; `info.variableValues`); 2: the variables are not
/// valid (graphql-js' getVariableValues): the output holds the errors, `[[message, [node
/// ids]]…]`, and there is no execution. `flags`: 1 JSON result, 2 strict (every resolver in JS)
#[no_mangle]
pub extern "C" fn goatly_exec_create(id: u32, doc: u32, flags: u32, p: *const u8, n: u32) -> u32 {
    let inputs = decode(input(p, n));
    with(|s| {
        let (d, sc) = match (s.docs.get(&doc), &s.schema) {
            (Some(d), Some(sc)) => (d.clone(), sc.clone()),
            _ => return 0,
        };
        let empty = crate::val::Obj::default();
        let inputs = match &inputs {
            Some(Val::Obj(o)) => &**o,
            _ => &empty,
        };
        let mut w = Writer::new();
        let status = match crate::gql::values::variable_values(
            &sc,
            &d.op.variable_definitions,
            inputs,
            50,
        ) {
            Ok(vars) => {
                let vars = Rc::new(vars);
                w.val(&Val::Obj(vars.clone()));
                s.execs.insert(
                    id,
                    Exec::new(id, d, sc, flags & 1 != 0, flags & 2 != 0, vars),
                );
                1
            }
            Err(errors) => {
                w.list(errors.len());
                for e in &errors {
                    write_error(&mut w, e);
                }
                2
            }
        };
        s.out = w.b;
        status
    })
}

/// runs a created execution until it is blocked: 1, and the output holds the requests it is
/// blocked on (0: no such execution)
#[no_mangle]
pub extern "C" fn goatly_exec_start(tick: f64, id: u32) -> u32 {
    if !with(|s| s.execs.contains_key(&id)) {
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
                let ids: Vec<&Str> = if q.first_only {
                    f.nodes.iter().take(1).map(|n| &n.id).collect()
                } else {
                    f.nodes.iter().map(|n| &n.id).collect()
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
                    Some(n) if q.first_only && !f.sorted => nodes.push(n.id.clone()),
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
    crate::IN_USE.load(std::sync::atomic::Ordering::Relaxed) as f64
}

/// nodes the engine holds
#[no_mangle]
pub extern "C" fn goatly_node_count() -> u32 {
    with(|s| s.store.node_count() as u32)
}
