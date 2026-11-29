//! Plan resolution against the ingested store and the indexes the registered plans use (built in
//! `goatly_finish`): sort orders, value postings for `eq`/`in`, reverse link refs.
//!
//! JS semantics reproduced here (schema/query-engine.ts):
//! - sorts: `keyCompare` – nil (null, undefined, NaN) last for ASC and first for DESC, a Date as
//!   its time, an array as its first element, booleans as 0/1, strings by UTF-16 code units,
//!   stable on list order. A field whose non-nil keys are not all numbers or all strings is
//!   *mixed* (JS falls back to the non-transitive compareAscending): the plan is rejected;
//! - postings: `===` keys (strings, numbers with -0 = 0, booleans); a list field contributes each
//!   distinct element once; postings are kept in the sort's order;
//! - link refs: the positions whose link resolves to an existing node of the target type, and
//!   every non-empty id the link reads across the type (the dependencies of materializing the
//!   views: `materializedIds`).

use crate::ids::NONE;
use crate::plan::{ConnSel, Filter, Op, Plan, Sel, Slot};
use crate::store::Store;
use crate::val::{self, V};
use std::cmp::Ordering;
use std::collections::HashMap;

pub const MAX_NODE_DEPENDENCIES: usize = 200;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Key {
    Str(Box<[u8]>),
    Num(u64),
    Bool(bool),
}

impl Key {
    pub fn num(x: f64) -> Option<Key> {
        if x.is_nan() {
            return None;
        }
        Some(Key::Num(if x == 0.0 {
            0f64.to_bits()
        } else {
            x.to_bits()
        }))
    }
}

pub struct SortOrder {
    pub ty: usize,
    pub spec: Vec<(Slot, bool)>,
    pub order: Vec<u32>,
    pub rank: Vec<u32>,
}

pub struct Postings {
    pub ty: usize,
    pub slot: Slot,
    pub order: Option<usize>,
    pub strs: HashMap<Box<[u8]>, Vec<u32>>,
    pub nums: HashMap<u64, Vec<u32>>,
    pub bools: [Vec<u32>; 2],
}

/// a posting key borrowed from a row
#[derive(Clone, Copy, PartialEq, Eq)]
enum KeyRef<'a> {
    Str(&'a [u8]),
    Num(u64),
    Bool(bool),
}

impl Postings {
    /// the positions of a key (in the order's order)
    pub fn get(&self, k: &Key) -> &[u32] {
        let v = match k {
            Key::Str(s) => self.strs.get(&**s),
            Key::Num(n) => self.nums.get(n),
            Key::Bool(b) => Some(&self.bools[*b as usize]),
        };
        v.map_or(&[], |v| &v[..])
    }
    fn push(&mut self, k: KeyRef, pos: u32) {
        match k {
            KeyRef::Str(s) => match self.strs.get_mut(s) {
                Some(v) => v.push(pos),
                None => {
                    self.strs.insert(s.into(), vec![pos]);
                }
            },
            KeyRef::Num(n) => self.nums.entry(n).or_default().push(pos),
            KeyRef::Bool(b) => self.bools[b as usize].push(pos),
        }
    }
    fn bytes(&self) -> usize {
        self.strs
            .iter()
            .map(|(k, v)| 48 + k.len() + v.capacity() * 4)
            .sum::<usize>()
            + self
                .nums
                .values()
                .map(|v| 40 + v.capacity() * 4)
                .sum::<usize>()
            + (self.bools[0].capacity() + self.bools[1].capacity()) * 4
    }
}

/// the ids a link filter's views read (the JS listDeps of materializing them)
pub enum MatDeps {
    /// at most MAX_NODE_DEPENDENCIES ids: existing ordinals and missing ids
    Small {
        ords: Vec<u32>,
        missing: Vec<Box<[u8]>>,
    },
    /// more: the types of the existing ones (store type positions) and the missing ids
    Big {
        types: Vec<usize>,
        missing: Vec<Box<[u8]>>,
    },
}

