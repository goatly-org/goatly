//! The shared node store: the nodes of a type, loaded once for all engines on a shared memory
//! (the query workers of a build), in memory no thread's heap holds (`threads::Arena`).
//!
//! A type is loaded by the first engine that reads it: it takes the type's entry (`LOADING`),
//! loads the nodes through its JS (the datastore's records, as for a type of its own), copies
//! them to the arena and publishes the table (`READY`). Engines that read the type meanwhile wait
//! for it; when the engine loading it is gone (its worker was terminated), one of them takes the
//! entry over. A published table never changes and is never freed: the query workers' datastore
//! doesn't change during a build.
//!
//! Change ticks are each thread's own, so tables are by epoch (`set`): the main thread's tick when
//! it started the worker – workers of one epoch read the same data. A thread uses tables only for
//! types it changed no node of since its engine started (their tick is still at most the
//! baseline); a type it changed it loads for itself.
//!
//! A node is its datastore record (msgpackr, decoded with the record structures published with
//! it) or, where it has no record (or one with large fields, left out), its value as GV.

use crate::fx::FxHasher;
use std::hash::Hasher;
use std::sync::atomic::{AtomicPtr, AtomicU32, Ordering::SeqCst};

/// how a shared node's fields are encoded
pub const MSGPACKR: u8 = 0;
pub const GV: u8 = 1;

/// a node of the shared store
#[derive(Debug)]
pub struct SharedNode {
    pub id: &'static [u8],
    pub rec: &'static [u8],
    pub typ: &'static SharedType,
    pub counter: f64,
    pub kind: u8,
}

/// the nodes of a type, as loaded by one of the engines of an epoch (`set`)
#[derive(Debug)]
pub struct SharedType {
    pub name: &'static [u8],
    pub stamp: f64,
    /// the record structures its msgpackr records are decoded with (GV, as JS sent them)
    pub structures: &'static [u8],
    pub nodes: &'static [SharedNode],
    /// node indexes by id hash (open addressing, `u32::MAX`: empty)
    index: &'static [u32],
}

pub fn hash(id: &[u8]) -> u64 {
    let mut h = FxHasher::default();
    h.write(id);
    h.finish()
}

impl SharedType {
    /// a node by id
    pub fn get(&self, id: &[u8], h: u64) -> Option<&'static SharedNode> {
        let mask = self.index.len() - 1;
        let mut i = h as usize & mask;
        loop {
            let n = self.index[i];
            if n == u32::MAX {
                return None;
            }
            let node = &self.nodes[n as usize];
            if node.id == id {
                return Some(node);
            }
            i = (i + 1) & mask;
        }
    }
}

// ---- the table of types --------------------------------------------------------------------

const EMPTY: u32 = 0;
const LOADING: u32 = 1;
const READY: u32 = 2;

/// A type's entry: its name (claimed by the first thread that loads it), its state word (the
/// loading thread's token, `threads::token`, and a status) and its published table.
struct Entry {
    state: AtomicU32,
    name_ptr: AtomicU32,
    table: AtomicPtr<SharedType>,
}

const TYPES: usize = 1024;

static ENTRIES: [Entry; TYPES] = [const {
    Entry {
        state: AtomicU32::new(EMPTY),
        name_ptr: AtomicU32::new(0),
        table: AtomicPtr::new(std::ptr::null_mut()),
    }
}; TYPES];

fn status(w: u32) -> u32 {
    w & 3
}

fn loading_by_me() -> u32 {
    crate::threads::token() << 2 | LOADING
}

/// a type's name as the arena keeps it: its length (u32) and its bytes
fn entry_name(p: u32) -> &'static [u8] {
    unsafe {
        let len = *(p as usize as *const u32) as usize;
        std::slice::from_raw_parts((p as usize + 4) as *const u8, len)
    }
}

/// The shared nodes of a type: published, or loaded with `load` (by this thread, when no other
/// one loads it). None: the type's nodes are not shared (the engine loads them for itself).
pub fn get_or_load(
    name: &[u8],
    load: impl FnOnce() -> Option<&'static SharedType>,
) -> Option<&'static SharedType> {
    // (a thread without a slot: others couldn't tell when it is gone while it loads)
    if crate::threads::token() == crate::threads::UNKNOWN {
        return None;
    }
    // (entries are by epoch and name: engines of another epoch may read other data)
    let mut key = epoch().to_le_bytes().to_vec();
    key.extend_from_slice(name);
    let key = &key[..];
    let start = hash(key) as usize % TYPES;
    let mut i = start;
    let mut mine: u32 = 0;
    let e = loop {
        let e = &ENTRIES[i];
        let mut p = e.name_ptr.load(SeqCst);
        if p == 0 {
            if mine == 0 {
                let ptr = crate::threads::Arena::alloc(key.len() + 4)?;
                unsafe {
                    *(ptr as *mut u32) = key.len() as u32;
                    std::ptr::copy_nonoverlapping(key.as_ptr(), ptr.add(4), key.len());
                }
                mine = ptr as usize as u32;
            }
            match e.name_ptr.compare_exchange(0, mine, SeqCst, SeqCst) {
                Ok(_) => break e,
                Err(q) => p = q,
            }
        }
        if entry_name(p) == key {
            break e;
        }
        i = (i + 1) % TYPES;
        if i == start {
            // (the table is full)
            return None;
        }
    };
    let mut load = Some(load);
    loop {
        let w = e.state.load(SeqCst);
        match status(w) {
            READY => return Some(unsafe { &*e.table.load(SeqCst) }),
            LOADING if crate::threads::token_alive(w >> 2) => {
                crate::host::wait(&e.state, w, 50.0);
                continue;
            }
            // (empty, or its loader is gone: this thread loads it)
            _ => {
                if e.state
                    .compare_exchange(w, loading_by_me(), SeqCst, SeqCst)
                    .is_err()
                {
                    continue;
                }
                let t = (load.take().unwrap())();
                match t {
                    Some(t) => {
                        e.table
                            .store(t as *const SharedType as *mut SharedType, SeqCst);
                        e.state.store(READY, SeqCst);
                    }
                    None => e.state.store(EMPTY, SeqCst),
                }
                crate::host::notify(&e.state);
                return t;
            }
        }
    }
}

