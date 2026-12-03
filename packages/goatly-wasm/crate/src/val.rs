//! Runtime values: what nodes hold (decoded from what JS sent), what resolvers return, and what
//! the executor completes. A string is WTF-8 bytes (JS strings may hold lone surrogates). A value
//! that only JS can hold (a class instance, a function, a Map, …) is a `Js` handle into the JS
//! side's handle table; dropping the last reference releases the handle there.

use crate::shared::Held;
use std::cell::RefCell;
use std::rc::Rc;

pub type Str = Rc<[u8]>;

pub fn s(b: &[u8]) -> Str {
    Rc::from(b)
}

thread_local! {
    /// handles dropped since JS last asked (`goatly_released`)
    pub static RELEASED: crate::NoDrop<RefCell<Vec<u32>>> =
        const { crate::NoDrop::new(RefCell::new(Vec::new())) };
}

/// a value in the JS side's handle table (released when dropped)
#[derive(Debug)]
pub struct Handle(pub u32);

impl Drop for Handle {
    fn drop(&mut self) {
        let id = self.0;
        RELEASED.with(|r| r.borrow_mut().push(id));
    }
}

/// a plain object: keys in JS order
#[derive(Debug, Default)]
pub struct Obj {
    pub keys: Vec<Str>,
    pub vals: Vec<Val>,
}

impl Obj {
    pub fn get(&self, k: &[u8]) -> Option<&Val> {
        // (keys and field names are interned: the same allocation, found without comparing bytes)
        let p = k.as_ptr();
        if let Some(i) = self
            .keys
            .iter()
            .position(|x| x.as_ptr() == p && x.len() == k.len())
        {
            return Some(&self.vals[i]);
        }
        self.keys
            .iter()
            .position(|x| &x[..] == k)
            .map(|i| &self.vals[i])
    }
    pub fn push(&mut self, k: &[u8], v: Val) {
        self.keys.push(crate::gv::intern(k));
        self.vals.push(v);
    }
}

/// a node of the store
#[derive(Debug)]
pub struct NodeRec {
    pub id: Str,
    pub ty: Str,
    /// `internal.counter` (NaN: none)
    pub counter: f64,
    /// the change tick of its type when it was loaded
    pub stamp: f64,
    pub body: Body,
}

/// what a node holds of its fields
#[derive(Debug)]
pub enum Body {
    /// decoded: from a value JS sent, or a slim node (loaded with all nodes of its type) whose
    /// large fields are `Cold`
    Obj(Rc<Obj>),
    /// the datastore's encoded record (msgpackr, a record without large fields): decoded when a
    /// field is read, the decoded object kept in a bounded cache (`DECODED`). Encoded, a node
    /// takes a fraction of its decoded size.
    Raw {
        /// the records of the answer it came in (one allocation for all of them)
        buf: Rc<[u8]>,
        at: u32,
        len: u32,
        serial: u64,
    },
}