pub struct Refs {
    pub ty: usize,
    pub slot: Slot,
    pub list: bool,
    pub target: usize,
    pub order: Option<usize>,
    /// CSR by target position: the source positions linking to target position t (in the
    /// order's order) are `pos[start[t]..start[t + 1]]`
    pub start: Vec<u32>,
    pub pos: Vec<u32>,
    pub mat: MatDeps,
}

impl Refs {
    /// the source positions whose link resolves to the node `id` (of the target type)
    pub fn get(&self, st: &Store, id: &[u8]) -> &[u32] {
        let o = st.ids.lookup(id);
        if o == NONE || st.type_of(o) != self.target {
            return &[];
        }
        let t = (o - st.types[self.target].base) as usize;
        &self.pos[self.start[t] as usize..self.start[t + 1] as usize]
    }
}

#[derive(Default)]
pub struct Indexes {
    pub orders: Vec<SortOrder>,
    pub postings: Vec<Postings>,
    pub refs: Vec<Refs>,
}

impl Indexes {
    pub fn bytes(&self) -> usize {
        let o: usize = self.orders.iter().map(|o| o.order.capacity() * 8).sum();
        let p: usize = self.postings.iter().map(|p| p.bytes()).sum();
        let r: usize = self
            .refs
            .iter()
            .map(|r| (r.start.capacity() + r.pos.capacity()) * 4)
            .sum();
        o + p + r
    }
}

type R<T> = Result<T, String>;

/// a node field's value in the store encoding (owned when it is the id)
pub enum Cell<'a> {
    At(&'a [u8], usize),
    Id(Vec<u8>),
}

impl Store {
    /// a top-level field of a node (Slot::Id or Row; cold values are not read here)
    pub fn node_field(&self, ty: usize, pos: u32, slot: Slot) -> Cell<'_> {
        match slot {
            Slot::Id => Cell::Id(self.ids.text(self.types[ty].base + pos)),
            Slot::Row(k) => {
                let row = self.row(ty, pos);
                let p = self.field_at(row, k);
                Cell::At(row, p)
            }
            _ => unreachable!(),
        }
    }
}

fn resolve_slot(st: &Store, ty: usize, name: &[u8], need_rows: bool) -> R<Slot> {
    if name == b"id" {
        return Ok(Slot::Id);
    }
    let t = &st.types[ty];
    if let Some(e) = &t.error {
        return Err(format!("{}: {e}", t.name));
    }
    let Some(&k) = t.field_ix.get(name) else {
        return Err(format!(
            "{}.{} is not projected",
            t.name,
            String::from_utf8_lossy(name)
        ));
    };
    if t.unrend[k as usize] {
        return Err(format!(
            "{}.{} holds unrenderable values",
            t.name,
            String::from_utf8_lossy(name)
        ));
    }
    if need_rows && t.cold[k as usize] {
        return Err(format!(
            "{}.{} is cold (filter/sort on it)",
            t.name,
            String::from_utf8_lossy(name)
        ));
    }
    Ok(Slot::Row(k))
}

fn type_ix(st: &Store, name: &str) -> R<usize> {
    match st.type_by_name(name) {
        Some(i) if st.types[i].ingested && st.types[i].fields.is_some() => Ok(i),
        Some(_) => Err(format!("type {name} has no projection")),
        None => Err(format!("unknown type {name}")),
    }
}

