//! The engine's copy of the nodes it reads, loaded from goatly's datastore through JS: all nodes
//! of a type at once (queries over a type) or one node by id (links, lookups by id).
//!
//! Freshness follows goatly's per-type change ticks (`getTypesTick`): each entry into the engine
//! passes the global tick; while it is unchanged everything loaded is current, without a call.
//! Otherwise a type's tick is asked once per entry and what was loaded at an older tick is loaded
//! again.

use crate::fx::Map as HashMap;
use crate::gv::Writer;
use crate::host::{self, Op};
use crate::val::{Body, NodeRec, Str, Val};
use std::rc::Rc;

struct TypeData {
    stamp: f64,
    nodes: Rc<[Rc<NodeRec>]>,
}

#[derive(Clone)]
struct NodeEntry {
    rec: Option<Rc<NodeRec>>,
    /// the global tick it was last known current at
    tick: f64,
}

struct SetData {
    stamps: Vec<f64>,
    nodes: Rc<[Rc<NodeRec>]>,
}

/// nodes loaded by id (slim, not with their type): at most this many bytes (as encoded)
const LOOSE_BYTES: usize = 16 << 20;

pub struct Store {
    /// the global change tick of the current entry
    pub tick: f64,
    /// per type: its tick, asked during this entry
    checked: HashMap<Str, f64>,
    types: HashMap<Str, TypeData>,
    nodes: HashMap<Str, NodeEntry>,
    sets: HashMap<Vec<Str>, SetData>,
    /// nodes loaded by id (whole), oldest out first
    loose: crate::lru::Bounded<NodeEntry>,
}

impl Default for Store {
    fn default() -> Self {
        Store {
            tick: 0.0,
            checked: HashMap::default(),
            types: HashMap::default(),
            nodes: HashMap::default(),
            sets: HashMap::default(),
            loose: crate::lru::Bounded::new(LOOSE_BYTES),
        }
    }
}

/// A node of an answer. `raw`: the record it was decoded from (in the answer's records), kept
/// instead of the decoded object.
pub fn node_of(v: Val, raw: Option<(&Rc<[u8]>, Raw)>, stamp: f64) -> Option<Rc<NodeRec>> {
    let o = match v {
        Val::Obj(o) => o,
        _ => return None,
    };
    let id = match o.get(b"id") {
        Some(Val::Str(s)) => s.clone(),
        _ => return None,
    };
    let (ty, counter) = match o.get(b"internal") {
        Some(Val::Obj(i)) => (
            match i.get(b"type") {
                Some(Val::Str(t)) => t.clone(),
                _ => return None,
            },
            match i.get(b"counter") {
                Some(Val::Num(c)) => *c,
                _ => f64::NAN,
            },
        ),
        _ => return None,
    };
    let body = match raw {
        Some((buf, (at, len))) => Body::raw(buf.clone(), at, len),
        None => Body::Obj(o),
    };
    Some(Rc::new(NodeRec {
        id,
        ty,
        counter,
        stamp,
        body,
    }))
}

/// where a node's record is in the records of its answer
pub type Raw = (u32, u32);

/// a node of an answer: decoded (with its record where it is kept), or one JS must send encoded
/// as a value (`msgpackr::Error`)
pub enum Item {
    Node(Val, Option<Raw>),
    Js(Str),
}

/// The nodes of an answer from `r` on: values, raw records (decoded here) and structure updates.
/// The records of nodes without large fields (nothing left out of them) are copied to `records`:
/// the nodes keep those instead of their decoded objects.
pub fn read_items(r: &mut crate::gv::Reader, slim: bool, records: &mut Vec<u8>) -> Vec<Item> {
    let mut out = Vec::new();
    while !r.done() {
        match r.b[r.p] {
            crate::gv::STRUCTS => {
                r.p += 1;
                match r.val() {
                    Ok(v) => crate::msgpackr::set_structures(&v),
                    Err(_) => break,
                }
            }
            crate::gv::RAW => {
                r.p += 1;
                let (id, bytes) = match (r.string(), r.bytes()) {
                    (Ok(id), Ok(b)) => (id, b),
                    _ => break,
                };
                match crate::msgpackr::decode_node(bytes, slim) {
                    Ok(v) => {
                        let whole = match &v {
                            Val::Obj(o) => !o.vals.iter().any(|v| matches!(v, Val::Cold)),
                            _ => false,
                        };
                        let raw = whole.then(|| {
                            let at = records.len() as u32;
                            records.extend_from_slice(bytes);
                            (at, bytes.len() as u32)
                        });
                        out.push(Item::Node(v, raw))
                    }
                    Err(_) => out.push(Item::Js(Rc::from(id))),
                }
            }
            _ => match r.val() {
                Ok(v) => out.push(Item::Node(v, None)),
                Err(_) => break,
            },
        }
    }
    out
}