/// a node loaded for the shared store: where its encoding is in the records
pub struct Loaded {
    pub id: crate::val::Str,
    pub counter: f64,
    pub kind: u8,
    pub at: u32,
    pub len: u32,
}

thread_local! {
    /// the structures encoding this thread published last (reused while unchanged)
    static PUBLISHED: std::cell::Cell<(usize, usize)> = const { std::cell::Cell::new((0, 0)) };
}

/// Copies loaded nodes to the arena: the type's table. None: the memory couldn't grow.
pub fn build(
    name: &[u8],
    records: &[u8],
    nodes: &[Loaded],
    structures: &[u8],
) -> Option<&'static SharedType> {
    use crate::threads::Arena;
    let structures: &'static [u8] = match PUBLISHED.with(|p| p.get()) {
        (p, len)
            if len == structures.len()
                && unsafe { std::slice::from_raw_parts(p as *const u8, len) } == structures =>
        unsafe { std::slice::from_raw_parts(p as *const u8, len) },
        _ => {
            let s = Arena::copy(structures)?;
            PUBLISHED.with(|p| p.set((s.as_ptr() as usize, s.len())));
            s
        }
    };
    let name = Arena::copy(name)?;
    let records = Arena::copy(records)?;
    let mut ids = Vec::with_capacity(nodes.iter().map(|n| n.id.len()).sum());
    for n in nodes {
        ids.extend_from_slice(&n.id);
    }
    let ids = Arena::copy(&ids)?;
    let size = (nodes.len() * 2).next_power_of_two().max(8);
    let index_ptr = Arena::alloc(size * 4)? as *mut u32;
    let index: &'static mut [u32] = unsafe { std::slice::from_raw_parts_mut(index_ptr, size) };
    index.fill(u32::MAX);
    let typ_ptr = Arena::alloc(std::mem::size_of::<SharedType>())? as *mut SharedType;
    let typ: &'static SharedType = unsafe { &*typ_ptr };
    let nodes_ptr =
        Arena::alloc(nodes.len().max(1) * std::mem::size_of::<SharedNode>())? as *mut SharedNode;
    let mut id_at = 0;
    for (k, n) in nodes.iter().enumerate() {
        let id = &ids[id_at..id_at + n.id.len()];
        id_at += n.id.len();
        unsafe {
            nodes_ptr.add(k).write(SharedNode {
                id,
                rec: &records[n.at as usize..(n.at + n.len) as usize],
                typ,
                counter: n.counter,
                kind: n.kind,
            });
        }
        // (the first of an id is the one found, as for a type of the engine's own)
        let mut i = hash(id) as usize & (size - 1);
        loop {
            match index[i] {
                u32::MAX => {
                    index[i] = k as u32;
                    break;
                }
                j if unsafe { (*nodes_ptr.add(j as usize)).id } == id => break,
                _ => i = (i + 1) & (size - 1),
            }
        }
    }
    unsafe {
        typ_ptr.write(SharedType {
            name,
            // (never a tick of the engine's own: caches by stamp tell its nodes apart)
            stamp: -1.0 - epoch(),
            structures,
            nodes: std::slice::from_raw_parts(nodes_ptr, nodes.len()),
            index,
        });
    }
    Some(typ)
}

/// A node's value encoded for the shared store (gv, a left-out field as `COLD`). None: it holds
/// something only one engine can read (a JS handle).
pub fn encode(v: &crate::val::Val, w: &mut crate::gv::Writer) -> Option<()> {
    use crate::val::Val;
    match v {
        Val::Cold => {
            w.tag(crate::gv::COLD);
        }
        Val::List(items) => {
            w.list(items.len());
            for i in items.iter() {
                encode(i, w)?;
            }
        }
        Val::Obj(o) => {
            w.obj(o.keys.len());
            for (k, v) in o.keys.iter().zip(o.vals.iter()) {
                w.str(k);
                encode(v, w)?;
            }
        }
        Val::Undef
        | Val::Null
        | Val::Bool(_)
        | Val::Num(_)
        | Val::Str(_)
        | Val::Date(_)
        | Val::BigInt(_) => w.val(v),
        Val::Node(_) | Val::Conn(_) | Val::Js(_) | Val::Promise(_) | Val::Error(_) => return None,
    }
    Some(())
}

/// Whether this engine reads a type of change tick `stamp` from the shared node store: it uses
/// the store (`goatly_set_shared`, the query workers' engines) and its thread changed no node of
/// the type since it started using it (until then, its nodes are those of the epoch).
pub fn shares(stamp: f64) -> bool {
    let (epoch, baseline) = CONFIG.with(|c| c.get());
    !epoch.is_nan() && stamp <= baseline
}

/// The epoch of the data the engines on this memory read: those of one epoch read the same nodes
/// (a thread changed none since its tick was `baseline`). NaN: the engine doesn't share.
pub fn set(epoch: f64, baseline: f64) {
    CONFIG.with(|c| c.set((epoch, baseline)))
}

fn epoch() -> f64 {
    CONFIG.with(|c| c.get().0)
}

thread_local! {
    static CONFIG: std::cell::Cell<(f64, f64)> = const { std::cell::Cell::new((f64::NAN, 0.0)) };
}