/// resolves a selection on nodes of `ty` (Some) or on nested objects (None)
fn resolve_sel(st: &Store, sel: &mut Sel, ty: Option<usize>) -> R<()> {
    for (_, op) in sel.iter_mut() {
        let slot_of = |name: &[u8]| -> R<Slot> {
            match ty {
                Some(t) => resolve_slot(st, t, name, false),
                None => Ok(Slot::Key),
            }
        };
        match op {
            Op::Typename(_) => {}
            Op::Leaf { field, .. } | Op::Date { field, .. } => field.slot = slot_of(&field.name)?,
            Op::Object { field, sel, .. } => {
                field.slot = slot_of(&field.name)?;
                if field.slot == Slot::Id {
                    return Err("an object selection on id".into());
                }
                resolve_sel(st, sel, None)?;
            }
            Op::Link {
                field,
                target,
                target_ix,
                sel,
                ..
            } => {
                field.slot = slot_of(&field.name)?;
                if field.slot == Slot::Id {
                    return Err("a link on id".into());
                }
                *target_ix = type_ix(st, target)?;
                resolve_sel(st, sel, Some(*target_ix))?;
            }
            Op::FindOne { .. } | Op::FindMany { .. } => {
                return Err("a root field below the root".into())
            }
        }
    }
    Ok(())
}

/// the sort key of a value (keyCompare): Ok(None) nil, Err(()) a value keyCompare can't order
#[derive(Clone, Debug)]
enum SKey<'a> {
    Nil,
    Num(f64),
    Str(&'a [u8]),
    Owned(Vec<u8>),
}

fn sort_key<'a>(b: &'a [u8], p: usize) -> Result<SKey<'a>, ()> {
    let mut q = p;
    let mut v = val::read(b, &mut q);
    match v {
        V::Nil | V::Undef => return Ok(SKey::Nil),
        V::Num(x) if x.is_nan() => return Ok(SKey::Nil),
        _ => {}
    }
    if let V::Date(ms) = v {
        return Ok(SKey::Num(ms));
    }
    if let V::Arr(n) = v {
        if n == 0 {
            return Err(());
        }
        v = val::read(b, &mut q);
    }
    match v {
        V::Bool(x) => Ok(SKey::Num(if x { 1.0 } else { 0.0 })),
        V::Num(x) if !x.is_nan() => Ok(SKey::Num(x)),
        V::Str(s) => Ok(SKey::Str(s)),
        _ => Err(()),
    }
}

fn key_bytes<'a>(k: &'a SKey) -> Option<&'a [u8]> {
    match k {
        SKey::Str(s) => Some(s),
        SKey::Owned(v) => Some(v),
        _ => None,
    }
}

/// keyCompare's comparison of two keys of one field (`dir`: 1 ASC, -1 DESC)
#[cfg(test)]
fn cmp_keys(a: &SKey, b: &SKey, dir: i32) -> Ordering {
    let d = |o: Ordering| if dir < 0 { o.reverse() } else { o };
    match (a, b) {
        (SKey::Nil, SKey::Nil) => Ordering::Equal,
        // (nil last, before the direction)
        (SKey::Nil, _) => d(Ordering::Greater),
        (_, SKey::Nil) => d(Ordering::Less),
        (SKey::Num(x), SKey::Num(y)) => d(x.partial_cmp(y).unwrap_or(Ordering::Equal)),
        _ => d(crate::json::cmp_utf16(
            key_bytes(a).unwrap(),
            key_bytes(b).unwrap(),
        )),
    }
}

/// a sort column: an order-preserving 128-bit prefix per position (u128::MAX: nil) and, for
/// strings the prefix doesn't decide, the full key
struct Col<'a> {
    pre: Vec<u128>,
    full: Vec<Option<SKey<'a>>>,
    strings: bool,
}

/// the first 16 bytes, big-endian, zero-padded, and whether they are the whole string (at most 16
/// bytes, no NUL: then the padding can't tie with a real byte)
fn str_prefix(s: &[u8]) -> (u128, bool) {
    let mut b = [0u8; 16];
    let n = s.len().min(16);
    b[..n].copy_from_slice(&s[..n]);
    (u128::from_be_bytes(b), s.len() <= 16 && !s.contains(&0))
}

/// an f64 as an order-preserving integer (no NaN here)
fn num_prefix(x: f64) -> u128 {
    let x = if x == 0.0 { 0.0 } else { x };
    let bits = x.to_bits();
    let k = if bits >> 63 == 1 {
        !bits
    } else {
        bits | (1 << 63)
    };
    k as u128
}

