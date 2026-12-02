//! Runtime values: what nodes hold (decoded from what JS sent), what resolvers return, and what
//! the executor completes. A string is WTF-8 bytes (JS strings may hold lone surrogates). A value
//! that only JS can hold (a class instance, a function, a Map, …) is a `Js` handle into the JS
//! side's handle table; dropping the last reference releases the handle there.

use std::cell::RefCell;
use std::rc::Rc;

pub type Str = Rc<[u8]>;

pub fn s(b: &[u8]) -> Str {
    Rc::from(b)
}

thread_local! {
    /// handles dropped since JS last asked (`goatly_released`)
    pub static RELEASED: RefCell<Vec<u32>> = const { RefCell::new(Vec::new()) };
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
        self.keys
            .iter()
            .position(|x| &x[..] == k)
            .map(|i| &self.vals[i])
    }
    pub fn push(&mut self, k: &[u8], v: Val) {
        self.keys.push(s(k));
        self.vals.push(v);
    }
}

/// a node of the store
#[derive(Debug)]
pub struct NodeRec {
    pub id: Str,
    pub ty: Str,
    pub obj: Rc<Obj>,
    /// `internal.counter` (NaN: none)
    pub counter: f64,
    /// the change tick of its type when it was loaded
    pub stamp: f64,
}

/// a page of a connection (`paginate` / `paginateIds`), read lazily
#[derive(Debug)]
pub struct Conn {
    /// the page's nodes
    pub items: Rc<[Rc<NodeRec>]>,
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
    Node(Rc<NodeRec>),
    Conn(Rc<Conn>),
    Js(Rc<Handle>),
    /// a pending promise (a list item a resolver returned): its handle
    Promise(u32),
    /// an Error instance (a list item, or what a resolver returned or threw)
    Error(Rc<Handle>),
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

/// a node's own property (`node[name]`), with `id` from the record
pub fn node_get(n: &NodeRec, name: &[u8]) -> Val {
    n.obj.get(name).cloned().unwrap_or(Val::Undef)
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

pub fn edges(items: &[Rc<NodeRec>]) -> Rc<[Val]> {
    let at = |i: usize| match items.get(i) {
        Some(n) => Val::Node(n.clone()),
        None => Val::Undef,
    };
    (0..items.len())
        .map(|i| {
            let mut o = Obj::default();
            o.push(b"node", at(i));
            o.push(b"next", at(i + 1));
            o.push(
                b"previous",
                if i == 0 { Val::Undef } else { at(i - 1) },
            );
            Val::Obj(Rc::new(o))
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
pub fn paginate_slice<T: Clone>(all: &[T], skip: f64, limit: &Val) -> Vec<T> {
    let lim = match limit {
        Val::Num(l) => Some(*l),
        _ => None,
    };
    if skip == 0.0 && lim.is_none() && !matches!(limit, Val::Num(_)) {
        return all.to_vec();
    }
    let len = all.len() as f64;
    let rel = |x: f64| -> usize {
        let x = if x.is_nan() { 0.0 } else { x.trunc() };
        let r = if x < 0.0 { (len + x).max(0.0) } else { x.min(len) };
        r as usize
    };
    let from = rel(skip);
    let to = match lim {
        Some(l) => rel(skip + l),
        None => all.len(),
    };
    if to <= from {
        return Vec::new();
    }
    all[from..to].to_vec()
}