/// The first value of an answer: its stamp – None when JS threw (`host::failed`: the read fails
/// the field that made it, and nothing it read is cached).
fn stamp_or_failure(r: &mut crate::gv::Reader) -> Option<f64> {
    let v = r.val().ok();
    match v {
        Some(ref e) if host::failed(e) => None,
        v => Some(stamp_of(v.as_ref())),
    }
}

/// a node JS sends as a value (a raw record the decoder can't read: a Map, a cycle, …); None: the
/// read failed
pub fn load_node_value(id: &[u8], slim: bool) -> Option<(f64, Option<Val>)> {
    let mut w = Writer::new();
    w.str(id).bool(slim).bool(false);
    host::call_with(Op::LoadNode, &w.b, |out| {
        let mut r = crate::gv::Reader::new(out);
        let stamp = stamp_or_failure(&mut r)?;
        let v = r.val().ok().filter(|v| !v.is_nil());
        Some((stamp, v))
    })
}

/// a node by id (raw or as a value, as JS answers), its type's stamp and the answer's size; None:
/// the read failed
pub fn load_node(id: &[u8], slim: bool) -> Option<(f64, Option<(Val, Option<Rc<[u8]>>)>, usize)> {
    let mut w = Writer::new();
    w.str(id).bool(slim).bool(true);
    let mut records = Vec::new();
    let (stamp, item, len) = host::call_with(Op::LoadNode, &w.b, |out| {
        let mut r = crate::gv::Reader::new(out);
        let stamp = stamp_or_failure(&mut r)?;
        Some((
            stamp,
            read_items(&mut r, slim, &mut records).into_iter().next(),
            out.len(),
        ))
    })?;
    let v = match item {
        Some(Item::Node(v, raw)) if !v.is_nil() => Some((v, raw.map(|_| Rc::from(records)))),
        Some(Item::Js(id)) => load_node_value(&id, slim)?.1.map(|v| (v, None)),
        _ => None,
    };
    Some((stamp, v, len))
}

fn stamp_of(v: Option<&Val>) -> f64 {
    match v {
        Some(Val::Num(x)) => *x,
        _ => f64::NAN,
    }
}

impl Store {
    /// a new entry into the engine, at goatly's global change tick
    pub fn enter(&mut self, tick: f64) {
        if tick != self.tick {
            self.tick = tick;
            self.checked.clear();
        }
    }

    /// drops everything (another datastore, a reset)
    pub fn clear(&mut self) {
        self.forget_nodes();
        crate::msgpackr::clear_structures();
    }

    /// drops the nodes loaded (after a read that failed: what was read with it is not current)
    pub fn forget_nodes(&mut self) {
        self.checked.clear();
        self.types.clear();
        self.nodes.clear();
        self.sets.clear();
        self.loose.clear();
        crate::val::clear_whole();
        crate::val::clear_decoded();
    }

    /// the change tick of a type, now
    pub fn type_stamp(&mut self, ty: &Str) -> f64 {
        if let Some(&s) = self.checked.get(ty) {
            return s;
        }
        let mut w = Writer::new();
        w.str(ty);
        let s = match host::call_val(Op::TypeStamp, &w) {
            Val::Num(x) => x,
            e => {
                host::failed(&e);
                f64::NAN
            }
        };
        self.checked.insert(ty.clone(), s);
        s
    }

    /// the stamps of types, for caches of values of their nodes
    pub fn stamps(&mut self, types: &[Str]) -> Vec<f64> {
        types.iter().map(|t| self.type_stamp(t)).collect()
    }

