//! Executes a resolved plan for one page: the GraphQL `data` JSON (exactly the bytes
//! `JSON.stringify` writes for what little-gatsby's executor returns) and the page's dependencies
//! (`serializeDependencies` of what the JS resolvers record). Anything the JS path would turn into
//! an error, a graphql-js fallback or a value this crate doesn't reproduce is a FALLBACK (the page
//! then runs in JS, which produces the same result or message as without WASM).

use crate::date;
use crate::ids::NONE;
use crate::index::{Key, MatDeps, MAX_NODE_DEPENDENCIES};
use crate::json;
use crate::plan::{Arg, ConnSel, Filter, FilterOp, GqlType, Op, Plan, Scalar, Sel, Shape, Slot};
use crate::store::Store;
use crate::val::{self, V};
use serde_json::Value;

/// why a page fell back (stats only)
pub mod reason {
    pub const NOT_READY: u8 = 1;
    pub const NO_PLAN: u8 = 2;
    pub const VARS: u8 = 3;
    pub const NON_NULL: u8 = 4;
    pub const SHAPE: u8 = 5;
    pub const LEAF: u8 = 6;
    pub const DATE: u8 = 7;
    pub const LINK: u8 = 8;
    pub const FILTER: u8 = 9;
    pub const PAGINATION: u8 = 10;
    pub const FIND_ONE: u8 = 11;
    pub const COLD_READ: u8 = 12;
    pub const UNRENDERABLE: u8 = 13;
    pub const INPUT: u8 = 14;
    pub const NAMES: [&str; 15] = [
        "ok",
        "not-ready",
        "no-plan",
        "vars",
        "non-null",
        "shape",
        "leaf",
        "date",
        "link",
        "filter",
        "pagination",
        "find-one",
        "cold-read",
        "unrenderable",
        "input",
    ];
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Fb(pub u8);
type R<T> = Result<T, Fb>;

#[derive(Debug, Clone)]
enum Var {
    Absent,
    Val(Value),
}

/// GraphQL input coercion of a variable value (built-in scalars and lists of them)
fn coerce(v: &Value, t: &GqlType) -> Result<Value, ()> {
    if v.is_null() {
        return if t.non_null() {
            Err(())
        } else {
            Ok(Value::Null)
        };
    }
    match t {
        GqlType::List(item, _) => match v {
            Value::Array(a) => Ok(Value::Array(
                a.iter()
                    .map(|x| coerce(x, item))
                    .collect::<Result<_, _>>()?,
            )),
            _ => Ok(Value::Array(vec![coerce(v, item)?])),
        },
        GqlType::Named(s, _) => match (s, v) {
            (Scalar::String, Value::String(_)) => Ok(v.clone()),
            (Scalar::Id, Value::String(_)) => Ok(v.clone()),
            (Scalar::Id, Value::Number(n)) => {
                let x = n.as_f64().ok_or(())?;
                if x.fract() != 0.0 || !x.is_finite() {
                    return Err(());
                }
                let mut s = Vec::new();
                json::number_to_string(x, &mut s);
                Ok(Value::String(String::from_utf8(s).unwrap()))
            }
            (Scalar::Int, Value::Number(n)) => {
                let x = n.as_f64().ok_or(())?;
                if x.fract() == 0.0 && (-2147483648.0..=2147483647.0).contains(&x) {
                    Ok(v.clone())
                } else {
                    Err(())
                }
            }
            (Scalar::Float, Value::Number(_)) => Ok(v.clone()),
            (Scalar::Boolean, Value::Bool(_)) => Ok(v.clone()),
            // (the Date scalar's parseValue is the identity)
            (Scalar::Date, _) => Ok(v.clone()),
            _ => Err(()),
        },
    }
}

enum Got<'a> {
    B(&'a [u8], usize),
    O(Vec<u8>),
}

#[derive(Clone, Copy)]
enum Src<'a> {
    Root,
    Node {
        ty: usize,
        pos: u32,
    },
    /// a nested object: its bytes, where its values start, its shape
    Obj(&'a [u8], usize, u32),
}

enum Item<'p> {
    Leaf(Scalar),
    Date(&'p [date::Part]),
    Obj(&'p Sel),
}

enum Cands<'a> {
    All(u32),
    Slice(&'a [u32]),
    Owned(Vec<u32>),
}

impl Cands<'_> {
    fn len(&self) -> usize {
        match self {
            Cands::All(n) => *n as usize,
            Cands::Slice(s) => s.len(),
            Cands::Owned(v) => v.len(),
        }
    }
    fn at(&self, i: usize) -> u32 {
        match self {
            Cands::All(_) => i as u32,
            Cands::Slice(s) => s[i],
            Cands::Owned(v) => v[i],
        }
    }
}

pub struct Page<'s> {
    st: &'s Store,
    plan: &'s Plan,
    vars: Vec<Var>,
    pub out: Vec<u8>,
    nodes: Vec<u32>,
    missing: Vec<Vec<u8>>,
    conns: Vec<usize>,
    mats: Vec<&'s MatDeps>,
}

