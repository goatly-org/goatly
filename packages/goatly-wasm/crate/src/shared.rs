//! The shared node store: the nodes of a type, loaded once for all engines on a shared memory
//! (the query workers of a build), in pages no thread's heap holds (`threads::pages`).
//!
//! A type is loaded by the first engine that reads it: it takes the type's entry (`LOADING`),
//! loads the nodes through its JS (the datastore's records, as for a type of its own), copies
//! them to pages of their own and publishes the table (`READY`). Engines that read the type
//! meanwhile wait for it; when the engine loading it is gone (its worker was terminated), one of
//! them takes the entry over. A published table never changes.
//!
//! An entry records which threads hold its table (a bit per thread slot): a thread holds it while
//! any of its values refers to one of the table's nodes (`Held`, counted by `Rc`). When the last
//! one lets go, the table is freed: its pages go to the free spans (`threads::give_free`), which
//! later tables and the threads' heaps take before they grow the memory. A thread that is gone
//! lets go of what it held when another one notices (`sweep`, `threads::cleanup`).
//!
//! Change ticks are each thread's own, so tables are by epoch (`set`): the main thread's tick when
//! it started the worker – workers of one epoch read the same data. A thread uses tables only for
//! types it changed no node of since its engine started (their tick is still at most the
//! baseline); a type it changed it loads for itself.
//!
//! A node is its datastore record (msgpackr, decoded with the record structures published with
//! it) or, where it has no record (or one with large fields, left out), its value as GV.

use crate::fx::FxHasher;
use std::cell::RefCell;
use std::hash::Hasher;
use std::rc::{Rc, Weak};
use std::sync::atomic::{AtomicPtr, AtomicU32, AtomicU64, AtomicUsize, Ordering::SeqCst};

/// how a shared node's fields are encoded
pub const MSGPACKR: u8 = 0;
pub const GV: u8 = 1;

/// a node of the shared store (its id and encoding are in its table's pages)
#[derive(Debug)]
pub struct SharedNode {
    pub id: &'static [u8],
    pub rec: &'static [u8],
    pub counter: f64,
    pub kind: u8,
}

/// the nodes of a type, as loaded by one of the engines of an epoch (`set`), in pages of its own
#[derive(Debug)]
pub struct SharedType {
    pub name: &'static [u8],
    pub stamp: f64,
    /// the record structures its msgpackr records are decoded with (GV, as JS sent them)
    pub structures: &'static [u8],
    pub nodes: &'static [SharedNode],
    /// node indexes by id hash (open addressing, `u32::MAX`: empty)
    index: &'static [u32],
    /// unique for every table (keys of decoded objects: a freed table's addresses are reused)
    pub serial: u32,
    /// its pages
    base: usize,
    size: usize,
}

pub fn hash(id: &[u8]) -> u64 {
    let mut h = FxHasher::default();
    h.write(id);
    h.finish()
}

impl SharedType {
    /// the index of a node by id
    pub fn get(&self, id: &[u8], h: u64) -> Option<u32> {
        let mask = self.index.len() - 1;
        let mut i = h as usize & mask;
        loop {
            let n = self.index[i];
            if n == u32::MAX {
                return None;
            }
            if self.nodes[n as usize].id == id {
                return Some(n);
            }
            i = (i + 1) & mask;
        }
    }
}

/// This thread's hold on a table: its nodes are readable while one is alive (`Node::Shared`).
#[derive(Debug)]
pub struct Held {
    table: &'static SharedType,
    entry: u32,
}

impl Held {
    pub fn table(&self) -> &SharedType {
        self.table
    }
    pub fn node(&self, i: u32) -> &SharedNode {
        &self.table.nodes[i as usize]
    }
}

impl Drop for Held {
    fn drop(&mut self) {
        let _ = HELD.try_with(|h| h.borrow_mut().remove(&self.entry));
        crate::msgpackr::forget_structures(self.table.structures);
        let (slot, _) = crate::threads::me();
        release(self.entry as usize, slot);
    }
}