fn build_order(st: &Store, ty: usize, spec: &[(Slot, bool)]) -> R<SortOrder> {
    let n = st.types[ty].count as usize;
    let mut cols: Vec<Col> = Vec::new();
    for &(slot, _) in spec {
        let mut col = Col {
            pre: Vec::with_capacity(n),
            full: Vec::with_capacity(n),
            strings: false,
        };
        let (mut nums, mut strs) = (false, false);
        for pos in 0..n as u32 {
            let k = match st.node_field(ty, pos, slot) {
                Cell::Id(s) => SKey::Owned(s),
                Cell::At(b, p) => match sort_key(b, p) {
                    Ok(k) => k,
                    Err(()) => {
                        return Err(
                            "a sort field holds values JS can't order by keys (mixed)".into()
                        )
                    }
                },
            };
            let (pre, full) = match &k {
                SKey::Nil => (u128::MAX, None),
                SKey::Num(x) => {
                    nums = true;
                    (num_prefix(*x), None)
                }
                SKey::Str(_) | SKey::Owned(_) => {
                    strs = true;
                    let (p, exact) = str_prefix(key_bytes(&k).unwrap());
                    (p, if exact { None } else { Some(k.clone()) })
                }
            };
            col.pre.push(pre);
            col.full.push(full);
        }
        if nums && strs {
            return Err("a sort field mixes numbers and strings".into());
        }
        col.strings = strs;
        cols.push(col);
    }
    let mut order: Vec<u32> = (0..n as u32).collect();
    // (ties keep list order: the position decides last, so an unstable sort gives the stable order)
    order.sort_unstable_by(|&a, &b| {
        for (g, &(_, desc)) in spec.iter().enumerate() {
            let c = cmp_field(&cols[g], a as usize, b as usize);
            if c != Ordering::Equal {
                return if desc { c.reverse() } else { c };
            }
        }
        a.cmp(&b)
    });
    let mut rank = vec![0u32; n];
    for (i, &p) in order.iter().enumerate() {
        rank[p as usize] = i as u32;
    }
    Ok(SortOrder {
        ty,
        spec: spec.to_vec(),
        order,
        rank,
    })
}

/// keyCompare's ascending comparison of positions a and b of a column (`cmp_keys` of their keys)
fn cmp_field(c: &Col, a: usize, b: usize) -> Ordering {
    let (x, y) = (c.pre[a], c.pre[b]);
    if !c.strings || x == u128::MAX || y == u128::MAX {
        return x.cmp(&y);
    }
    let full = || {
        let ba = c.full[a]
            .as_ref()
            .map_or_else(|| prefix_bytes(x), |k| key_bytes(k).unwrap().to_vec());
        let bb = c.full[b]
            .as_ref()
            .map_or_else(|| prefix_bytes(y), |k| key_bytes(k).unwrap().to_vec());
        crate::json::cmp_utf16(&ba, &bb)
    };
    if x == y {
        return if c.full[a].is_none() && c.full[b].is_none() {
            Ordering::Equal
        } else {
            full()
        };
    }
    // the first differing byte decides, as bytes, unless it is U+E000..U+FFFF against a
    // supplementary code point (UTF-16 order differs there: cmp_utf16)
    let d = ((x ^ y).leading_zeros() / 8) as usize;
    let (bx, by) = (x.to_be_bytes()[d], y.to_be_bytes()[d]);
    if ((0xee..=0xef).contains(&bx) && by >= 0xf0) || ((0xee..=0xef).contains(&by) && bx >= 0xf0) {
        return full();
    }
    x.cmp(&y)
}

/// the string bytes of an exact prefix (strings of at most 16 bytes; trailing zero bytes are the
/// padding unless the string ends in NULs – exact prefixes of such strings compare equal to the
/// shorter ones, so they are never exact: see str_prefix)
fn prefix_bytes(p: u128) -> Vec<u8> {
    let b = p.to_be_bytes();
    let n = b.iter().rposition(|&c| c != 0).map_or(0, |i| i + 1);
    b[..n].to_vec()
}