thread_local! {
    static NEXT_SERIAL: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

impl Body {
    pub fn raw(buf: Rc<[u8]>, at: u32, len: u32) -> Body {
        let serial = NEXT_SERIAL.with(|n| {
            let s = n.get();
            n.set(s + 1);
            s
        });
        Body::Raw {
            buf,
            at,
            len,
            serial,
        }
    }
}

impl NodeRec {
    /// its fields (a slim node's large ones `Cold`)
    pub fn obj(&self) -> Rc<Obj> {
        match &self.body {
            Body::Obj(o) => o.clone(),
            Body::Raw {
                buf,
                at,
                len,
                serial,
            } => decoded(*serial, || {
                crate::msgpackr::decode_node(&buf[*at as usize..(*at + *len) as usize], false)
            }),
        }
    }
}

/// a node: one this thread loaded, or one of the shared node store (`shared.rs`)
#[derive(Debug, Clone)]
pub enum Node {
    Local(Rc<NodeRec>),
    /// a node of a shared table (this thread holds it while the node is alive) and its index
    Shared(Rc<Held>, u32),
}

impl Node {
    pub fn id(&self) -> &[u8] {
        match self {
            Node::Local(n) => &n.id,
            Node::Shared(t, i) => t.node(*i).id,
        }
    }
    /// its id as a string value
    pub fn id_str(&self) -> Str {
        match self {
            Node::Local(n) => n.id.clone(),
            Node::Shared(t, i) => s(t.node(*i).id),
        }
    }
    /// its type's name
    pub fn ty(&self) -> &[u8] {
        match self {
            Node::Local(n) => &n.ty,
            Node::Shared(t, _) => t.table().name,
        }
    }
    /// whether it is of one of these types
    pub fn of(&self, types: &[Str]) -> bool {
        let ty = self.ty();
        types.iter().any(|t| &t[..] == ty)
    }
    /// `internal.counter` (NaN: none)
    pub fn counter(&self) -> f64 {
        match self {
            Node::Local(n) => n.counter,
            Node::Shared(t, i) => t.node(*i).counter,
        }
    }
    /// the change tick of its type when it was loaded
    pub fn stamp(&self) -> f64 {
        match self {
            Node::Local(n) => n.stamp,
            Node::Shared(t, _) => t.table().stamp,
        }
    }
    /// its fields (a slim node's large ones `Cold`)
    pub fn obj(&self) -> Rc<Obj> {
        match self {
            Node::Local(n) => n.obj(),
            // (keys of their own: serials of local nodes stay far below)
            Node::Shared(t, i) => {
                let n = t.node(*i);
                let key = 1 << 63 | (t.table().serial as u64) << 32 | *i as u64;
                decoded(key, || match n.kind {
                    crate::shared::GV => crate::gv::Reader::new(n.rec).val().map_err(|_| ()),
                    _ => {
                        crate::msgpackr::decode_shared(n.rec, t.table().structures).map_err(|_| ())
                    }
                })
            }
        }
    }
    /// the same node object
    pub fn same(&self, other: &Node) -> bool {
        match (self, other) {
            (Node::Local(a), Node::Local(b)) => Rc::ptr_eq(a, b),
            (Node::Shared(a, i), Node::Shared(b, j)) => Rc::ptr_eq(a, b) && i == j,
            _ => false,
        }
    }
}

/// the decoded objects of raw nodes, by serial: at most this many bytes (estimated)
const DECODED_BYTES: usize = 24 << 20;

#[derive(Default)]
struct Decoded {
    objs: crate::fx::Map<u64, Rc<Obj>>,
    /// serials and their estimated sizes, oldest first
    order: std::collections::VecDeque<(u64, usize)>,
    bytes: usize,
}

thread_local! {
    static DECODED: crate::NoDrop<RefCell<Decoded>> = crate::NoDrop::new(RefCell::new(Decoded::default()));
}

fn decoded<E>(serial: u64, decode: impl FnOnce() -> Result<Val, E>) -> Rc<Obj> {
    if let Some(o) = DECODED.with(|d| d.borrow().objs.get(&serial).cloned()) {
        return o;
    }
    // (it was decoded when it was loaded, with the same record structures)
    let o = match decode() {
        Ok(Val::Obj(o)) => o,
        _ => Rc::new(Obj::default()),
    };
    // (a decoded object takes about 4 times its record; estimated from its fields' count)
    let size = o.keys.len() * 48 + 64;
    DECODED.with(|d| {
        let mut d = d.borrow_mut();
        d.objs.insert(serial, o.clone());
        d.order.push_back((serial, size));
        d.bytes += size;
        while d.bytes > DECODED_BYTES {
            let Some((s, n)) = d.order.pop_front() else {
                break;
            };
            d.objs.remove(&s);
            d.bytes -= n;
        }
    });
    o
}

/// drops the decoded objects of raw nodes
pub fn clear_decoded() {
    DECODED.with(|d| *d.borrow_mut() = Decoded::default());
}

/// a page of a connection (`paginate` / `paginateIds`), read lazily
#[derive(Debug)]
pub struct Conn {
    /// the page's nodes
    pub items: Rc<[Node]>,
    pub total: usize,
    /// `skip ?? 0`
    pub skip: f64,
    /// `limit` as given (undefined, null or a number)
    pub limit: Val,
    /// a group of `group(field)`: (field, fieldValue)
    pub group: Option<(Str, Str)>,
}

#[derive(Debug, Clone)]
pub enum Val {
    Undef,
    Null,
    Bool(bool),
    Num(f64),
    Str(Str),
    /// a Date (its time value: NaN for an invalid date)
    Date(f64),
    /// a BigInt (its decimal digits, with a leading "-" when negative)
    BigInt(Str),
    List(Rc<[Val]>),
    Obj(Rc<Obj>),
    Node(Node),
    Conn(Rc<Conn>),
    Js(Rc<Handle>),
    /// a pending promise (a list item a resolver returned): its handle
    Promise(u32),
    /// an Error instance (a list item, or what a resolver returned or threw)
    Error(Rc<Handle>),
    /// a large field of a slim node, left out (read from the whole node: `node_get`)
    Cold,
}

impl Val {
    #[inline]
    pub fn is_nil(&self) -> bool {
        matches!(self, Val::Null | Val::Undef)
    }
    pub fn str(b: &[u8]) -> Val {
        Val::Str(s(b))
    }
    /// whether JS `typeof v === "object" && v !== null` (or a function)
    pub fn is_object_like(&self) -> bool {
        matches!(
            self,
            Val::Date(_) | Val::List(_) | Val::Obj(_) | Val::Node(_) | Val::Conn(_) | Val::Js(_)
        )
    }
    pub fn as_str(&self) -> Option<&[u8]> {
        match self {
            Val::Str(s) => Some(s),
            _ => None,
        }
    }
}

/// a node's own property (`node[name]`): a cold one from the whole node
pub fn node_get(n: &Node, name: &[u8]) -> Val {
    match n.obj().get(name) {
        Some(Val::Cold) => full_obj(n).get(name).cloned().unwrap_or(Val::Undef),
        Some(v) => v.clone(),
        None => Val::Undef,
    }
}

thread_local! {
    /// whole nodes of slim ones whose cold fields were read, by id (with the slim node's stamp)
    static WHOLE: crate::NoDrop<RefCell<crate::lru::Bounded<(f64, Rc<Obj>)>>> =
        crate::NoDrop::new(RefCell::new(crate::lru::Bounded::new(16 << 20)));
}

/// the whole node of a slim one (from goatly's datastore, kept in a bounded cache)
fn full_obj(n: &Node) -> Rc<Obj> {
    if let Some((stamp, o)) = WHOLE.with(|w| w.borrow().get(n.id())) {
        if stamp == n.stamp() {
            return o;
        }
    }
    // (a read that failed is not cached: the field fails, see `host::failed`)
    let Some((_, v, len)) = crate::store::load_node(n.id(), false) else {
        return Rc::new(Obj::default());
    };
    let obj = match v {
        Some((Val::Obj(o), _)) => o,
        _ => Rc::new(Obj::default()),
    };
    WHOLE.with(|w| {
        w.borrow_mut()
            .insert(n.id_str(), (n.stamp(), obj.clone()), len)
    });
    obj
}

/// drops the whole nodes kept for slim ones
pub fn clear_whole() {
    WHOLE.with(|w| w.borrow_mut().clear());
}

/// `source[name]` of a value held in Rust (None: a JS value, read through JS)
pub fn get_own(v: &Val, name: &[u8]) -> Option<Val> {
    Some(match v {
        Val::Obj(o) => o.get(name).cloned().unwrap_or(Val::Undef),
        Val::Node(n) => node_get(n, name),
        Val::Conn(c) => conn_get(c, name),
        Val::Js(_) => return None,
        _ => Val::Undef,
    })
}

/// the fields of a connection object as `paginate` builds them
pub fn conn_get(c: &Rc<Conn>, name: &[u8]) -> Val {
    match name {
        b"totalCount" => Val::Num(c.total as f64),
        b"nodes" => Val::List(c.items.iter().map(|n| Val::Node(n.clone())).collect()),
        b"edges" => Val::List(edges(&c.items)),
        b"pageInfo" => Val::Obj(Rc::new(page_info(c))),
        b"field" => match &c.group {
            Some((f, _)) => Val::Str(f.clone()),
            None => Val::Undef,
        },
        b"fieldValue" => match &c.group {
            Some((_, v)) => Val::Str(v.clone()),
            None => Val::Undef,
        },
        _ => Val::Undef,
    }
}

pub fn edges(items: &[Node]) -> Rc<[Val]> {
    let at = |i: usize| match items.get(i) {
        Some(n) => Val::Node(n.clone()),
        None => Val::Undef,
    };
    let keys = [b"node" as &[u8], b"next", b"previous"].map(crate::gv::intern);
    (0..items.len())
        .map(|i| {
            Val::Obj(Rc::new(Obj {
                keys: keys.to_vec(),
                vals: vec![
                    at(i),
                    at(i + 1),
                    if i == 0 { Val::Undef } else { at(i - 1) },
                ],
            }))
        })
        .collect()
}

/// `paginate`'s pageInfo
pub fn page_info(c: &Conn) -> Obj {
    let total = c.total as f64;
    let skip = c.skip;
    // (`limit ? … : …`: 0, null and undefined count as none)
    let limit = match c.limit {
        Val::Num(l) if l != 0.0 && !l.is_nan() => Some(l),
        _ => None,
    };
    let (current, page_count) = match limit {
        Some(l) => (
            (skip / l).ceil() + 1.0,
            (skip / l).ceil() + ((total - skip) / l).ceil(),
        ),
        None if skip != 0.0 => (2.0, 2.0),
        None => (1.0, 1.0),
    };
    let mut o = Obj::default();
    o.push(b"currentPage", Val::Num(current));
    o.push(b"hasPreviousPage", Val::Bool(current > 1.0));
    o.push(
        b"hasNextPage",
        Val::Bool(match limit {
            Some(l) => skip + l < total,
            None => false,
        }),
    );
    o.push(b"itemCount", Val::Num(c.items.len() as f64));
    o.push(b"pageCount", Val::Num(page_count));
    o.push(b"perPage", c.limit.clone());
    o.push(b"totalCount", Val::Num(total));
    o
}

/// `all.slice(skip, limit != null ? skip + limit : undefined)` when `skip || limit != null`
pub fn paginate_slice<T: Clone>(all: &Rc<[T]>, skip: f64, limit: &Val) -> Rc<[T]> {
    let lim = match limit {
        Val::Num(l) => Some(*l),
        _ => None,
    };
    if skip == 0.0 && lim.is_none() {
        return all.clone();
    }
    let len = all.len() as f64;
    let rel = |x: f64| -> usize {
        let x = if x.is_nan() { 0.0 } else { x.trunc() };
        let r = if x < 0.0 {
            (len + x).max(0.0)
        } else {
            x.min(len)
        };
        r as usize
    };
    let from = rel(skip);
    let to = match lim {
        Some(l) => rel(skip + l),
        None => all.len(),
    };
    if to <= from {
        return Rc::from(Vec::new());
    }
    all[from..to].into()
}