thread_local! {
    /// the tables this thread holds, by entry
    static HELD: crate::NoDrop<RefCell<crate::fx::Map<u32, Weak<Held>>>> =
        crate::NoDrop::new(RefCell::new(Default::default()));
}

// ---- the table of types --------------------------------------------------------------------

const EMPTY: u32 = 0;
const LOADING: u32 = 1;
const READY: u32 = 2;

/// A type's entry: its key (epoch and name, claimed by the first thread that loads it), its state
/// word (`LOADING`: with the token of the thread loading or freeing it, `threads::token`), the
/// threads holding its table (a bit per slot) and its table.
struct Entry {
    state: AtomicU32,
    name_ptr: AtomicUsize,
    holders: AtomicU64,
    table: AtomicPtr<SharedType>,
}

const TYPES: usize = 1024;

static ENTRIES: [Entry; TYPES] = [const {
    Entry {
        state: AtomicU32::new(EMPTY),
        name_ptr: AtomicUsize::new(0),
        holders: AtomicU64::new(0),
        table: AtomicPtr::new(std::ptr::null_mut()),
    }
}; TYPES];

/// bytes of the tables published
pub static TABLE_BYTES: AtomicU64 = AtomicU64::new(0);

static NEXT_SERIAL: AtomicU32 = AtomicU32::new(1);

fn status(w: u32) -> u32 {
    w & 3
}

fn loading_by_me() -> u32 {
    crate::threads::token() << 2 | LOADING
}

fn bit(slot: u32) -> u64 {
    1u64 << (slot & 63)
}

/// a type's key as the arena keeps it: its length (u32) and its bytes
fn entry_name(p: usize) -> &'static [u8] {
    unsafe {
        let len = *(p as *const u32) as usize;
        std::slice::from_raw_parts((p + 4) as *const u8, len)
    }
}

/// waits while the entry is loaded or freed by a thread that is alive; returns its state then
fn settle(e: &Entry) -> u32 {
    loop {
        let w = e.state.load(SeqCst);
        if status(w) != LOADING || !crate::threads::token_alive(w >> 2) {
            return w;
        }
        crate::host::wait(&e.state, w, 20.0);
    }
}

/// Lets go of a slot's hold on an entry's table: freed when it was the last one.
fn release(i: usize, slot: u32) {
    let e = &ENTRIES[i];
    let b = bit(slot);
    let prev = e.holders.fetch_and(!b, SeqCst);
    if prev & b == 0 || prev & !b != 0 {
        return;
    }
    let w = e.state.load(SeqCst);
    if status(w) != READY
        || e.state
            .compare_exchange(w, loading_by_me(), SeqCst, SeqCst)
            .is_err()
    {
        return;
    }
    // (a thread that took hold meanwhile keeps it: see `get_or_load`)
    if e.holders.load(SeqCst) != 0 {
        e.state.store(READY, SeqCst);
        return;
    }
    let t = e.table.swap(std::ptr::null_mut(), SeqCst);
    if !t.is_null() {
        let (base, size) = unsafe { ((*t).base, (*t).size) };
        TABLE_BYTES.fetch_sub(size as u64, SeqCst);
        crate::threads::give_free(base, size);
    }
    e.state.store(EMPTY, SeqCst);
}

/// Lets go of what the (gone) thread of a slot held.
pub fn release_slot(slot: u32) {
    let b = bit(slot);
    for (i, e) in ENTRIES.iter().enumerate() {
        if e.holders.load(SeqCst) & b != 0 {
            release(i, slot);
        }
    }
}

/// Lets go of what threads that are gone held (each engine calls it as it is entered).
pub fn sweep() {
    for (slot, state) in crate::threads::unswept() {
        crate::threads::cleanup(slot, Some(state), || release_slot(slot));
    }
}