/// the posting keys of a value (each distinct once); Err: a value no plan may filter on
fn value_keys<'a>(
    b: &'a [u8],
    p: usize,
    out: &mut Vec<KeyRef<'a>>,
    shape_len: &dyn Fn(u32) -> usize,
) -> R<()> {
    out.clear();
    let mut q = p;
    let v = val::read(b, &mut q);
    let scalar = |v: V<'a>| -> Option<KeyRef<'a>> {
        match v {
            V::Str(s) => Some(KeyRef::Str(s)),
            V::Num(x) => match Key::num(x) {
                Some(Key::Num(n)) => Some(KeyRef::Num(n)),
                _ => None,
            },
            V::Bool(x) => Some(KeyRef::Bool(x)),
            _ => None,
        }
    };
    match v {
        V::Cold | V::Unrend => return Err("a filter on a cold or unrenderable value".into()),
        V::Arr(n) => {
            for _ in 0..n {
                let s = q;
                let item = val::read(b, &mut q);
                match item {
                    V::Arr(_) | V::Obj(_) => {
                        q = s;
                        val::skip(b, &mut q, shape_len);
                    }
                    V::Cold | V::Unrend => return Err("a filter on an unrenderable value".into()),
                    _ => {
                        if let Some(k) = scalar(item) {
                            if !out.contains(&k) {
                                out.push(k);
                            }
                        }
                    }
                }
            }
        }
        _ => {
            if let Some(k) = scalar(v) {
                out.push(k);
            }
        }
    }
    Ok(())
}

/// sorts a list of positions (ascending) into the order's order
fn by_rank(st: &Store, order: Option<usize>, v: &mut [u32]) {
    if let Some(o) = order {
        let rank = &st.index.orders[o].rank;
        v.sort_unstable_by_key(|&p| rank[p as usize]);
    }
}

fn build_postings(st: &Store, ty: usize, slot: Slot, order: Option<usize>) -> R<Postings> {
    let mut post = Postings {
        ty,
        slot,
        order,
        strs: HashMap::new(),
        nums: HashMap::new(),
        bools: [Vec::new(), Vec::new()],
    };
    let mut keys = Vec::new();
    let sl = |s: u32| st.shape_len(s);
    // (rows are read in list order – sequential memory – and each list sorted into the order)
    for pos in 0..st.types[ty].count {
        match slot {
            Slot::Id => {
                let id = st.ids.text(st.types[ty].base + pos);
                post.push(KeyRef::Str(&id), pos);
            }
            _ => {
                let Cell::At(b, p) = st.node_field(ty, pos, slot) else {
                    unreachable!()
                };
                value_keys(b, p, &mut keys, &sl)?;
                for &k in &keys {
                    post.push(k, pos);
                }
            }
        }
    }
    for v in post
        .strs
        .values_mut()
        .chain(post.nums.values_mut())
        .chain(post.bools.iter_mut())
    {
        by_rank(st, order, v);
    }
    Ok(post)
}