    /// all nodes of a type, in the datastore's order
    pub fn type_nodes(&mut self, ty: &Str) -> Rc<[Rc<NodeRec>]> {
        let stamp = self.type_stamp(ty);
        if let Some(t) = self.types.get(ty) {
            if t.stamp == stamp {
                return t.nodes.clone();
            }
        }
        let mut out = Vec::new();
        let mut loaded_stamp = stamp;
        let mut chunk = 0u32;
        // (a read that failed: what was read is returned, not cached; the field fails, see
        // `host::failed`)
        let mut complete = true;
        loop {
            let mut w = Writer::new();
            w.str(ty).num(chunk as f64);
            let mut records = Vec::new();
            let answer = host::call_with(Op::LoadType, &w.b, |answer| {
                let mut r = crate::gv::Reader::new(answer);
                let stamp = stamp_or_failure(&mut r)?;
                let done = !matches!(r.val(), Ok(Val::Bool(false)));
                Some((stamp, done, read_items(&mut r, true, &mut records)))
            });
            let records: Rc<[u8]> = records.into();
            let Some((stamp, done, items)) = answer else {
                complete = false;
                break;
            };
            if chunk == 0 {
                loaded_stamp = stamp;
            }
            for item in items {
                let v = match item {
                    Item::Node(v, raw) => Some((v, raw)),
                    Item::Js(id) => match load_node_value(&id, true) {
                        Some((_, v)) => v.map(|v| (v, None)),
                        None => {
                            complete = false;
                            None
                        }
                    },
                };
                if let Some(n) =
                    v.and_then(|(v, raw)| node_of(v, raw.map(|r| (&records, r)), loaded_stamp))
                {
                    out.push(n);
                }
            }
            if done {
                break;
            }
            chunk += 1;
        }
        if !complete {
            return out.into();
        }
        let tick = self.tick;
        for n in &out {
            self.nodes.insert(
                n.id.clone(),
                NodeEntry {
                    rec: Some(n.clone()),
                    tick,
                },
            );
        }
        let nodes: Rc<[Rc<NodeRec>]> = out.into();
        self.checked.insert(ty.clone(), loaded_stamp);
        self.types.insert(
            ty.clone(),
            TypeData {
                stamp: loaded_stamp,
                nodes: nodes.clone(),
            },
        );
        nodes
    }

    /// The nodes of types (an interface's or union's): in the datastore's order for one type,
    /// else by `internal.counter`.
    pub fn set_nodes(&mut self, types: &[Str]) -> Rc<[Rc<NodeRec>]> {
        if types.len() == 1 {
            return self.type_nodes(&types[0]);
        }
        let stamps = self.stamps(types);
        if let Some(s) = self.sets.get(types) {
            if s.stamps == stamps {
                return s.nodes.clone();
            }
        }
        let mut all: Vec<Rc<NodeRec>> = Vec::new();
        for t in types {
            all.extend(self.type_nodes(t).iter().cloned());
        }
        // (`(a.internal.counter ?? 0) - (b.internal.counter ?? 0)`, V8's sort)
        let counter = |n: &Rc<NodeRec>| if n.counter.is_nan() { 0.0 } else { n.counter };
        crate::timsort::sort(&mut all, |a, b| {
            let d = counter(a) - counter(b);
            if d < 0.0 {
                -1
            } else if d > 0.0 {
                1
            } else {
                0
            }
        });
        let nodes: Rc<[Rc<NodeRec>]> = all.into();
        let stamps = self.stamps(types);
        if self.sets.len() > 256 {
            self.sets.clear();
        }
        self.sets.insert(
            types.to_vec(),
            SetData {
                stamps,
                nodes: nodes.clone(),
            },
        );
        nodes
    }

    /// a node by id (`getNode(id)`): of a loaded type (slim), or loaded by id (whole)
    pub fn node(&mut self, id: &[u8]) -> Option<Rc<NodeRec>> {
        let tick = self.tick;
        // (a node of a loaded type, current while its type is)
        if let Some(e) = self.nodes.get(id) {
            if let Some(r) = e.rec.clone() {
                if e.tick == tick || self.type_stamp(&r.ty) == r.stamp {
                    if let Some(e) = self.nodes.get_mut(id) {
                        e.tick = tick;
                    }
                    return Some(r);
                }
            }
        }
        if let Some(e) = self.loose.get(id) {
            if e.tick == tick {
                return e.rec;
            }
            if let Some(r) = e.rec.clone() {
                if self.type_stamp(&r.ty) == r.stamp {
                    self.loose.insert(
                        Rc::from(id),
                        NodeEntry {
                            rec: Some(r.clone()),
                            tick,
                        },
                        64,
                    );
                    return Some(r);
                }
            }
        }
        // (slim: a field it reads that was left out comes from the whole node, see `node_get`)
        // (a read that failed is not cached: the field fails, see `host::failed`)
        let (stamp, v, bytes) = load_node(id, true)?;
        let rec = v.and_then(|(v, raw)| {
            let len = raw.as_ref().map_or(0, |r| r.len() as u32);
            node_of(v, raw.as_ref().map(|r| (r, (0, len))), stamp)
        });
        let out_len = bytes;
        if let Some(rec) = &rec {
            self.checked.entry(rec.ty.clone()).or_insert(stamp);
        }
        self.loose.insert(
            Rc::from(id),
            NodeEntry {
                rec: rec.clone(),
                tick,
            },
            out_len + 64,
        );
        rec
    }

    pub fn node_count(&self) -> usize {
        self.nodes.len() + self.loose.len()
    }
}
