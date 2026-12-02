//! The engine's copy of the nodes it reads, loaded from goatly's datastore through JS: all nodes
//! of a type at once (queries over a type) or one node by id (links, lookups by id).
//!
//! Freshness follows goatly's per-type change ticks (`getTypesTick`): each entry into the engine
//! passes the global tick; while it is unchanged everything loaded is current, without a call.
//! Otherwise a type's tick is asked once per entry and what was loaded at an older tick is loaded
//! again.

use crate::fx::Map as HashMap;
use crate::gv::{Interner, Writer};
use crate::host::{self, Op};
use crate::val::{NodeRec, Str, Val};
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
const LOOSE_BYTES: usize = 64 << 20;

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
    pub intern: Interner,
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
            intern: Interner,
        }
    }
}

pub fn node_of(v: Val, stamp: f64, slim: bool) -> Option<Rc<NodeRec>> {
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
    Some(Rc::new(NodeRec {
        id,
        ty,
        obj: o,
        counter,
        stamp,
        slim,
    }))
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
        self.checked.clear();
        self.types.clear();
        self.nodes.clear();
        self.sets.clear();
        self.loose.clear();
        crate::val::clear_whole();
        self.intern = Interner;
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
            _ => f64::NAN,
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
        loop {
            let mut w = Writer::new();
            w.str(ty).num(chunk as f64);
            let mut vals = host::call_vals(Op::LoadType, &w, &mut self.intern).into_iter();
            if chunk == 0 {
                loaded_stamp = stamp_of(vals.next().as_ref());
            } else {
                vals.next();
            }
            let done = !matches!(vals.next(), Some(Val::Bool(false)));
            for v in vals {
                if let Some(n) = node_of(v, loaded_stamp, true) {
                    out.push(n);
                }
            }
            if done {
                break;
            }
            chunk += 1;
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
        let mut w = Writer::new();
        w.str(id).bool(true);
        let out = host::call(Op::LoadNode, &w.b);
        let mut r = crate::gv::Reader::new(&out);
        let stamp = stamp_of(r.val(&mut self.intern).ok().as_ref());
        let rec = r
            .val(&mut self.intern)
            .ok()
            .and_then(|v| node_of(v, stamp, true));
        if let Some(rec) = &rec {
            self.checked.entry(rec.ty.clone()).or_insert(stamp);
        }
        self.loose.insert(
            Rc::from(id),
            NodeEntry {
                rec: rec.clone(),
                tick,
            },
            out.len() + 64,
        );
        rec
    }

    pub fn node_count(&self) -> usize {
        self.nodes.len() + self.loose.len()
    }
}
