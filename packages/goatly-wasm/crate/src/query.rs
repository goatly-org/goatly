//! The node query engine (`allX(filter, sort)`, `x(...)`, `nodeModel.findAll/findOne`): every
//! Gatsby filter operator, Gatsby 4 and 5 sorts, `eq` indexes and a result cache, with JS'
//! semantics where results depend on them (`===`, `ToNumber`, the relational operators).
//!
//! Filtering or sorting by a field with a resolver needs that resolver's values ("views"), which
//! only JS can compute: the query is then `Blocked` on a request; JS materializes the views of the
//! nodes (`views_put`) and the query runs again.

use crate::fx::{Map as HashMap, Set as HashSet};
use crate::gv::Writer;
use crate::host::{self, Op};
use crate::jsv::{self, compare_ascending, same_value_zero, strict_eq};
use crate::schema::Schema;
use crate::store::Store;
use crate::val::{s, Node, Obj, Str, Val};
use std::collections::VecDeque;
use std::rc::Rc;

const OPERATORS: [&[u8]; 10] = [
    b"eq", b"ne", b"in", b"nin", b"regex", b"glob", b"gt", b"gte", b"lt", b"lte",
];

#[derive(Clone, Debug)]
pub struct SortSpec {
    pub path: Vec<Str>,
    pub desc: bool,
}

/// data dependencies (node ids, node types queried as a whole)
#[derive(Default, Debug, Clone)]
pub struct Deps {
    pub nodes: Vec<Str>,
    pub conns: Vec<Str>,
}

pub struct Query {
    /// the queried type (an object, interface or union type)
    pub ty: Str,
    /// its node types
    pub types: Rc<[Str]>,
    pub filter: Val,
    pub sort: Val,
    pub first_only: bool,
}

pub struct Found {
    pub nodes: Rc<[Node]>,
    /// nodes and types read by resolvers to filter or sort
    pub deps: Option<Rc<Deps>>,
    pub sorted: bool,
}

pub struct Request {
    pub id: u32,
    pub ty: Str,
    pub types: Rc<[Str]>,
    pub filter: Val,
    pub sort: Val,
}

pub enum Outcome {
    Found(Found),
    Blocked(Request),
}

struct ViewSet {
    tick: f64,
    views: HashMap<Str, Val>,
    deps: Rc<Deps>,
    /// the views in the order of a node list (its address and length): no lookup per node
    aligned: Option<(usize, usize, Rc<[Val]>)>,
}

struct Cached {
    stamp: Vec<f64>,
    nodes: Rc<[Node]>,
    deps: Option<Rc<Deps>>,
}

#[derive(Default)]
pub struct Engine {
    /// value → positions in a node list, by (the list's scope: its types or view set, path)
    indexes: HashMap<(Vec<u8>, Vec<Str>), (Vec<f64>, Rc<HashMap<Key, Vec<u32>>>)>,
    results: HashMap<Vec<u8>, Cached>,
    /// the cached results' keys, oldest first
    order: VecDeque<Vec<u8>>,
    /// the nodes of all cached results
    result_items: usize,
    views: HashMap<Vec<u8>, ViewSet>,
    /// requests JS hasn't answered: id → the view set's key
    pending: HashMap<u32, Vec<u8>>,
    next_request: u32,
    /// `@dateformat` programs by (format string, locale)
    programs: HashMap<(Vec<u8>, Vec<u8>), Option<Rc<crate::date::Program>>>,
}

/// at most this many cached results, and this many nodes in them all (a result is a list of up to
/// all nodes of its types; with a filter value that differs per page, e.g. `id: { ne: $id }`, one
/// such list per page)
const MAX_RESULTS: usize = 1000;
const MAX_RESULT_ITEMS: usize = 4_000_000;

// ---- values ---------------------------------------------------------------------------------

/// `obj?.[key]` of a value held here (JS values have none the engine can see)
pub fn prop(v: &Val, key: &[u8]) -> Val {
    crate::val::get_own(v, key).unwrap_or(Val::Undef)
}

/// `getValueAt(obj, path)`: arrays are mapped, undefined dropped and the result flattened once
pub fn value_at(v: &Val, path: &[Str]) -> Val {
    let mut cur = v.clone();
    for (i, seg) in path.iter().enumerate() {
        if cur.is_nil() {
            return Val::Undef;
        }
        if let Val::List(items) = &cur {
            let rest = &path[i..];
            let mut out = Vec::new();
            for c in items.iter() {
                let x = value_at(c, rest);
                match x {
                    Val::Undef => {}
                    Val::List(l) => out.extend(l.iter().cloned()),
                    x => out.push(x),
                }
            }
            return Val::List(out.into());
        }
        cur = prop(&cur, seg);
    }
    cur
}

fn obj_entries(v: &Val) -> Vec<(Str, Val)> {
    match v {
        Val::Obj(o) => o.keys.iter().cloned().zip(o.vals.iter().cloned()).collect(),
        Val::List(l) => l
            .iter()
            .enumerate()
            .map(|(i, x)| (s(i.to_string().as_bytes()), x.clone()))
            .collect(),
        _ => Vec::new(),
    }
}

/// `typeof v === "object"` for values a filter holds
fn is_object(v: &Val) -> bool {
    matches!(v, Val::Obj(_) | Val::List(_) | Val::Date(_) | Val::Js(_))
}