/// The shared nodes of a type: published, or loaded with `load` (by this thread, when no other
/// one loads it). None: the type's nodes are not shared (the engine loads them for itself).
pub fn get_or_load(
    name: &[u8],
    load: impl FnOnce() -> Option<&'static SharedType>,
) -> Option<Rc<Held>> {
    // (a thread without a slot: others couldn't tell when it is gone while it loads or holds)
    let (slot, _) = crate::threads::me();
    if crate::threads::token() == crate::threads::UNKNOWN {
        return None;
    }
    // (entries are by epoch and name: engines of another epoch may read other data)
    let mut key = epoch().to_le_bytes().to_vec();
    key.extend_from_slice(name);
    let key = &key[..];
    let start = hash(key) as usize % TYPES;
    let mut i = start;
    let mut mine: usize = 0;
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
                mine = ptr as usize;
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
    if let Some(h) = HELD.with(|h| h.borrow().get(&(i as u32)).and_then(|w| w.upgrade())) {
        return Some(h);
    }
    let held = |t: &'static SharedType| {
        let h = Rc::new(Held {
            table: t,
            entry: i as u32,
        });
        HELD.with(|m| m.borrow_mut().insert(i as u32, Rc::downgrade(&h)));
        h
    };
    let b = bit(slot);
    let mut load = Some(load);
    loop {
        let w = settle(e);
        if status(w) == READY {
            // (the hold first, then the table: a thread freeing it sees the hold, or this one
            // sees it freed)
            e.holders.fetch_or(b, SeqCst);
            if status(settle(e)) == READY {
                return Some(held(unsafe { &*e.table.load(SeqCst) }));
            }
            e.holders.fetch_and(!b, SeqCst);
            continue;
        }
        // (empty, or its loader is gone: this thread loads it)
        if e.state
            .compare_exchange(w, loading_by_me(), SeqCst, SeqCst)
            .is_err()
        {
            continue;
        }
        let t = (load.take().unwrap())();
        if let Some(t) = t {
            e.holders.fetch_or(b, SeqCst);
            e.table
                .store(t as *const SharedType as *mut SharedType, SeqCst);
            e.state.store(READY, SeqCst);
        } else {
            e.state.store(EMPTY, SeqCst);
        }
        crate::host::notify(&e.state);
        return t.map(held);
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

/// Copies loaded nodes to pages of their own: the type's table. None: the memory couldn't grow.
pub fn build(
    name: &[u8],
    records: &[u8],
    nodes: &[Loaded],
    structures: &[u8],
) -> Option<&'static SharedType> {
    use std::mem::size_of;
    let size = (nodes.len() * 2).next_power_of_two().max(8);
    let ids_len: usize = nodes.iter().map(|n| n.id.len()).sum();
    let up = |x: usize| x.div_ceil(8) * 8;
    // (the table, its nodes, the index, then the bytes)
    let at_nodes = up(size_of::<SharedType>());
    let at_index = at_nodes + up(nodes.len() * size_of::<SharedNode>());
    let at_name = at_index + up(size * 4);
    let at_structures = at_name + name.len();
    let at_ids = at_structures + structures.len();
    let at_records = at_ids + ids_len;
    let total = (at_records + records.len()).div_ceil(crate::threads::PAGE) * crate::threads::PAGE;
    let base = crate::threads::pages(total)?;
    TABLE_BYTES.fetch_add(total as u64, SeqCst);
    unsafe {
        let p = base as *mut u8;
        let bytes = |at: usize, b: &[u8]| -> &'static [u8] {
            std::ptr::copy_nonoverlapping(b.as_ptr(), p.add(at), b.len());
            std::slice::from_raw_parts(p.add(at), b.len())
        };
        let name = bytes(at_name, name);
        let structures = bytes(at_structures, structures);
        let records = bytes(at_records, records);
        let index: &'static mut [u32] =
            std::slice::from_raw_parts_mut(p.add(at_index) as *mut u32, size);
        index.fill(u32::MAX);
        let nodes_ptr = p.add(at_nodes) as *mut SharedNode;
        let mut id_at = at_ids;
        for (k, n) in nodes.iter().enumerate() {
            let id = bytes(id_at, &n.id);
            id_at += n.id.len();
            nodes_ptr.add(k).write(SharedNode {
                id,
                rec: &records[n.at as usize..(n.at + n.len) as usize],
                counter: n.counter,
                kind: n.kind,
            });
            // (the first of an id is the one found, as for a type of the engine's own)
            let mut i = hash(id) as usize & (size - 1);
            loop {
                match index[i] {
                    u32::MAX => {
                        index[i] = k as u32;
                        break;
                    }
                    j if (*nodes_ptr.add(j as usize)).id == id => break,
                    _ => i = (i + 1) & (size - 1),
                }
            }
        }
        let typ = p as *mut SharedType;
        typ.write(SharedType {
            name,
            // (never a tick of the engine's own: caches by stamp tell its nodes apart)
            stamp: -1.0 - epoch(),
            structures,
            nodes: std::slice::from_raw_parts(nodes_ptr, nodes.len()),
            index,
            serial: NEXT_SERIAL.fetch_add(1, SeqCst),
            base,
            size: total,
        });
        Some(&*typ)
    }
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
pub fn enabled() -> bool {
    !epoch().is_nan()
}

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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::threads;

    fn table(name: &[u8]) -> Option<&'static SharedType> {
        let records = b"abcdef".repeat(20_000);
        let nodes: Vec<Loaded> = (0..3)
            .map(|k| Loaded {
                id: std::rc::Rc::from(format!("n{k}").as_bytes()),
                counter: k as f64,
                kind: GV,
                at: k * 2,
                len: 2,
            })
            .collect();
        build(name, &records, &nodes, b"")
    }

    fn bytes() -> (u64, u64) {
        (TABLE_BYTES.load(SeqCst), threads::FREE_BYTES.load(SeqCst))
    }

    #[test]
    fn tables_are_freed_when_no_thread_holds_them() {
        threads::init(0, 0);
        set(7.0, 0.0);
        let a = get_or_load(b"T", || table(b"T")).unwrap();
        assert_eq!(a.table().get(b"n1", hash(b"n1")), Some(1));
        assert_eq!(a.node(2).counter, 2.0);
        let size = bytes().0;
        assert!(size >= 120_000);
        // (another thread holds it too: not loaded again, and kept while it holds it)
        let (tx, rx) = std::sync::mpsc::channel::<()>();
        let (held_tx, held_rx) = std::sync::mpsc::channel::<u32>();
        let other = std::thread::spawn(move || {
            threads::init(0, 0);
            set(7.0, 0.0);
            let b = get_or_load(b"T", || panic!("loaded again")).unwrap();
            held_tx.send(b.table().serial).unwrap();
            rx.recv().unwrap();
            drop(b);
        });
        let serial = held_rx.recv().unwrap();
        assert_eq!(serial, a.table().serial);
        // (this thread's second hold is the same)
        let a2 = get_or_load(b"T", || panic!("loaded again")).unwrap();
        assert!(Rc::ptr_eq(&a, &a2));
        drop((a, a2));
        assert_eq!(bytes().0, size);
        tx.send(()).unwrap();
        other.join().unwrap();
        // (the last hold let go: its pages are free, and the next table takes them)
        assert_eq!(bytes().0, 0);
        let free = bytes().1;
        assert!(free >= size);
        let c = get_or_load(b"T", || table(b"T")).unwrap();
        assert_ne!(c.table().serial, serial);
        assert_eq!(bytes().1, free - size);
        drop(c);

        // a thread that is gone while it holds a table: let go of when another thread sweeps
        let gone = std::thread::spawn(|| {
            threads::init(0, 0);
            set(7.0, 0.0);
            let h = get_or_load(b"U", || table(b"U")).unwrap();
            std::mem::forget(h);
            threads::me()
        })
        .join()
        .unwrap();
        assert_eq!(bytes().0, size);
        unsafe { (*threads::state_ptr(gone.0)).store(gone.1 & !3 | threads::GONE, SeqCst) };
        sweep();
        assert_eq!(bytes().0, 0);
    }
}