/// the result of one page
pub struct Done {
    pub data: Vec<u8>,
    pub n: Vec<u8>,
    pub c: Vec<u8>,
}

impl<'s> Page<'s> {
    pub fn new(st: &'s Store, plan: &'s Plan) -> Self {
        Page {
            st,
            plan,
            vars: Vec::new(),
            out: Vec::new(),
            nodes: Vec::new(),
            missing: Vec::new(),
            conns: Vec::new(),
            mats: Vec::new(),
        }
    }

    fn reset(&mut self) {
        self.vars.clear();
        self.out.clear();
        self.nodes.clear();
        self.missing.clear();
        self.conns.clear();
        self.mats.clear();
    }

    fn set_vars(&mut self, json: &[u8]) -> R<()> {
        let v: Value = if json.is_empty() {
            Value::Object(Default::default())
        } else {
            serde_json::from_slice(json).map_err(|_| Fb(reason::INPUT))?
        };
        let obj = v.as_object().ok_or(Fb(reason::INPUT))?;
        for d in &self.plan.vars {
            let var = match obj.get(&d.name) {
                Some(x) => Var::Val(coerce(x, &d.ty).map_err(|_| Fb(reason::VARS))?),
                None => match &d.default {
                    Some(x) => Var::Val(coerce(x, &d.ty).map_err(|_| Fb(reason::VARS))?),
                    None if d.ty.non_null() => return Err(Fb(reason::VARS)),
                    None => Var::Absent,
                },
            };
            self.vars.push(var);
        }
        Ok(())
    }

    /// Runs the plan with the page's variables (JSON of the declared ones).
    pub fn run(&mut self, vars_json: &[u8]) -> R<Done> {
        self.reset();
        self.set_vars(vars_json)?;
        let plan = self.plan;
        self.sel(Src::Root, &plan.root)?;
        let data = std::mem::take(&mut self.out);
        let (n, c) = self.deps()?;
        Ok(Done { data, n, c })
    }

    /// `serializeDependencies(deps, nodeTypeOf)`, `\n`-joined
    fn deps(&mut self) -> R<(Vec<u8>, Vec<u8>)> {
        let st = self.st;
        let mut big = false;
        let mut conns = std::mem::take(&mut self.conns);
        let mut missing: Vec<Vec<u8>> = std::mem::take(&mut self.missing);
        for m in &self.mats {
            match m {
                MatDeps::Small { ords, missing: mi } => {
                    self.nodes.extend_from_slice(ords);
                    missing.extend(mi.iter().map(|x| x.to_vec()));
                }
                MatDeps::Big { types, missing: mi } => {
                    big = true;
                    conns.extend_from_slice(types);
                    missing.extend(mi.iter().map(|x| x.to_vec()));
                }
            }
        }
        self.nodes.sort_unstable();
        self.nodes.dedup();
        missing.sort_unstable();
        missing.dedup();
        let mut n = Vec::new();
        if !big && self.nodes.len() + missing.len() <= MAX_NODE_DEPENDENCIES {
            let mut ids: Vec<Vec<u8>> = self.nodes.iter().map(|&o| st.ids.text(o)).collect();
            ids.append(&mut missing);
            ids.sort_by(|a, b| json::cmp_utf16(a, b));
            join(&ids, &mut n)?;
        } else {
            for &o in &self.nodes {
                conns.push(st.type_of(o));
            }
            missing.sort_by(|a, b| json::cmp_utf16(a, b));
            join(&missing, &mut n)?;
        }
        conns.sort_unstable();
        conns.dedup();
        let mut names: Vec<&[u8]> = conns.iter().map(|&t| st.types[t].name.as_bytes()).collect();
        names.sort_by(|a, b| json::cmp_utf16(a, b));
        names.dedup();
        let mut c = Vec::new();
        for (i, x) in names.iter().enumerate() {
            if i > 0 {
                c.push(b'\n');
            }
            c.extend_from_slice(x);
        }
        Ok((n, c))
    }