fn is_operator_object(v: &Val) -> bool {
    match v {
        Val::Obj(o) => !o.keys.is_empty() && o.keys.iter().all(|k| OPERATORS.contains(&&k[..])),
        _ => false,
    }
}

// ---- sorts ----------------------------------------------------------------------------------

fn upper_is_desc(v: &Val) -> bool {
    let mut b = Vec::new();
    jsv::to_string(v, &mut b);
    b.eq_ignore_ascii_case(b"DESC")
}

fn split_legacy(f: &[u8]) -> Vec<Str> {
    // `f.split(/___|\./)`
    let mut out = Vec::new();
    let mut start = 0;
    let mut i = 0;
    while i < f.len() {
        if f[i] == b'.' {
            out.push(s(&f[start..i]));
            i += 1;
            start = i;
        } else if f[i..].starts_with(b"___") {
            out.push(s(&f[start..i]));
            i += 3;
            start = i;
        } else {
            i += 1;
        }
    }
    out.push(s(&f[start..]));
    out
}

/// `normalizeSort`: Gatsby 5 (`{frontmatter: {date: DESC}}`) and Gatsby 4 (`{fields, order}`)
pub fn normalize_sort(sort: &Val) -> Vec<SortSpec> {
    if !jsv::truthy(sort) {
        return Vec::new();
    }
    if let Val::Obj(o) = sort {
        if let Some(Val::List(fields)) = o.get(b"fields") {
            let orders: Vec<Val> = match o.get(b"order") {
                None | Some(Val::Undef) | Some(Val::Null) => Vec::new(),
                Some(Val::List(l)) => l.to_vec(),
                Some(v) => vec![v.clone()],
            };
            return fields
                .iter()
                .enumerate()
                .map(|(i, f)| {
                    let mut fb = Vec::new();
                    jsv::to_string(f, &mut fb);
                    let order = orders
                        .get(i)
                        .filter(|v| !v.is_nil())
                        .or_else(|| orders.first().filter(|v| !v.is_nil()));
                    SortSpec {
                        path: split_legacy(&fb),
                        desc: order.map(upper_is_desc).unwrap_or(false),
                    }
                })
                .collect();
        }
    }
    let mut out = Vec::new();
    fn walk(v: &Val, prefix: &[Str], out: &mut Vec<SortSpec>) {
        for (k, value) in obj_entries(v) {
            if value.is_nil() {
                continue;
            }
            let mut path = prefix.to_vec();
            path.push(k);
            match &value {
                Val::Str(_) => out.push(SortSpec {
                    path,
                    desc: upper_is_desc(&value),
                }),
                v if is_object(v) => walk(v, &path, out),
                _ => {}
            }
        }
    }
    let list: Vec<Val> = match sort {
        Val::List(l) => l.to_vec(),
        v => vec![v.clone()],
    };
    for x in list {
        if jsv::truthy(&x) && is_object(&x) {
            walk(&x, &[], &mut out);
        }
    }
    out
}

/// `fieldSelectorToPath`: `{frontmatter: {tags: SELECT}}` or `"frontmatter___tags"`
pub fn selector_path(v: &Val) -> Vec<Str> {
    if let Val::Str(f) = v {
        // ("___" → ".", then split by ".")
        let mut out = Vec::new();
        let mut start = 0;
        let mut i = 0;
        while i < f.len() {
            if f[i..].starts_with(b"___") {
                out.push(s(&f[start..i]));
                i += 3;
                start = i;
            } else if f[i] == b'.' {
                out.push(s(&f[start..i]));
                i += 1;
                start = i;
            } else {
                i += 1;
            }
        }
        out.push(s(&f[start..]));
        return out;
    }
    let mut parts = Vec::new();
    let mut cur = v.clone();
    loop {
        let next = match &cur {
            Val::Obj(o) => match o.keys.first() {
                Some(k) => {
                    parts.push(k.clone());
                    o.vals[0].clone()
                }
                None => break,
            },
            _ => break,
        };
        cur = next;
    }
    if parts.is_empty() {
        // ("".split(".") → [""])
        parts.push(s(b""));
    }
    parts
}

// ---- field trees ----------------------------------------------------------------------------

#[derive(Default, Debug)]
pub struct Tree {
    pub entries: Vec<(Str, Option<Tree>)>,
}

impl Tree {
    fn find(&mut self, k: &[u8]) -> Option<usize> {
        self.entries.iter().position(|(x, _)| &x[..] == k)
    }
    pub fn add_path(&mut self, path: &[Str]) {
        let mut cur = self;
        for (i, key) in path.iter().enumerate() {
            let last = i == path.len() - 1;
            let at = cur.find(key);
            if last {
                if at.is_none() {
                    cur.entries.push((key.clone(), None));
                }
                return;
            }
            let at = match at {
                Some(a) => {
                    if cur.entries[a].1.is_none() {
                        cur.entries[a].1 = Some(Tree::default());
                    }
                    a
                }
                None => {
                    cur.entries.push((key.clone(), Some(Tree::default())));
                    cur.entries.len() - 1
                }
            };
            cur = cur.entries[at].1.as_mut().unwrap();
        }
    }
    pub fn key(&self, out: &mut Vec<u8>) {
        for (i, (k, sub)) in self.entries.iter().enumerate() {
            if i > 0 {
                out.push(b',');
            }
            out.extend_from_slice(k);
            if let Some(sub) = sub {
                out.push(b'{');
                sub.key(out);
                out.push(b'}');
            }
        }
    }
}