fn build_refs(
    st: &Store,
    ty: usize,
    slot: Slot,
    list: bool,
    target: usize,
    order: Option<usize>,
) -> R<Refs> {
    let tbase = st.types[target].base;
    let tcount = st.types[target].count as usize;
    // (source position, target position) pairs in list order
    let mut pairs: Vec<(u32, u32)> = Vec::new();
    let mut ords: Vec<u32> = Vec::new();
    let mut missing: Vec<Box<[u8]>> = Vec::new();
    let mut matched: Vec<u32> = Vec::new();
    for pos in 0..st.types[ty].count {
        let Cell::At(b, p) = st.node_field(ty, pos, slot) else {
            return Err("a link on id".into());
        };
        let mut q = p;
        let n = match val::read(b, &mut q) {
            V::Nil | V::Undef => continue,
            V::Str(_) if !list => {
                q = p;
                1
            }
            V::Arr(n) if list => n,
            _ => return Err("a link value is not an id (list)".into()),
        };
        matched.clear();
        for _ in 0..n {
            let V::Str(id) = val::read(b, &mut q) else {
                return Err("a link list item is not an id".into());
            };
            if id.is_empty() {
                continue;
            }
            let ord = st.ids.lookup(id);
            if ord == NONE {
                missing.push(id.into());
                continue;
            }
            ords.push(ord);
            if st.type_of(ord) == target && !matched.contains(&ord) {
                matched.push(ord);
                pairs.push((pos, ord - tbase));
            }
        }
    }
    let mut start = vec![0u32; tcount + 1];
    for &(_, t) in &pairs {
        start[t as usize + 1] += 1;
    }
    for t in 0..tcount {
        start[t + 1] += start[t];
    }
    let mut fill = start.clone();
    let mut posv = vec![0u32; pairs.len()];
    for &(p, t) in &pairs {
        posv[fill[t as usize] as usize] = p;
        fill[t as usize] += 1;
    }
    for t in 0..tcount {
        by_rank(
            st,
            order,
            &mut posv[start[t] as usize..start[t + 1] as usize],
        );
    }
    ords.sort_unstable();
    ords.dedup();
    missing.sort_unstable();
    missing.dedup();
    let mat = if ords.len() + missing.len() <= MAX_NODE_DEPENDENCIES {
        MatDeps::Small { ords, missing }
    } else {
        let mut types: Vec<usize> = ords.iter().map(|&o| st.type_of(o)).collect();
        types.sort_unstable();
        types.dedup();
        MatDeps::Big { types, missing }
    };
    Ok(Refs {
        ty,
        slot,
        list,
        target,
        order,
        start,
        pos: posv,
        mat,
    })
}

/// Resolves a registered plan and builds (or reuses) the indexes it needs.
pub fn prepare(st: &mut Store, plan: &mut Plan) -> R<()> {
    for (_, op) in plan.root.iter_mut() {
        match op {
            Op::Typename(_) => {}
            Op::FindOne { ty, ty_ix, sel, .. } => {
                *ty_ix = type_ix(st, ty)?;
                resolve_sel(st, sel, Some(*ty_ix))?;
            }
            Op::FindMany {
                ty,
                ty_ix,
                filter,
                sort,
                order,
                sel,
                ..
            } => {
                let t = type_ix(st, ty)?;
                *ty_ix = t;
                for (_, c) in sel.iter_mut() {
                    if let ConnSel::Nodes(s) = c {
                        resolve_sel(st, s, Some(t))?;
                    }
                }
                // the sort order
                let mut spec = Vec::new();
                for (f, desc) in sort.iter() {
                    spec.push((resolve_slot(st, t, f, true)?, *desc));
                }
                *order = if spec.is_empty() {
                    None
                } else {
                    match st
                        .index
                        .orders
                        .iter()
                        .position(|o| o.ty == t && o.spec == spec)
                    {
                        Some(i) => Some(i),
                        None => {
                            let t0 = crate::store::now();
                            let o = build_order(st, t, &spec)?;
                            st.stats.order_ms += crate::store::now() - t0;
                            st.index.orders.push(o);
                            Some(st.index.orders.len() - 1)
                        }
                    }
                };
                match filter {
                    None => {}
                    Some(Filter::Own { field, index, .. }) => {
                        let slot = resolve_slot(st, t, field, true)?;
                        *index = match st
                            .index
                            .postings
                            .iter()
                            .position(|p| p.ty == t && p.slot == slot && p.order == *order)
                        {
                            Some(i) => i,
                            None => {
                                let t0 = crate::store::now();
                                let p = build_postings(st, t, slot, *order)?;
                                st.stats.postings_ms += crate::store::now() - t0;
                                st.index.postings.push(p);
                                st.index.postings.len() - 1
                            }
                        };
                    }
                    Some(Filter::Link {
                        field,
                        list,
                        target,
                        index,
                        ..
                    }) => {
                        let slot = resolve_slot(st, t, field, true)?;
                        if slot == Slot::Id {
                            return Err("a link filter on id".into());
                        }
                        let target = link_target(target, st)?;
                        *index = match st.index.refs.iter().position(|r| {
                            r.ty == t
                                && r.slot == slot
                                && r.list == *list
                                && r.order == *order
                                && r.target == target
                        }) {
                            Some(i) => i,
                            None => {
                                let t0 = crate::store::now();
                                let r = build_refs(st, t, slot, *list, target, *order)?;
                                st.stats.refs_ms += crate::store::now() - t0;
                                st.index.refs.push(r);
                                st.index.refs.len() - 1
                            }
                        };
                    }
                }
            }
            _ => return Err("a field below the root at the root".into()),
        }
    }
    Ok(())
}