    fn arg(&self, a: &Arg) -> Option<Value> {
        match a {
            Arg::Lit(v) => Some(v.clone()),
            Arg::Var(i) => match &self.vars[*i] {
                Var::Absent => None,
                Var::Val(v) => Some(v.clone()),
            },
            Arg::List(items) => Some(Value::Array(
                items
                    .iter()
                    .map(|i| self.arg(i).unwrap_or(Value::Null))
                    .collect(),
            )),
        }
    }

    /// a node dependency on an id (getNodeById / getNodesByIds): its ordinal or NONE
    fn dep(&mut self, id: &[u8]) -> u32 {
        let o = self.st.ids.lookup(id);
        if o == NONE {
            self.missing.push(id.to_vec());
        } else {
            self.nodes.push(o);
        }
        o
    }

    fn get<'a>(&self, src: &Src<'a>, name: &[u8], slot: Slot) -> R<Got<'a>>
    where
        's: 'a,
    {
        let st = self.st;
        match *src {
            Src::Node { ty, pos } => match slot {
                Slot::Id => {
                    let mut v = Vec::with_capacity(40);
                    val::write_str(&st.ids.text(st.types[ty].base + pos), &mut v);
                    Ok(Got::O(v))
                }
                Slot::Row(k) => {
                    let row = st.row(ty, pos);
                    let p = st.field_at(row, k);
                    let mut q = p;
                    match val::read(row, &mut q) {
                        V::Cold => st
                            .read_cold(ty, pos, k)
                            .map(Got::O)
                            .map_err(|_| Fb(reason::COLD_READ)),
                        V::Unrend => Err(Fb(reason::UNRENDERABLE)),
                        _ => Ok(Got::B(row, p)),
                    }
                }
                _ => Err(Fb(reason::NO_PLAN)),
            },
            Src::Obj(b, start, shape) => {
                let keys = &st.shapes.list[shape as usize];
                match keys.iter().position(|k| &**k == name) {
                    None => Ok(Got::O(val::UNDEF.to_vec())),
                    Some(i) => {
                        let mut p = start;
                        let sl = |s: u32| st.shape_len(s);
                        for _ in 0..i {
                            val::skip(b, &mut p, &sl);
                        }
                        Ok(Got::B(b, p))
                    }
                }
            }
            Src::Root => Err(Fb(reason::NO_PLAN)),
        }
    }

    fn sel(&mut self, src: Src<'_>, sel: &'s Sel) -> R<()> {
        self.out.push(b'{');
        for (i, (key, op)) in sel.iter().enumerate() {
            if i > 0 {
                self.out.push(b',');
            }
            self.out.extend_from_slice(key);
            self.out.push(b':');
            self.op(&src, op)?;
        }
        self.out.push(b'}');
        Ok(())
    }

    fn op(&mut self, src: &Src<'_>, op: &'s Op) -> R<()> {
        match op {
            Op::Typename(name) => {
                self.out.extend_from_slice(name);
                Ok(())
            }
            Op::Leaf {
                field,
                scalar,
                shape,
            } => {
                let g = self.get(src, &field.name, field.slot)?;
                let (b, p) = match &g {
                    Got::B(b, p) => (*b, *p),
                    Got::O(v) => (&v[..], 0),
                };
                self.value(b, p, *shape, &Item::Leaf(*scalar))
            }
            Op::Date {
                field,
                program,
                shape,
            } => {
                let g = self.get(src, &field.name, field.slot)?;
                let (b, p) = match &g {
                    Got::B(b, p) => (*b, *p),
                    Got::O(v) => (&v[..], 0),
                };
                self.value(b, p, *shape, &Item::Date(program))
            }
            Op::Object { field, sel, shape } => {
                let g = self.get(src, &field.name, field.slot)?;
                let (b, p) = match &g {
                    Got::B(b, p) => (*b, *p),
                    Got::O(v) => (&v[..], 0),
                };
                self.value(b, p, *shape, &Item::Obj(sel))
            }
            Op::Link {
                field,
                target_ix,
                sel,
                shape,
                ..
            } => {
                let g = self.get(src, &field.name, field.slot)?;
                let (b, p) = match &g {
                    Got::B(b, p) => (*b, *p),
                    Got::O(v) => (&v[..], 0),
                };
                self.link(b, p, *target_ix, sel, *shape)
            }
            Op::FindOne {
                ty_ix,
                id,
                sel,
                non_null,
                ..
            } => {
                let id = match self.arg(id) {
                    Some(Value::String(s)) => s,
                    _ => return Err(Fb(reason::FIND_ONE)),
                };
                let st = self.st;
                let o = st.ids.lookup(id.as_bytes());
                if o != NONE && st.type_of(o) == *ty_ix {
                    self.nodes.push(o);
                    let base = st.types[*ty_ix].base;
                    self.sel(
                        Src::Node {
                            ty: *ty_ix,
                            pos: o - base,
                        },
                        sel,
                    )
                } else {
                    self.conns.push(*ty_ix);
                    if *non_null {
                        return Err(Fb(reason::NON_NULL));
                    }
                    self.out.extend_from_slice(b"null");
                    Ok(())
                }
            }
            Op::FindMany {
                ty_ix,
                filter,
                order,
                skip,
                limit,
                sel,
                ..
            } => self.find_many(
                *ty_ix,
                filter.as_ref(),
                *order,
                skip.as_ref(),
                limit.as_ref(),
                sel,
            ),
        }
    }

    /// a value at b[p] completed by its shape: null, a single item, or a list of items
    fn value(&mut self, b: &[u8], p: usize, shape: Shape, item: &Item<'s>) -> R<()> {
        let mut q = p;
        let v = val::read(b, &mut q);
        if v.is_nil() {
            if shape.non_null {
                return Err(Fb(reason::NON_NULL));
            }
            self.out.extend_from_slice(b"null");
            return Ok(());
        }
        match shape.list {
            None => {
                if let V::Arr(_) = v {
                    return Err(Fb(reason::SHAPE));
                }
                self.item(b, p, item)
            }
            Some(item_nn) => {
                let V::Arr(n) = v else {
                    return Err(Fb(reason::SHAPE));
                };
                let st = self.st;
                let sl = |s: u32| st.shape_len(s);
                self.out.push(b'[');
                for i in 0..n {
                    if i > 0 {
                        self.out.push(b',');
                    }
                    let s = q;
                    let iv = val::read(b, &mut q);
                    if iv.is_nil() {
                        if item_nn {
                            return Err(Fb(reason::NON_NULL));
                        }
                        self.out.extend_from_slice(b"null");
                    } else {
                        if let V::Arr(_) = iv {
                            return Err(Fb(reason::SHAPE));
                        }
                        self.item(b, s, item)?;
                    }
                    q = s;
                    val::skip(b, &mut q, &sl);
                }
                self.out.push(b']');
                Ok(())
            }
        }
    }

    /// one non-null, non-list value
    fn item(&mut self, b: &[u8], p: usize, item: &Item<'s>) -> R<()> {
        let mut q = p;
        let v = val::read(b, &mut q);
        match item {
            Item::Leaf(s) => self.leaf(v, *s),
            Item::Date(program) => {
                let time = match v {
                    V::Str(s) => match date::parse_canonical(s) {
                        Some(t) if !t.is_nan() => t,
                        _ => return Err(Fb(reason::DATE)),
                    },
                    V::Date(ms) => ms,
                    _ => return Err(Fb(reason::DATE)),
                };
                let mut tmp = Vec::with_capacity(32);
                if !date::run(program, time, &mut tmp) {
                    return Err(Fb(reason::DATE));
                }
                json::escape_str(&tmp, &mut self.out);
                Ok(())
            }
            Item::Obj(sel) => match v {
                V::Obj(shape) => self.sel(Src::Obj(b, q, shape), sel),
                _ => Err(Fb(reason::SHAPE)),
            },
        }
    }

    /// execute.ts `serializer` (the identity cases) and the built-in scalars' serialize
    fn leaf(&mut self, v: V, s: Scalar) -> R<()> {
        let out = &mut self.out;
        let bad = Err(Fb(reason::LEAF));
        match (s, v) {
            (Scalar::String | Scalar::Id | Scalar::Date, V::Str(x)) => json::escape_str(x, out),
            (Scalar::String, V::Bool(x)) => {
                out.extend_from_slice(if x { b"\"true\"" } else { b"\"false\"" })
            }
            (Scalar::String | Scalar::Date, V::Num(x)) if x.is_finite() => {
                json::number_string(x, out)
            }
            (Scalar::Id, V::Num(x)) if x.is_finite() && x.fract() == 0.0 => {
                json::number_string(x, out)
            }
            (Scalar::Int, V::Num(x))
                if x.fract() == 0.0 && (-2147483648.0..=2147483647.0).contains(&x) =>
            {
                json::push_int(x as i64, out)
            }
            (Scalar::Float, V::Num(x)) if x.is_finite() => json::number_to_string(x, out),
            (Scalar::Int | Scalar::Float, V::Bool(x)) => out.push(if x { b'1' } else { b'0' }),
            (Scalar::Boolean, V::Bool(x)) => {
                out.extend_from_slice(if x { b"true" } else { b"false" })
            }
            (Scalar::Date, V::Date(ms)) => {
                if !date::iso_string(ms, out) {
                    return bad;
                }
            }
            _ => return bad,
        }
        Ok(())
    }

    fn link(&mut self, b: &[u8], p: usize, target: usize, sel: &'s Sel, shape: Shape) -> R<()> {
        let st = self.st;
        let mut q = p;
        let v = val::read(b, &mut q);
        if v.is_nil() {
            if shape.non_null {
                return Err(Fb(reason::NON_NULL));
            }
            self.out.extend_from_slice(b"null");
            return Ok(());
        }
        match shape.list {
            None => {
                let V::Str(id) = v else {
                    return Err(Fb(reason::LINK));
                };
                let o = if id.is_empty() { NONE } else { self.dep(id) };
                if o != NONE && st.type_of(o) == target {
                    self.sel(
                        Src::Node {
                            ty: target,
                            pos: o - st.types[target].base,
                        },
                        sel,
                    )
                } else if shape.non_null {
                    Err(Fb(reason::NON_NULL))
                } else {
                    self.out.extend_from_slice(b"null");
                    Ok(())
                }
            }
            Some(_) => {
                let V::Arr(n) = v else {
                    return Err(Fb(reason::LINK));
                };
                self.out.push(b'[');
                let mut first = true;
                for _ in 0..n {
                    let V::Str(id) = val::read(b, &mut q) else {
                        return Err(Fb(reason::LINK));
                    };
                    if id.is_empty() {
                        continue;
                    }
                    let o = self.dep(id);
                    if o != NONE && st.type_of(o) == target {
                        if !first {
                            self.out.push(b',');
                        }
                        first = false;
                        self.sel(
                            Src::Node {
                                ty: target,
                                pos: o - st.types[target].base,
                            },
                            sel,
                        )?;
                    }
                }
                self.out.push(b']');
                Ok(())
            }
        }
    }

    fn filter_keys(v: Option<Value>, op: FilterOp) -> R<Vec<Key>> {
        let key = |x: &Value| -> R<Key> {
            match x {
                Value::String(s) => Ok(Key::Str(s.as_bytes().into())),
                Value::Number(n) => {
                    Key::num(n.as_f64().ok_or(Fb(reason::FILTER))?).ok_or(Fb(reason::FILTER))
                }
                Value::Bool(b) => Ok(Key::Bool(*b)),
                _ => Err(Fb(reason::FILTER)),
            }
        };
        let v = v.ok_or(Fb(reason::FILTER))?;
        match (op, &v) {
            (FilterOp::Eq, _) => Ok(vec![key(&v)?]),
            (FilterOp::In, Value::Array(a)) => a.iter().map(key).collect(),
            (FilterOp::In, _) => Ok(vec![key(&v)?]),
        }
    }

    fn pagination(&self, a: Option<&Arg>) -> R<Option<usize>> {
        let Some(a) = a else { return Ok(None) };
        match self.arg(a) {
            None => Ok(None),
            Some(Value::Number(n)) => {
                let x = n.as_f64().ok_or(Fb(reason::PAGINATION))?;
                if x.fract() == 0.0 && x >= 0.0 && x <= 2147483647.0 {
                    Ok(Some(x as usize))
                } else {
                    Err(Fb(reason::PAGINATION))
                }
            }
            Some(_) => Err(Fb(reason::PAGINATION)),
        }
    }

    fn find_many(
        &mut self,
        ty: usize,
        filter: Option<&Filter>,
        order: Option<usize>,
        skip: Option<&Arg>,
        limit: Option<&Arg>,
        sel: &'s [(Box<[u8]>, ConnSel)],
    ) -> R<()> {
        let st = self.st;
        self.conns.push(ty);
        let count = st.types[ty].count;
        let cands: Cands = match filter {
            None => match order {
                Some(o) => Cands::Slice(&st.index.orders[o].order),
                None => Cands::All(count),
            },
            Some(Filter::Own {
                op, value, index, ..
            }) => {
                let keys = Self::filter_keys(self.arg(value), *op)?;
                let post = &st.index.postings[*index];
                let lists: Vec<&[u32]> = keys.iter().map(|k| post.get(k)).collect();
                if lists.len() == 1 {
                    Cands::Slice(lists[0])
                } else {
                    let mut all: Vec<u32> = lists.concat();
                    match order {
                        Some(o) => {
                            let rank = &st.index.orders[o].rank;
                            all.sort_unstable_by_key(|&p| rank[p as usize]);
                        }
                        None => all.sort_unstable(),
                    }
                    all.dedup();
                    Cands::Owned(all)
                }
            }
            Some(Filter::Link { value, index, .. }) => {
                let id = match self.arg(value) {
                    Some(Value::String(s)) => s,
                    _ => return Err(Fb(reason::FILTER)),
                };
                let refs = &st.index.refs[*index];
                self.mats.push(&refs.mat);
                Cands::Slice(refs.get(st, id.as_bytes()))
            }
        };
        let total = cands.len();
        let skip_n = self.pagination(skip)?.unwrap_or(0).min(total);
        let end = match self.pagination(limit)? {
            Some(l) => skip_n.saturating_add(l).min(total),
            None => total,
        };
        self.out.push(b'{');
        for (i, (key, c)) in sel.iter().enumerate() {
            if i > 0 {
                self.out.push(b',');
            }
            self.out.extend_from_slice(key);
            self.out.push(b':');
            match c {
                ConnSel::TotalCount => json::push_int(total as i64, &mut self.out),
                ConnSel::Typename(n) => self.out.extend_from_slice(n),
                ConnSel::Nodes(s) => {
                    self.out.push(b'[');
                    for k in skip_n..end {
                        if k > skip_n {
                            self.out.push(b',');
                        }
                        self.sel(
                            Src::Node {
                                ty,
                                pos: cands.at(k),
                            },
                            s,
                        )?;
                    }
                    self.out.push(b']');
                }
            }
        }
        self.out.push(b'}');
        Ok(())
    }
}

/// `\n`-joined; an id containing `\n` can't cross the boundary, so the page runs in JS
fn join(items: &[Vec<u8>], out: &mut Vec<u8>) -> R<()> {
    for (i, x) in items.iter().enumerate() {
        if x.contains(&b'\n') {
            return Err(Fb(reason::SHAPE));
        }
        if i > 0 {
            out.push(b'\n');
        }
        out.extend_from_slice(x);
    }
    Ok(())
}