fn filter_to_tree(filter: &Val, tree: &mut Tree, prefix: &[Str]) {
    if !is_object(filter) {
        return;
    }
    for (k, v) in obj_entries(filter) {
        if v.is_nil() {
            continue;
        }
        let mut path = prefix.to_vec();
        path.push(k);
        if is_operator_object(&v) {
            tree.add_path(&path);
        } else if let Some(em) = elem_match(&v) {
            tree.add_path(&path);
            filter_to_tree(&em, tree, &path);
        } else if is_object(&v) {
            filter_to_tree(&v, tree, &path);
        }
    }
}

fn elem_match(v: &Val) -> Option<Val> {
    match v {
        Val::Obj(o) => o.get(b"elemMatch").cloned(),
        _ => None,
    }
}

/// `treeNeedsResolve`: a field of the tree (on `ty`, or a type of its values) has a resolver
pub fn tree_needs_resolve(
    schema: &Schema,
    tree: &Tree,
    ty: u32,
    seen: &mut HashSet<Vec<u8>>,
) -> bool {
    let t = schema.ty(ty);
    if matches!(t.kind, crate::schema::Kind::Interface) {
        for &p in &t.possible {
            if tree_needs_resolve(schema, tree, p, seen) {
                return true;
            }
        }
    }
    if !t.has_fields() {
        return t.is_abstract();
    }
    for (k, sub) in &tree.entries {
        let def = match t.field(k) {
            Some(d) => d,
            None => continue,
        };
        if def.custom {
            return true;
        }
        if let Some(sub) = sub {
            let named = def.ty.named();
            let mut key = schema.ty(named).name.to_vec();
            key.push(b':');
            sub.key(&mut key);
            if !seen.insert(key) {
                continue;
            }
            let nt = schema.ty(named);
            if nt.is_abstract() {
                for &p in &nt.possible {
                    if tree_needs_resolve(schema, sub, p, seen) {
                        return true;
                    }
                }
            } else if tree_needs_resolve(schema, sub, named, seen) {
                return true;
            }
        }
    }
    false
}

/// whether every resolved field of the tree is an `@link` by id (the engine resolves those)
fn tree_native(schema: &Schema, tree: &Tree, ty: u32, seen: &mut HashSet<Vec<u8>>) -> bool {
    let t = schema.ty(ty);
    if t.is_abstract() {
        return t
            .possible
            .iter()
            .all(|&p| tree_native(schema, tree, p, seen));
    }
    if !t.has_fields() {
        return true;
    }
    for (k, sub) in &tree.entries {
        let def = match t.field(k) {
            Some(d) => d,
            None => continue,
        };
        if def.custom {
            match &def.r {
                crate::schema::Resolver::Link { types }
                    if !types.iter().any(|t| &t[..] == b"SitePage") => {}
                _ => return false,
            }
        }
        if let Some(sub) = sub {
            let named = def.ty.named();
            let mut key = schema.ty(named).name.to_vec();
            key.push(b':');
            sub.key(&mut key);
            if seen.insert(key) && !tree_native(schema, sub, named, seen) {
                return false;
            }
        }
    }
    true
}

/// `getNodeById` / `getNodesByIds` of a link (the ids read go to `deps`)
fn link_value(st: &mut Store, v: &Val, types: &[Str], deps: &mut HashSet<Str>) -> Val {
    let lookup = |st: &mut Store, id: &Val, deps: &mut HashSet<Str>| -> Option<Node> {
        let id = id.as_str()?;
        if !id.is_empty() {
            deps.insert(s(id));
        }
        st.node(id).filter(|n| n.of(types))
    };
    match v {
        v if v.is_nil() => Val::Null,
        Val::List(ids) => Val::List(
            ids.iter()
                .filter_map(|id| lookup(st, id, deps))
                .map(Val::Node)
                .collect(),
        ),
        v if !jsv::truthy(v) => Val::Null,
        v => lookup(st, v, deps).map(Val::Node).unwrap_or(Val::Null),
    }
}

/// The view of a value for a tree whose resolved fields are links (`tree_native`): as
/// materialize.ts computes it – the tree's fields, links resolved, nested trees on their values.
fn native_view(
    st: &mut Store,
    schema: &Schema,
    v: &Val,
    ty: Option<u32>,
    tree: &Tree,
    deps: &mut HashSet<Str>,
) -> Val {
    if let Val::List(items) = v {
        return Val::List(
            items
                .iter()
                .map(|x| native_view(st, schema, x, ty, tree, deps))
                .collect(),
        );
    }
    if !matches!(v, Val::Obj(_) | Val::Node(_)) {
        return v.clone();
    }
    let t = match ty.filter(|&t| schema.ty(t).has_fields()) {
        Some(t) => t,
        None => return v.clone(),
    };
    let mut out = Obj::default();
    for (k, sub) in &tree.entries {
        let own = prop(v, k);
        let def = match schema.ty(t).field(k) {
            Some(d) => d,
            None => {
                out.push(k, own);
                continue;
            }
        };
        let mut value = match &def.r {
            crate::schema::Resolver::Link { types } if def.custom => {
                link_value(st, &own, types, deps)
            }
            _ => own,
        };
        if let (Some(sub), false) = (sub, value.is_nil()) {
            let named = def.ty.named();
            let concrete = |x: &Val| -> Option<u32> {
                if !schema.ty(named).is_abstract() {
                    return Some(named);
                }
                match x {
                    Val::Node(n) => schema.type_named(n.ty()),
                    x => match prop(x, b"internal") {
                        i @ Val::Obj(_) => prop(&i, b"type")
                            .as_str()
                            .and_then(|n| schema.type_named(n)),
                        _ => None,
                    },
                }
            };
            value = match &value {
                Val::List(items) => Val::List(
                    items
                        .iter()
                        .map(|x| native_view(st, schema, x, concrete(x), sub, deps))
                        .collect(),
                ),
                x => native_view(st, schema, x, concrete(x), sub, deps),
            };
        }
        out.push(k, value);
    }
    Val::Obj(Rc::new(out))
}