fn link_target(name: &str, st: &Store) -> R<usize> {
    if name.is_empty() {
        return Err("a link filter without a target type".into());
    }
    match st.type_by_name(name) {
        Some(i) if st.types[i].ingested => Ok(i),
        _ => Err(format!("unknown link target {name}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn col<'a>(keys: &[SKey<'a>]) -> Col<'a> {
        let mut c = Col {
            pre: Vec::new(),
            full: Vec::new(),
            strings: false,
        };
        for k in keys {
            let (p, f) = match k {
                SKey::Nil => (u128::MAX, None),
                SKey::Num(x) => (num_prefix(*x), None),
                _ => {
                    c.strings = true;
                    let (p, exact) = str_prefix(key_bytes(k).unwrap());
                    (p, if exact { None } else { Some(k.clone()) })
                }
            };
            c.pre.push(p);
            c.full.push(f);
        }
        c
    }

    #[test]
    fn prefix_order_is_key_order() {
        let strs: Vec<&[u8]> = vec![
            b"",
            b"a",
            b"a\0",
            b"a\0b",
            b"ab",
            b"abcdefghijklmnop",
            b"abcdefghijklmnopq",
            b"abcdefghijklmnoq",
            "2015-01-01T00:00:00.000Z".as_bytes(),
            "2015-01-01T00:00:01.000Z".as_bytes(),
            "2015-01-01".as_bytes(),
            "\u{e000}".as_bytes(),
            "\u{1f600}".as_bytes(),
            "x\u{ffff}".as_bytes(),
            "x\u{10000}".as_bytes(),
            "abcdefghijklmno\u{e000}".as_bytes(),
            "abcdefghijklmno\u{1f600}".as_bytes(),
            "é".as_bytes(),
            b"z",
        ];
        let mut keys: Vec<SKey> = strs.iter().map(|s| SKey::Str(s)).collect();
        keys.push(SKey::Nil);
        let c = col(&keys);
        for a in 0..keys.len() {
            for b in 0..keys.len() {
                assert_eq!(
                    cmp_field(&c, a, b),
                    cmp_keys(&keys[a], &keys[b], 1),
                    "{:?} {:?}",
                    keys[a],
                    keys[b]
                );
            }
        }
        let nums: Vec<SKey> = [
            -1e300,
            -2.5,
            -0.0,
            0.0,
            1e-300,
            1.0,
            3.5,
            1e300,
            f64::INFINITY,
            f64::NEG_INFINITY,
        ]
        .iter()
        .map(|&x| SKey::Num(x))
        .chain([SKey::Nil])
        .collect();
        let c = col(&nums);
        for a in 0..nums.len() {
            for b in 0..nums.len() {
                assert_eq!(
                    cmp_field(&c, a, b),
                    cmp_keys(&nums[a], &nums[b], 1),
                    "{:?} {:?}",
                    nums[a],
                    nums[b]
                );
            }
        }
    }
}