// ---- filters --------------------------------------------------------------------------------

#[derive(Clone, PartialEq, Eq, Hash, Debug)]
pub enum Key {
    Undef,
    Null,
    Bool(bool),
    Num(u64),
    Str(Str),
    BigInt(Str),
}

pub fn key_of(v: &Val) -> Option<Key> {
    Some(match v {
        Val::Undef => Key::Undef,
        Val::Null => Key::Null,
        Val::Bool(b) => Key::Bool(*b),
        Val::Num(x) => Key::Num(if x.is_nan() {
            f64::NAN.to_bits()
        } else if *x == 0.0 {
            0f64.to_bits()
        } else {
            x.to_bits()
        }),
        Val::Str(s) => Key::Str(s.clone()),
        Val::BigInt(d) => Key::BigInt(d.clone()),
        _ => return None,
    })
}

struct Set {
    keys: HashSet<Key>,
    has_null: bool,
}

impl Set {
    fn new(fv: &Val) -> Set {
        let list: Vec<Val> = match fv {
            Val::List(l) => l.to_vec(),
            v => vec![v.clone()],
        };
        Set {
            has_null: list.iter().any(|v| matches!(v, Val::Null)),
            keys: list.iter().filter_map(key_of).collect(),
        }
    }
    fn has(&self, v: &Val) -> bool {
        key_of(v).is_some_and(|k| self.keys.contains(&k))
    }
}

enum Test {
    Eq(Val),
    In(Set),
    /// `ne` / `nin`: exactly the negation of `eq` / `in`
    Not(Box<Test>),
    /// `regex` / `glob`: tested by JS
    Host(Op, Val),
    /// `gt` / `gte` / `lt` / `lte`
    Cmp(fn(&Val, &Val) -> bool, Val),
}

enum Pred {
    All(Vec<Pred>),
    Leaf(Str, Vec<Test>),
    Elem(Str, Box<Pred>),
    Nested(Str, Box<Pred>),
}

fn loose_eq(a: &Val, b: &Val) -> bool {
    if matches!(b, Val::Null) {
        a.is_nil()
    } else {
        strict_eq(a, b)
    }
}

fn host_test(op: Op, pattern: &Val, x: &[u8]) -> bool {
    let mut w = Writer::new();
    w.val(pattern);
    w.str(x);
    let v = host::call_val(op, &w);
    !host::failed(&v) && matches!(v, Val::Bool(true))
}

fn some(v: &Val, mut f: impl FnMut(&Val) -> bool) -> bool {
    match v {
        Val::List(l) => l.iter().any(f),
        v => f(v),
    }
}

impl Test {
    fn test(&self, v: &Val) -> bool {
        match self {
            Test::Eq(fv) => match v {
                Val::List(l) => {
                    if matches!(fv, Val::Null) {
                        l.is_empty()
                    } else {
                        l.iter().any(|x| loose_eq(x, fv))
                    }
                }
                v => loose_eq(v, fv),
            },
            Test::In(set) => match v {
                v if v.is_nil() => set.has_null,
                Val::List(l) => l.iter().any(|x| set.has(x) || (set.has_null && x.is_nil())),
                v => set.has(v),
            },
            Test::Not(t) => !t.test(v),
            Test::Host(op, p) => some(v, |x| match x {
                Val::Str(s) => host_test(*op, p, s),
                _ => false,
            }),
            Test::Cmp(cmp, fv) => some(v, |x| !x.is_nil() && cmp(x, fv)),
        }
    }
}

fn compile_leaf(ops: &Val) -> Vec<Test> {
    let mut tests = Vec::new();
    for (op, fv) in obj_entries(ops) {
        if matches!(fv, Val::Undef) {
            continue;
        }
        tests.push(match &op[..] {
            b"eq" => Test::Eq(fv),
            b"ne" => Test::Not(Box::new(Test::Eq(fv))),
            b"in" => Test::In(Set::new(&fv)),
            b"nin" => Test::Not(Box::new(Test::In(Set::new(&fv)))),
            b"regex" => Test::Host(Op::Regex, fv),
            b"glob" => Test::Host(Op::Glob, fv),
            b"gt" => Test::Cmp(jsv::gt, fv),
            b"gte" => Test::Cmp(jsv::gte, fv),
            b"lt" => Test::Cmp(jsv::lt, fv),
            b"lte" => Test::Cmp(jsv::lte, fv),
            _ => continue,
        });
    }
    tests
}

/// `compileFilter`: schema-aware (a field of a leaf type takes operators)
fn compile(schema: &Schema, filter: &Val, ty: Option<u32>) -> Pred {
    let mut preds = Vec::new();
    if !is_object(filter) {
        return Pred::All(preds);
    }
    let fields = ty.filter(|&t| schema.ty(t).has_fields());
    for (field, value) in obj_entries(filter) {
        if value.is_nil() {
            continue;
        }
        let def = fields.and_then(|t| schema.ty(t).field(&field));
        let named = def.map(|d| d.ty.named());
        let is_leaf = match named {
            Some(n) => schema.ty(n).is_leaf(),
            None => is_operator_object(&value),
        };
        if is_leaf {
            preds.push(Pred::Leaf(field, compile_leaf(&value)));
        } else if let Some(em) = elem_match(&value) {
            preds.push(Pred::Elem(field, Box::new(compile(schema, &em, named))));
        } else if is_object(&value) {
            preds.push(Pred::Nested(
                field,
                Box::new(compile(schema, &value, named)),
            ));
        }
    }
    Pred::All(preds)
}

fn empty_obj() -> Val {
    thread_local! {
        static EMPTY: crate::NoDrop<Val> = crate::NoDrop::new(Val::Obj(Rc::new(Obj::default())));
    }
    EMPTY.with(|e| Val::clone(e))
}

impl Pred {
    fn test(&self, obj: &Val) -> bool {
        match self {
            Pred::All(ps) => ps.iter().all(|p| p.test(obj)),
            Pred::Leaf(f, tests) => {
                let v = prop(obj, f);
                tests.iter().all(|t| t.test(&v))
            }
            Pred::Elem(f, sub) => match prop(obj, f) {
                v if v.is_nil() => false,
                Val::List(l) => l.iter().any(|e| !e.is_nil() && sub.test(e)),
                v => sub.test(&v),
            },
            Pred::Nested(f, sub) => match prop(obj, f) {
                Val::List(l) => {
                    if l.is_empty() {
                        sub.test(&empty_obj())
                    } else {
                        l.iter().any(|e| {
                            if e.is_nil() {
                                sub.test(&empty_obj())
                            } else {
                                sub.test(e)
                            }
                        })
                    }
                }
                v if v.is_nil() => sub.test(&empty_obj()),
                v => sub.test(&v),
            },
        }
    }
}

/// `{ id: { eq: "…" } }` and nothing else
fn id_eq(filter: &Val) -> Option<Str> {
    let o = match filter {
        Val::Obj(o) => o,
        _ => return None,
    };
    if o.keys.len() != 1 || &o.keys[0][..] != b"id" {
        return None;
    }
    match &o.vals[0] {
        Val::Obj(op) if op.keys.len() == 1 && &op.keys[0][..] == b"eq" => match &op.vals[0] {
            Val::Str(s) => Some(s.clone()),
            _ => None,
        },
        _ => None,
    }
}

fn has_filter(filter: &Val) -> bool {
    // (`!!filter && Object.keys(filter).length > 0`)
    match filter {
        Val::Obj(o) => !o.keys.is_empty(),
        Val::List(l) => !l.is_empty(),
        v => is_object(v) && !matches!(v, Val::Date(_)),
    }
}

/// a filter the result cache can key by its encoding (not one with values only JS holds)
fn json_like(v: &Val) -> bool {
    match v {
        Val::Js(_) | Val::Promise(_) | Val::Error(_) => false,
        Val::List(l) => l.iter().all(json_like),
        Val::Obj(o) => o.vals.iter().all(json_like),
        _ => true,
    }
}

/**
 * A path an index answers a superset of the filter's matches for: through objects and
 * `elemMatch` to a leaf `eq` of a non-null primitive or `in` of non-null primitives (null
 * matches missing values: no index). `values`: the filter reads views (resolved fields too),
 * else the nodes' own fields only.
 */
fn indexable(
    schema: &Schema,
    filter: &Val,
    ty: Option<u32>,
    views: bool,
    path: &mut Vec<Str>,
) -> Option<Vec<Key>> {
    let fields = ty.filter(|&t| schema.ty(t).has_fields());
    for (field, value) in obj_entries(filter) {
        if value.is_nil() {
            continue;
        }
        let def = fields.and_then(|t| schema.ty(t).field(&field));
        if def.is_some_and(|d| d.custom && !views) || (def.is_none() && !views) {
            continue;
        }
        let named = def.map(|d| d.ty.named());
        let is_leaf = match named {
            Some(n) => schema.ty(n).is_leaf(),
            None => is_operator_object(&value),
        };
        path.push(field.clone());
        if is_leaf {
            if let Val::Obj(o) = &value {
                let primitive = |v: &Val| match v {
                    Val::Str(_) | Val::Bool(_) | Val::BigInt(_) => true,
                    Val::Num(x) => !x.is_nan(),
                    _ => false,
                };
                if let Some(eq) = o.get(b"eq").filter(|v| primitive(v)) {
                    return key_of(eq).map(|k| vec![k]);
                }
                if let Some(list) = o.get(b"in") {
                    let items: Vec<Val> = match list {
                        Val::List(l) => l.to_vec(),
                        v => vec![v.clone()],
                    };
                    if items.iter().all(|v| {
                        matches!(v, Val::Str(_) | Val::Bool(_) | Val::Num(_) | Val::BigInt(_))
                    }) {
                        return Some(items.iter().filter_map(key_of).collect());
                    }
                }
            }
        } else if let Some(em) = elem_match(&value) {
            if let Some(k) = indexable(schema, &em, named, views, path) {
                return Some(k);
            }
        } else if is_object(&value) {
            if let Some(k) = indexable(schema, &value, named, views, path) {
                return Some(k);
            }
        }
        path.pop();
    }
    None
}

impl Engine {
    /// the compiled English program of a `@dateformat` (None: dayjs formats it, in JS)
    pub fn date_program(
        &mut self,
        format: &[u8],
        locale: &Val,
    ) -> Option<Rc<crate::date::Program>> {
        let mut lk = Vec::new();
        if !matches!(locale, Val::Undef | Val::Null) {
            jsv::to_string(locale, &mut lk);
            lk.insert(0, 1);
        }
        let key = (format.to_vec(), lk);
        if let Some(p) = self.programs.get(&key) {
            return p.clone();
        }
        let mut w = Writer::new();
        w.str(format);
        w.val(locale);
        let program = match host::call_val(Op::DateProgram, &w) {
            Val::List(parts) => {
                let mut out = Vec::with_capacity(parts.len());
                let mut ok = true;
                for p in parts.iter() {
                    match p {
                        Val::Str(s) => out.push(crate::date::Part::Lit(s.to_vec().into())),
                        Val::Obj(o) => match o
                            .get(b"t")
                            .and_then(|t| t.as_str())
                            .and_then(|t| std::str::from_utf8(t).ok())
                            .and_then(crate::date::Tok::parse)
                        {
                            Some(tok) => out.push(crate::date::Part::Get(tok)),
                            None => ok = false,
                        },
                        _ => ok = false,
                    }
                }
                if ok {
                    Some(Rc::new(out))
                } else {
                    None
                }
            }
            _ => None,
        };
        if self.programs.len() > 500 {
            self.programs.clear();
        }
        self.programs.insert(key, program.clone());
        program
    }

    /// Drops the cached results with nodes of these shared tables (the engine lets go of them),
    /// and the views (they may hold such nodes too).
    pub fn forget_shared(&mut self, tables: &[Rc<crate::shared::Held>]) {
        if tables.is_empty() {
            return;
        }
        let of =
            |n: &Node| matches!(n, Node::Shared(t, _) if tables.iter().any(|h| Rc::ptr_eq(h, t)));
        let gone: Vec<Vec<u8>> = self
            .results
            .iter()
            .filter(|(_, c)| c.nodes.iter().any(of))
            .map(|(k, _)| k.clone())
            .collect();
        for k in gone {
            if let Some(c) = self.results.remove(&k) {
                self.result_items -= c.nodes.len();
            }
        }
        self.order.retain(|k| self.results.contains_key(k));
        self.views.clear();
    }

    pub fn clear(&mut self) {
        self.indexes.clear();
        self.results.clear();
        self.order.clear();
        self.result_items = 0;
        self.views.clear();
    }

    /// what JS computed for a request: the views of the nodes by id
    pub fn put_views(&mut self, req: u32, tick: f64, ids: &[Val], views: &[Val], deps: Deps) {
        let key = match self.pending.remove(&req) {
            Some(k) => k,
            None => return,
        };
        let mut map = HashMap::with_capacity_and_hasher(ids.len(), Default::default());
        for (id, v) in ids.iter().zip(views.iter()) {
            if let Val::Str(id) = id {
                map.insert(id.clone(), v.clone());
            }
        }
        if self.views.len() > 32 {
            self.views.clear();
        }
        self.views.insert(
            key,
            ViewSet {
                tick,
                views: map,
                deps: Rc::new(deps),
                aligned: None,
            },
        );
    }

    /// a request answered by views already put (they are kept under the same key)
    pub fn share_views(&mut self, req: u32) {
        self.pending.remove(&req);
    }

    fn cache_put(&mut self, key: Vec<u8>, c: Cached) {
        let items = c.nodes.len();
        if let Some(old) = self.results.remove(&key) {
            self.result_items -= old.nodes.len();
            self.order.retain(|k| k != &key);
        }
        if items > MAX_RESULT_ITEMS {
            return;
        }
        while self.results.len() >= MAX_RESULTS || self.result_items + items > MAX_RESULT_ITEMS {
            let Some(old) = self.order.pop_front() else {
                break;
            };
            if let Some(o) = self.results.remove(&old) {
                self.result_items -= o.nodes.len();
            }
        }
        self.result_items += items;
        self.results.insert(key.clone(), c);
        self.order.push_back(key);
    }

    fn index(
        &mut self,
        scope: Vec<u8>,
        stamp: Vec<f64>,
        path: &[Str],
        values: &dyn Fn(usize) -> Val,
        len: usize,
    ) -> Rc<HashMap<Key, Vec<u32>>> {
        let k = (scope, path.to_vec());
        if let Some((s, idx)) = self.indexes.get(&k) {
            if *s == stamp {
                return idx.clone();
            }
        }
        let mut idx: HashMap<Key, Vec<u32>> = HashMap::default();
        for i in 0..len {
            let v = value_at(&values(i), path);
            let mut add = |x: &Val| {
                if x.is_nil() {
                    return;
                }
                if let Some(k) = key_of(x) {
                    let b = idx.entry(k).or_default();
                    if b.last() != Some(&(i as u32)) {
                        b.push(i as u32);
                    }
                }
            };
            match &v {
                Val::List(l) => l.iter().for_each(&mut add),
                v => add(v),
            }
        }
        if self.indexes.len() > 512 {
            self.indexes.clear();
        }
        let idx = Rc::new(idx);
        self.indexes.insert(k, (stamp, idx.clone()));
        idx
    }

    /// the views of a view set in the order of `all`
    fn aligned(&mut self, key: &[u8], all: &Rc<[Node]>) -> Rc<[Val]> {
        let vs = match self.views.get_mut(key) {
            Some(v) => v,
            None => return Rc::from(Vec::new()),
        };
        let id = (Rc::as_ptr(all) as *const Node as usize, all.len());
        if let Some((p, n, v)) = &vs.aligned {
            if (*p, *n) == id {
                return v.clone();
            }
        }
        let v: Rc<[Val]> = all
            .iter()
            .map(|n| vs.views.get(n.id()).cloned().unwrap_or(Val::Undef))
            .collect();
        vs.aligned = Some((id.0, id.1, v.clone()));
        v
    }

    /// Runs a query: the complete (unpaginated) result list.
    pub fn run(&mut self, st: &mut Store, schema: &Schema, q: &Query) -> Outcome {
        let sorts = normalize_sort(&q.sort);
        let found = |nodes: Vec<Node>, deps, sorted| {
            Outcome::Found(Found {
                nodes: nodes.into(),
                deps,
                sorted,
            })
        };
        if let Some(id) = id_eq(&q.filter) {
            let node = st.node(&id).filter(|n| n.of(&q.types));
            return found(node.into_iter().collect(), None, !sorts.is_empty());
        }
        let sorted = !sorts.is_empty();
        let filtering = has_filter(&q.filter);
        let all = st.set_nodes(&q.types);
        if !filtering && sorts.is_empty() {
            return Outcome::Found(Found {
                nodes: all,
                deps: None,
                sorted,
            });
        }
        let ty = schema.type_named(&q.ty);
        let mut tree = Tree::default();
        if filtering {
            filter_to_tree(&q.filter, &mut tree, &[]);
        }
        for s in &sorts {
            tree.add_path(&s.path);
        }
        let needs = !tree.entries.is_empty()
            && ty.is_some_and(|t| tree_needs_resolve(schema, &tree, t, &mut HashSet::default()));

        // the views of the nodes (the nodes themselves, without resolvers)
        let mut views: Option<(Rc<Deps>, f64)> = None;
        let mut view_key = Vec::new();
        if needs {
            view_key.extend_from_slice(&q.ty);
            for t in q.types.iter() {
                view_key.push(0);
                view_key.extend_from_slice(t);
            }
            view_key.push(1);
            tree.key(&mut view_key);
            let current = matches!(self.views.get(&view_key), Some(v) if v.tick == st.tick);
            // (views whose resolved fields are all @link by id: computed here, not in JS)
            if !current
                && ty.is_some_and(|t| tree_native(schema, &tree, t, &mut HashSet::default()))
            {
                let t = ty.unwrap();
                let mut seen = HashSet::default();
                let mut map = HashMap::with_capacity_and_hasher(all.len(), Default::default());
                for n in all.iter() {
                    let concrete = if schema.ty(t).is_abstract() {
                        schema.type_named(n.ty())
                    } else {
                        Some(t)
                    };
                    let v = native_view(
                        st,
                        schema,
                        &Val::Node(n.clone()),
                        concrete,
                        &tree,
                        &mut seen,
                    );
                    map.insert(n.id_str(), v);
                }
                let mut deps = Deps::default();
                deps.nodes = seen.into_iter().collect();
                if self.views.len() > 32 {
                    self.views.clear();
                }
                self.views.insert(
                    view_key.clone(),
                    ViewSet {
                        tick: st.tick,
                        views: map,
                        deps: Rc::new(deps),
                        aligned: None,
                    },
                );
            }
            match self.views.get(&view_key) {
                Some(v) if v.tick == st.tick => views = Some((v.deps.clone(), v.tick)),
                _ => {
                    self.next_request += 1;
                    let id = self.next_request;
                    self.pending.insert(id, view_key);
                    return Outcome::Blocked(Request {
                        id,
                        ty: q.ty.clone(),
                        types: q.types.clone(),
                        filter: q.filter.clone(),
                        sort: q.sort.clone(),
                    });
                }
            }
        }
        let first = q.first_only && sorts.is_empty();
        // the cached result
        let cache_key = if json_like(&q.filter) && !first {
            let mut w = Writer::new();
            w.tag(if needs { 1 } else { 0 });
            for t in q.types.iter() {
                w.str(t);
            }
            w.str(&q.ty);
            w.val(&q.filter);
            for s in &sorts {
                w.num(s.path.len() as f64).bool(s.desc);
                for p in &s.path {
                    w.str(p);
                }
            }
            Some(w.b)
        } else {
            None
        };
        let stamp = if needs {
            vec![st.tick]
        } else {
            st.stamps(&q.types)
        };
        if let Some(k) = &cache_key {
            if let Some(c) = self.results.get(k) {
                if c.stamp == stamp {
                    return Outcome::Found(Found {
                        nodes: c.nodes.clone(),
                        deps: c.deps.clone(),
                        sorted,
                    });
                }
            }
        }
        let deps = views.as_ref().map(|(d, _)| d.clone());
        // what the filter and sort read: the views (aligned with the nodes) or the nodes
        let aligned = if needs {
            Some(self.aligned(&view_key, &all))
        } else {
            None
        };
        let value_of = |i: usize| -> Val {
            match &aligned {
                Some(a) => a[i].clone(),
                None => Val::Node(all[i].clone()),
            }
        };
        // candidates: index buckets, or all nodes
        let mut cands: Option<Vec<u32>> = None;
        if filtering {
            let mut path = Vec::new();
            if let Some(keys) = indexable(schema, &q.filter, ty, needs, &mut path) {
                // (the same stamp as the result cache's: nothing loads in between)
                let scope = if needs {
                    view_key.clone()
                } else {
                    let mut scope = vec![0u8];
                    for t in q.types.iter() {
                        scope.extend_from_slice(t);
                        scope.push(0);
                    }
                    scope
                };
                let idx = self.index(scope, stamp.clone(), &path, &value_of, all.len());
                let mut c: Vec<u32> = Vec::new();
                for k in &keys {
                    if let Some(b) = idx.get(k) {
                        c.extend_from_slice(b);
                    }
                }
                if keys.len() > 1 {
                    c.sort_unstable();
                    c.dedup();
                }
                cands = Some(c);
            }
        }
        // (indices into `all`: values are made only for the candidates a step reads)
        let mut hits: Vec<usize> = match cands {
            Some(c) => c.into_iter().map(|i| i as usize).collect(),
            None => (0..all.len()).collect(),
        };
        if filtering {
            let pred = compile(schema, &q.filter, ty);
            let test = |&i: &usize| match &aligned {
                Some(a) => pred.test(&a[i]),
                None => pred.test(&Val::Node(all[i].clone())),
            };
            if first {
                let hit = hits.iter().find(|i| test(i));
                return found(
                    hit.map(|&i| all[i].clone()).into_iter().collect(),
                    deps,
                    false,
                );
            }
            hits.retain(test);
        }
        if !sorts.is_empty() {
            let mut keyed: Vec<(usize, Vec<Val>)> = hits
                .iter()
                .enumerate()
                .map(|(k, &i)| {
                    let v = value_of(i);
                    (k, sorts.iter().map(|s| value_at(&v, &s.path)).collect())
                })
                .collect();
            // (V8's sort: the comparator need not be consistent, see timsort.rs)
            crate::timsort::sort(&mut keyed, |a, b| {
                for (k, s) in sorts.iter().enumerate() {
                    let c = compare_ascending(&a.1[k], &b.1[k]);
                    if c != 0 {
                        return if s.desc { -c } else { c };
                    }
                }
                (a.0 as i64 - b.0 as i64).signum() as i32
            });
            hits = keyed.into_iter().map(|(k, _)| hits[k]).collect();
        }
        let nodes: Rc<[Node]> = hits.into_iter().map(|i| all[i].clone()).collect();
        if let Some(k) = cache_key {
            self.cache_put(
                k,
                Cached {
                    stamp,
                    nodes: nodes.clone(),
                    deps: deps.clone(),
                },
            );
        }
        Outcome::Found(Found {
            nodes,
            deps,
            sorted,
        })
    }
}

/// `same_value_zero` for `new Set(values)` of a node's values (`group`)
pub fn dedup(values: Vec<Val>) -> Vec<Val> {
    let mut out: Vec<Val> = Vec::new();
    for v in values {
        if !out.iter().any(|x| same_value_zero(x, &v)) {
            out.push(v);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::val::{NodeRec, Obj};

    fn obj(pairs: Vec<(&str, Val)>) -> Val {
        let mut o = Obj::default();
        for (k, v) in pairs {
            o.push(k.as_bytes(), v);
        }
        Val::Obj(Rc::new(o))
    }

    #[test]
    fn result_cache_bounds_the_nodes_it_keeps() {
        let n = Node::Local(Rc::new(NodeRec {
            id: crate::val::s(b"n"),
            ty: crate::val::s(b"T"),
            counter: f64::NAN,
            stamp: 0.0,
            body: crate::val::Body::Obj(Rc::new(Obj::default())),
        }));
        let list = |len: usize| -> Rc<[Node]> { vec![n.clone(); len].into() };
        let cached = |len: usize| Cached {
            stamp: vec![],
            nodes: list(len),
            deps: None,
        };
        let mut e = Engine::default();
        // (lists of 1.5 million: two fit, a third pushes out the oldest)
        for i in 0..3u8 {
            e.cache_put(vec![i], cached(1_500_000));
        }
        assert_eq!(e.results.len(), 2);
        assert!(!e.results.contains_key(&vec![0u8]));
        assert_eq!(e.result_items, 3_000_000);
        // (one larger than the bound is not kept; putting a key again replaces it)
        e.cache_put(vec![9], cached(MAX_RESULT_ITEMS + 1));
        assert!(!e.results.contains_key(&vec![9u8]));
        e.cache_put(vec![1], cached(10));
        assert_eq!(e.result_items, 1_500_010);
        assert_eq!(e.order.len(), e.results.len());
    }

    #[test]
    fn sorts_of_gatsby_5() {
        let sort = Val::List(vec![obj(vec![("price", Val::str(b"DESC"))])].into());
        let s = normalize_sort(&sort);
        assert_eq!(s.len(), 1);
        assert!(s[0].desc);
        assert_eq!(&s[0].path[0][..], b"price");
        let nested = obj(vec![("frontmatter", obj(vec![("date", Val::str(b"ASC"))]))]);
        let s = normalize_sort(&nested);
        assert_eq!(s.len(), 1);
        assert!(!s[0].desc);
        assert_eq!(s[0].path.len(), 2);
    }
}
