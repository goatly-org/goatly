//! The column store of one thread: node types (their rows' ordinals in insertion order), lazily
//! built columns, sort permutations, postings, compiled plans and their cached results.
//!
//! Semantics follow packages/little-gatsby/src/node/schema/query-engine.ts (lazy path, raw values):
//! compareAscending (sort), compileLeaf/compileFilter (filters), filterAndSort/sortOrder (ties in
//! insertion order), listCandidates (eq/in postings) and resolvers.ts distinct/min/max/sum.
//! Whatever the kernels cannot answer exactly is reported as `Status::Unsupported`.

use crate::column::*;
use crate::js::{cmp_utf16, number_to_string};
use crate::msgpack::{head, skip, Val};
use crate::plan::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    Ok = 0,
    /// columns are missing: run a pass over the type's slim rows, then ask again
    NeedColumns = 1,
    /// the JS engine must answer this query
    Unsupported = 2,
    BadHandle = 3,
}

pub struct Order {
    pub keys: Vec<(usize, bool)>,
    /// None: the sort is unsupported for this data
    pub perm: Option<(Vec<u32>, Vec<u32>)>,
}

#[derive(Default)]
pub struct TypeState {
    /// position → ordinal (insertion order)
    pub ords: Vec<u32>,
    /// ordinal → position (u32::MAX: not of this type)
    pub pos_of: Vec<u32>,
    /// 0..n (the result of a query without filter and sort)
    pub iota: Vec<u32>,
    pub cols: Vec<Column>,
    pub orders: Vec<Order>,
}

impl TypeState {
    pub fn new(ords: Vec<u32>) -> Self {
        let max = ords.iter().copied().max().map(|m| m as usize + 1).unwrap_or(0);
        let mut pos_of = vec![u32::MAX; max];
        for (pos, &o) in ords.iter().enumerate() {
            pos_of[o as usize] = pos as u32;
        }
        TypeState { ords, pos_of, ..Default::default() }
    }
    pub fn len(&self) -> usize {
        self.ords.len()
    }
    /// the column of a path (created – incomplete – when missing)
    pub fn column(&mut self, path: &Path) -> (usize, bool) {
        if let Some(i) = self.cols.iter().position(|c| &c.path == path) {
            return (i, self.cols[i].complete);
        }
        self.cols.push(Column::new(path.clone(), self.ords.len()));
        (self.cols.len() - 1, false)
    }
    pub fn pending(&self) -> usize {
        self.cols.iter().filter(|c| !c.complete).count()
    }
    pub fn bytes(&self) -> usize {
        4 * (self.ords.capacity() + self.pos_of.capacity() + self.iota.capacity())
            + self.cols.iter().map(|c| c.bytes()).sum::<usize>()
            + self
                .orders
                .iter()
                .map(|o| o.perm.as_ref().map_or(0, |(a, b)| 4 * (a.capacity() + b.capacity())))
                .sum::<usize>()
    }
}

enum Res {
    Iota,
    Order(usize),
    Owned(Vec<u32>),
}

pub struct PlanState {
    pub spec: PlanSpec,
    res: Option<Res>,
    unsupported: bool,
}

/// the operand of eq/ne, bound to a column's dictionary
struct Target {
    kind: u8,
    num: f64,
    /// STR: its dictionary id (None: no row has it)
    sid: Option<u32>,
}

#[derive(Default)]
struct ValueSet {
    has_null: bool,
    has_true: bool,
    has_false: bool,
    nums: Vec<f64>,
    sids: Vec<u32>,
}

enum COp {
    EqNull,
    NeNull,
    Eq(Target),
    Ne(Target),
    In(ValueSet),
    Nin(ValueSet),
    /// gt/gte/lt/lte: `str_threshold` for string cells vs a string operand (rank bound)
    Cmp { code: u8, num: f64, str_op: bool, threshold: u32 },
}

struct CLeaf {
    col: usize,
    ops: Vec<COp>,
}

pub struct RunOut<'a> {
    pub status: Status,
    pub total: usize,
    pub page: &'a [u32],
}

#[derive(Default)]
pub struct Engine {
    pub types: Vec<Option<TypeState>>,
    pub plans: Vec<Option<PlanState>>,
    /// the type of the pass in progress
    pass: Option<usize>,
    /// items of owned results (bounded like query-engine.ts MAX_RESULT_ITEMS)
    owned_items: usize,
    /// distinct's packed output, the last serialized image
    pub out: Vec<u8>,
    /// freed plan slots (reused by `plan`: no scan over all plans per new plan, which was
    /// quadratic with one plan per page, e.g. 400k `slug: { eq }` plans)
    free_plans: Vec<usize>,
}

const MAX_RESULT_ITEMS: usize = 4_000_000;

#[inline]
fn num_key(x: f64) -> u64 {
    let x = if x == 0.0 { 0.0 } else { x };
    let b = x.to_bits();
    if b >> 63 == 1 {
        !b
    } else {
        b | (1 << 63)
    }
}

#[inline]
fn cmp_num(code: u8, x: f64, y: f64) -> bool {
    match code {
        OP_GT => x > y,
        OP_GTE => x >= y,
        OP_LT => x < y,
        _ => x <= y,
    }
}

impl Engine {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set_type(&mut self, idx: usize, ords: Vec<u32>) {
        if self.types.len() <= idx {
            self.types.resize_with(idx + 1, || None);
        }
        self.types[idx] = Some(TypeState::new(ords));
        self.invalidate_results(idx);
    }

    /// drops the type's columns, orders and the results of its plans (a new generation)
    pub fn invalidate(&mut self, idx: usize) {
        if let Some(Some(t)) = self.types.get_mut(idx) {
            t.cols.clear();
            t.orders.clear();
        }
        self.invalidate_results(idx);
    }

    fn invalidate_results(&mut self, idx: usize) {
        for p in self.plans.iter_mut().flatten() {
            if p.spec.type_idx as usize == idx {
                if let Some(Res::Owned(v)) = &p.res {
                    self.owned_items -= v.len();
                }
                p.res = None;
                p.unsupported = false;
            }
        }
    }

    pub fn plan(&mut self, spec: PlanSpec) -> i32 {
        let st = PlanState { spec, res: None, unsupported: false };
        if let Some(i) = self.free_plans.pop() {
            self.plans[i] = Some(st);
            return i as i32;
        }
        self.plans.push(Some(st));
        self.plans.len() as i32 - 1
    }

    pub fn free_plan(&mut self, h: usize) {
        if let Some(Some(p)) = self.plans.get(h) {
            if let Some(Res::Owned(v)) = &p.res {
                self.owned_items -= v.len();
            }
            self.plans[h] = None;
            self.free_plans.push(h);
        }
    }

    /// Adds the columns of these paths to the type (built by the next pass); the number pending.
    pub fn require(&mut self, type_idx: usize, paths: &[Path]) -> Option<usize> {
        let t = self.types.get_mut(type_idx)?.as_mut()?;
        for p in paths {
            t.column(p);
        }
        Some(t.pending())
    }

    // ---- passes over slim rows --------------------------------------------------------------

    pub fn pass_begin(&mut self, type_idx: usize) -> usize {
        let Some(Some(t)) = self.types.get(type_idx) else { return 0 };
        let n = t.pending();
        self.pass = if n > 0 { Some(type_idx) } else { None };
        n
    }

    /// Reads complete records `[u32 ordinal][u32 len][msgpack map]` of `buf`; returns the bytes
    /// consumed (the rest is the start of a record continued in the next window).
    pub fn pass_feed(&mut self, buf: &[u8]) -> usize {
        let Some(ti) = self.pass else { return buf.len() };
        let t = self.types[ti].as_mut().unwrap();
        let pending: Vec<usize> = (0..t.cols.len()).filter(|&i| !t.cols[i].complete).collect();
        let mut p = 0;
        while p + 8 <= buf.len() {
            let ord = u32::from_le_bytes(buf[p..p + 4].try_into().unwrap()) as usize;
            let len = u32::from_le_bytes(buf[p + 4..p + 8].try_into().unwrap()) as usize;
            if p + 8 + len > buf.len() {
                break;
            }
            let row = &buf[p + 8..p + 8 + len];
            p += 8 + len;
            let pos = match t.pos_of.get(ord) {
                Some(&x) if x != u32::MAX => x as usize,
                _ => continue,
            };
            ingest_row(&mut t.cols, &pending, row, pos);
        }
        p
    }

    pub fn pass_end(&mut self) {
        if let Some(ti) = self.pass.take() {
            let t = self.types[ti].as_mut().unwrap();
            for c in t.cols.iter_mut().filter(|c| !c.complete) {
                c.finish();
            }
        }
    }

    // ---- sort orders --------------------------------------------------------------------------

    /// the index of the order of these sort keys (computed once per type generation)
    fn order(t: &mut TypeState, keys: &[(usize, bool)]) -> usize {
        if let Some(i) = t.orders.iter().position(|o| o.keys == keys) {
            return i;
        }
        let perm = sort_permutation(t, keys);
        t.orders.push(Order { keys: keys.to_vec(), perm });
        t.orders.len() - 1
    }

    // ---- queries --------------------------------------------------------------------------------

    /// Runs plan `h` and returns its page (positions in the type's insertion order).
    pub fn run(&mut self, h: usize, skip: usize, limit: Option<usize>) -> RunOut<'_> {
        let bad = RunOut { status: Status::BadHandle, total: 0, page: &[] };
        let Some(Some(plan)) = self.plans.get(h) else { return bad };
        let ti = plan.spec.type_idx as usize;
        if self.types.get(ti).map_or(true, |t| t.is_none()) {
            return bad;
        }
        if plan.unsupported {
            return RunOut { status: Status::Unsupported, total: 0, page: &[] };
        }
        if plan.res.is_none() {
            match self.compute(h) {
                Status::Ok => {}
                s => return RunOut { status: s, total: 0, page: &[] },
            }
        }
        let plan = self.plans[h].as_ref().unwrap();
        let t = self.types[ti].as_mut().unwrap();
        let all: &[u32] = match plan.res.as_ref().unwrap() {
            Res::Iota => {
                if t.iota.len() != t.len() {
                    t.iota = (0..t.len() as u32).collect();
                }
                &t.iota
            }
            Res::Order(o) => &t.orders[*o].perm.as_ref().unwrap().0,
            Res::Owned(v) => v,
        };
        let total = all.len();
        let start = skip.min(total);
        let end = limit.map_or(total, |l| (start + l).min(total));
        RunOut { status: Status::Ok, total, page: &all[start..end] }
    }

    fn compute(&mut self, h: usize) -> Status {
        let spec = self.plans[h].as_ref().unwrap().spec.clone();
        let ti = spec.type_idx as usize;
        let t = self.types[ti].as_mut().unwrap();
        // the columns (all of them first: one pass builds every missing one)
        let mut need = false;
        let leaf_cols: Vec<usize> = spec
            .leaves
            .iter()
            .map(|l| {
                let (i, ok) = t.column(&l.path);
                need |= !ok;
                i
            })
            .collect();
        let sort_keys: Vec<(usize, bool)> = spec
            .sorts
            .iter()
            .map(|(p, d)| {
                let (i, ok) = t.column(p);
                need |= !ok;
                (i, *d)
            })
            .collect();
        if need {
            return Status::NeedColumns;
        }
        let unsupported = |s: &mut Self| {
            s.plans[h].as_mut().unwrap().unsupported = true;
            Status::Unsupported
        };
        // filters
        let mut leaves = Vec::with_capacity(leaf_cols.len());
        for (leaf, &ci) in spec.leaves.iter().zip(&leaf_cols) {
            match compile_leaf(&mut t.cols[ci], leaf) {
                Some(ops) => leaves.push(CLeaf { col: ci, ops }),
                None => return unsupported(self),
            }
        }
        // sort
        let order = if sort_keys.is_empty() {
            None
        } else {
            let o = Self::order(t, &sort_keys);
            if t.orders[o].perm.is_none() {
                return unsupported(self);
            }
            Some(o)
        };
        // candidates of an indexable eq / in of strings (like findIndexable: the first eq, else in)
        let mut candidates: Option<Vec<u32>> = None;
        let pick = leaves
            .iter()
            .position(|l| l.ops.iter().any(|o| matches!(o, COp::Eq(x) if x.kind == K_STR)))
            .or_else(|| {
                leaves.iter().position(|l| {
                    l.ops.iter().any(|o| matches!(o, COp::In(s) if !s.has_null && !s.has_true && !s.has_false && s.nums.is_empty()))
                })
            });
        if let Some(li) = pick {
            let col = &mut t.cols[leaves[li].col];
            col.ensure_postings();
            let mut ids: Vec<u32> = Vec::new();
            for o in &leaves[li].ops {
                match o {
                    COp::Eq(x) if x.kind == K_STR => {
                        ids = x.sid.into_iter().collect();
                        break;
                    }
                    COp::In(s) if !s.has_null && !s.has_true && !s.has_false && s.nums.is_empty() => {
                        ids = s.sids.clone();
                        break;
                    }
                    _ => {}
                }
            }
            let mut c: Vec<u32> = Vec::new();
            if ids.len() == 1 {
                c.extend_from_slice(col.postings(ids[0]));
            } else {
                for &id in &ids {
                    c.extend_from_slice(col.postings(id));
                }
                c.sort_unstable();
                c.dedup();
            }
            candidates = Some(c);
        }
        let t = self.types[ti].as_ref().unwrap();
        let matches = |k: u32| leaves.iter().all(|l| l.ops.iter().all(|op| eval(&t.cols[l.col], op, k as usize)));
        let res = match (order, candidates) {
            (Some(o), None) => {
                if leaves.is_empty() {
                    Res::Order(o)
                } else {
                    let perm = &t.orders[o].perm.as_ref().unwrap().0;
                    Res::Owned(perm.iter().copied().filter(|&k| matches(k)).collect())
                }
            }
            (Some(o), Some(c)) => {
                let rank = &t.orders[o].perm.as_ref().unwrap().1;
                let mut v: Vec<u32> = c.into_iter().filter(|&k| matches(k)).collect();
                v.sort_unstable_by_key(|&k| rank[k as usize]);
                Res::Owned(v)
            }
            (None, Some(c)) => Res::Owned(c.into_iter().filter(|&k| matches(k)).collect()),
            (None, None) => {
                if leaves.is_empty() {
                    Res::Iota
                } else {
                    Res::Owned((0..t.len() as u32).filter(|&k| matches(k)).collect())
                }
            }
        };
        if let Res::Owned(v) = &res {
            self.owned_items += v.len();
            if self.owned_items > MAX_RESULT_ITEMS {
                // (evict the other plans' owned results)
                for (i, p) in self.plans.iter_mut().enumerate() {
                    if i == h {
                        continue;
                    }
                    if let Some(p) = p {
                        if let Some(Res::Owned(_)) = &p.res {
                            p.res = None;
                        }
                    }
                }
                self.owned_items = v.len();
            }
        }
        self.plans[h].as_mut().unwrap().res = Some(res);
        Status::Ok
    }

    /// resolvers.ts distinct over the page of plan `h`: the sorted distinct `String(v)` of the
    /// path's values (packed `[u32 count]([u32 len][utf8])*` into `self.out`).
    pub fn distinct(&mut self, h: usize, path: &Path, skip: usize, limit: Option<usize>) -> Status {
        let st = self.run(h, skip, limit).status;
        if st != Status::Ok {
            return st;
        }
        let ti = self.plans[h].as_ref().unwrap().spec.type_idx as usize;
        let (ci, ok) = self.types[ti].as_mut().unwrap().column(path);
        if !ok {
            return Status::NeedColumns;
        }
        let page: Vec<u32> = self.run(h, skip, limit).page.to_vec();
        let t = self.types[ti].as_ref().unwrap();
        let col = &t.cols[ci];
        if col.flags & (UNREADABLE | F_OBJ) != 0 {
            return Status::Unsupported;
        }
        let mut seen = vec![false; col.dict.len()];
        let mut extra: Vec<Vec<u8>> = Vec::new();
        let mut add = |tag: u8, val: u32, extra: &mut Vec<Vec<u8>>| match tag {
            T_STR => seen[val as usize] = true,
            T_NUM => {
                let mut s = Vec::new();
                number_to_string(col.nums[val as usize], &mut s);
                extra.push(s);
            }
            T_TRUE => extra.push(b"true".to_vec()),
            T_FALSE => extra.push(b"false".to_vec()),
            _ => {}
        };
        for &k in &page {
            let k = k as usize;
            match col.tag[k] {
                T_ARR => {
                    for e in col.elems(col.val[k]) {
                        add(col.el_tag[e], col.el_val[e], &mut extra);
                    }
                }
                tag => add(tag, col.val[k], &mut extra),
            }
        }
        let mut strs: Vec<&[u8]> = col.dict.by_rank.iter().filter(|&&id| seen[id as usize]).map(|&id| col.dict.get(id)).collect();
        if !extra.is_empty() {
            extra.sort_unstable();
            extra.dedup();
            strs.extend(extra.iter().map(|v| v.as_slice()));
            strs.sort_unstable_by(|a, b| cmp_utf16(a, b));
            strs.dedup();
        }
        let out = &mut self.out;
        out.clear();
        out.extend_from_slice(&(strs.len() as u32).to_le_bytes());
        for s in strs {
            out.extend_from_slice(&(s.len() as u32).to_le_bytes());
            out.extend_from_slice(s);
        }
        Status::Ok
    }

    /// resolvers.ts min (0) / max (1) / sum (2) over the page of plan `h`: Ok(None) = null
    pub fn aggregate(&mut self, h: usize, path: &Path, kind: u32, skip: usize, limit: Option<usize>) -> Result<Option<f64>, Status> {
        let st = self.run(h, skip, limit).status;
        if st != Status::Ok {
            return Err(st);
        }
        let ti = self.plans[h].as_ref().unwrap().spec.type_idx as usize;
        let (ci, ok) = self.types[ti].as_mut().unwrap().column(path);
        if !ok {
            return Err(Status::NeedColumns);
        }
        let page: Vec<u32> = self.run(h, skip, limit).page.to_vec();
        let col = &mut self.types[ti].as_mut().unwrap().cols[ci];
        if col.flags & (UNREADABLE | F_OBJ | F_NESTED) != 0 {
            return Err(Status::Unsupported);
        }
        if col.flags & F_STRS != 0 {
            col.dict.ensure_nums();
        }
        let col = &*col;
        let mut acc: Option<f64> = None;
        let mut push = |tag: u8, val: u32| {
            let v = match tag {
                T_NUM => col.nums[val as usize],
                T_STR => col.dict.nums[val as usize],
                T_TRUE => 1.0,
                T_FALSE => 0.0,
                _ => return,
            };
            if v.is_nan() {
                return;
            }
            acc = Some(match (acc, kind) {
                (None, 2) => 0.0 + v,
                (None, _) => v,
                // (Math.min/max: -0 < +0)
                (Some(a), 0) => {
                    if v < a || (v == 0.0 && a == 0.0 && v.is_sign_negative()) {
                        v
                    } else {
                        a
                    }
                }
                (Some(a), 1) => {
                    if v > a || (v == 0.0 && a == 0.0 && a.is_sign_negative()) {
                        v
                    } else {
                        a
                    }
                }
                (Some(a), _) => a + v,
            });
        };
        for &k in &page {
            let k = k as usize;
            match col.tag[k] {
                T_ARR => {
                    for e in col.elems(col.val[k]) {
                        push(col.el_tag[e], col.el_val[e]);
                    }
                }
                tag => push(tag, col.val[k]),
            }
        }
        Ok(acc)
    }

    pub fn bytes(&self) -> usize {
        self.types.iter().flatten().map(|t| t.bytes()).sum()
    }
}

/// Sets the pending columns of a row (`pos`) from its slim row map.
fn ingest_row(cols: &mut [Column], pending: &[usize], row: &[u8], pos: usize) {
    for &i in pending {
        cols[i].set_missing(pos);
    }
    let broken = |cols: &mut [Column]| {
        for &i in pending {
            cols[i].flags |= F_BROKEN;
        }
    };
    let Some((Val::Map { n, body }, _)) = head(row, 0) else { return broken(cols) };
    let mut p = body;
    for _ in 0..n {
        let Some((k, q)) = head(row, p) else { return broken(cols) };
        let Some((v, _)) = head(row, q) else { return broken(cols) };
        if let Val::Str(key) = k {
            if key == b"\0lg" {
                // { o: [omitted field names], q: [opaque field names] }
                if let Val::Map { n: mn, body: mb } = v {
                    let mut mp = mb;
                    for _ in 0..mn {
                        let Some((mk, mq)) = head(row, mp) else { return broken(cols) };
                        let flag = if mk == Val::Str(b"o") { F_OMITTED } else { F_OPAQUE };
                        if let Some((Val::Arr { n: an, body: ab }, _)) = head(row, mq) {
                            let mut ap = ab;
                            for _ in 0..an {
                                if let Some((Val::Str(name), _)) = head(row, ap) {
                                    for &i in pending {
                                        if cols[i].head() == name {
                                            cols[i].flags |= flag;
                                        }
                                    }
                                }
                                let Some(next) = skip(row, ap) else { return broken(cols) };
                                ap = next;
                            }
                        }
                        let Some(next) = skip(row, mq) else { return broken(cols) };
                        mp = next;
                    }
                }
            } else {
                for &i in pending {
                    if cols[i].head() == key {
                        cols[i].set_from(row, pos, v);
                    }
                }
            }
        }
        let Some(next) = skip(row, q) else { return broken(cols) };
        p = next;
    }
}

/// compareAscending's normalized key of a value: None = nil (null, undefined, NaN); Err = a value
/// the comparison is not a consistent order for (an empty array, an array starting with
/// null/NaN/an object, an object).
#[inline]
fn sort_key(col: &Column, pos: usize) -> Result<Option<(bool, u64)>, ()> {
    let scalar = |tag: u8, val: u32, top: bool| -> Result<Option<(bool, u64)>, ()> {
        match tag {
            T_MISSING | T_NULL => {
                if top {
                    Ok(None)
                } else {
                    Err(())
                }
            }
            T_NUM => {
                let x = col.nums[val as usize];
                if x.is_nan() {
                    if top {
                        Ok(None)
                    } else {
                        Err(())
                    }
                } else {
                    Ok(Some((false, num_key(x))))
                }
            }
            T_FALSE => Ok(Some((false, num_key(0.0)))),
            T_TRUE => Ok(Some((false, num_key(1.0)))),
            T_STR => Ok(Some((true, col.dict.rank[val as usize] as u64))),
            _ => Err(()),
        }
    };
    match col.tag[pos] {
        T_ARR => {
            let r = col.elems(col.val[pos]);
            if r.is_empty() {
                return Err(());
            }
            scalar(col.el_tag[r.start], col.el_val[r.start], false)
        }
        tag => scalar(tag, col.val[pos], true),
    }
}

/// The positions of all rows in the sort's order, and the rank of each position (sortOrder).
fn sort_permutation(t: &TypeState, keys: &[(usize, bool)]) -> Option<(Vec<u32>, Vec<u32>)> {
    let n = t.len();
    let mut cols_keys: Vec<Vec<u64>> = Vec::with_capacity(keys.len());
    for &(ci, desc) in keys {
        let col = &t.cols[ci];
        if col.flags & (UNREADABLE | F_NESTED | F_OBJ) != 0 {
            return None;
        }
        let (mut saw_num, mut saw_str) = (false, false);
        let mut k = Vec::with_capacity(n);
        for pos in 0..n {
            let key = match sort_key(col, pos) {
                Err(()) => return None,
                Ok(None) => {
                    if desc {
                        0
                    } else {
                        u64::MAX
                    }
                }
                Ok(Some((is_str, x))) => {
                    if is_str {
                        saw_str = true
                    } else {
                        saw_num = true
                    }
                    if desc {
                        !x
                    } else {
                        x
                    }
                }
            };
            k.push(key);
        }
        if saw_num && saw_str {
            return None;
        }
        cols_keys.push(k);
    }
    let order: Vec<u32> = if cols_keys.len() == 1 {
        let k = &cols_keys[0];
        let mut pairs: Vec<(u64, u32)> = (0..n as u32).map(|p| (k[p as usize], p)).collect();
        pairs.sort_unstable();
        pairs.into_iter().map(|(_, p)| p).collect()
    } else {
        let mut v: Vec<u32> = (0..n as u32).collect();
        v.sort_unstable_by(|&a, &b| {
            for k in &cols_keys {
                let c = k[a as usize].cmp(&k[b as usize]);
                if c != core::cmp::Ordering::Equal {
                    return c;
                }
            }
            a.cmp(&b)
        });
        v
    };
    let mut rank = vec![0u32; n];
    for (i, &p) in order.iter().enumerate() {
        rank[p as usize] = i as u32;
    }
    Some((order, rank))
}

/// compileLeaf against a column: None = unsupported
fn compile_leaf(col: &mut Column, leaf: &Leaf) -> Option<Vec<COp>> {
    if col.flags & (UNREADABLE | F_THROUGH | F_NESTED) != 0 {
        return None;
    }
    let mut out = Vec::new();
    for op in &leaf.ops {
        let target = |col: &Column, x: &Operand| Target {
            kind: x.kind,
            num: x.num,
            sid: if x.kind == K_STR { col.dict.find(&x.s).ok() } else { None },
        };
        out.push(match op.code {
            OP_EQ | OP_NE => {
                let x = &op.operands[0];
                match (op.code, x.kind) {
                    (OP_EQ, K_NULL) => COp::EqNull,
                    (_, K_NULL) => COp::NeNull,
                    (OP_EQ, _) => COp::Eq(target(col, x)),
                    _ => COp::Ne(target(col, x)),
                }
            }
            OP_IN | OP_NIN => {
                let mut s = ValueSet::default();
                for x in &op.operands {
                    match x.kind {
                        K_NULL => s.has_null = true,
                        K_TRUE => s.has_true = true,
                        K_FALSE => s.has_false = true,
                        K_NUM => s.nums.push(x.num),
                        _ => {
                            if let Ok(id) = col.dict.find(&x.s) {
                                s.sids.push(id)
                            }
                        }
                    }
                }
                s.sids.sort_unstable();
                s.sids.dedup();
                if op.code == OP_IN {
                    COp::In(s)
                } else {
                    COp::Nin(s)
                }
            }
            code => {
                if col.flags & F_OBJ != 0 {
                    return None;
                }
                let x = &op.operands[0];
                let str_op = x.kind == K_STR;
                let mut threshold = 0;
                if str_op {
                    let (r, found) = match col.dict.find(&x.s) {
                        Ok(id) => (col.dict.rank[id as usize], true),
                        Err(r) => (r, false),
                    };
                    threshold = match code {
                        OP_GT | OP_LTE => r + found as u32,
                        _ => r,
                    };
                } else if col.flags & F_STRS != 0 {
                    col.dict.ensure_nums();
                }
                COp::Cmp { code, num: x.num, str_op, threshold }
            }
        });
    }
    Some(out)
}

#[inline]
fn strict_eq(col: &Column, tag: u8, val: u32, t: &Target) -> bool {
    match tag {
        T_NUM => t.kind == K_NUM && col.nums[val as usize] == t.num,
        T_STR => t.sid == Some(val),
        T_TRUE => t.kind == K_TRUE,
        T_FALSE => t.kind == K_FALSE,
        _ => false,
    }
}

#[inline]
fn in_set(col: &Column, tag: u8, val: u32, s: &ValueSet) -> bool {
    match tag {
        T_NUM => {
            let x = col.nums[val as usize];
            s.nums.iter().any(|&y| y == x)
        }
        T_STR => s.sids.binary_search(&val).is_ok(),
        T_TRUE => s.has_true,
        T_FALSE => s.has_false,
        T_NULL => s.has_null,
        _ => false,
    }
}

#[inline]
fn cmp_cell(col: &Column, tag: u8, val: u32, code: u8, num: f64, str_op: bool, threshold: u32) -> bool {
    match tag {
        T_NUM => cmp_num(code, col.nums[val as usize], num),
        T_TRUE => cmp_num(code, 1.0, num),
        T_FALSE => cmp_num(code, 0.0, num),
        T_STR => {
            if str_op {
                let r = col.dict.rank[val as usize];
                match code {
                    OP_GT | OP_GTE => r >= threshold,
                    _ => r < threshold,
                }
            } else {
                cmp_num(code, col.dict.nums[val as usize], num)
            }
        }
        _ => false,
    }
}

/// one compiled operator of compileLeaf on the value of `pos`
#[inline]
fn eval(col: &Column, op: &COp, pos: usize) -> bool {
    let tag = col.tag[pos];
    let val = col.val[pos];
    let is_arr = tag == T_ARR;
    match op {
        COp::EqNull => tag == T_MISSING || tag == T_NULL || (is_arr && col.arr_len[val as usize] == 0),
        COp::NeNull => !(tag == T_MISSING || tag == T_NULL || (is_arr && col.arr_len[val as usize] == 0)),
        COp::Eq(t) | COp::Ne(t) => {
            let hit = if is_arr {
                col.elems(val).any(|e| strict_eq(col, col.el_tag[e], col.el_val[e], t))
            } else {
                strict_eq(col, tag, val, t)
            };
            hit == matches!(op, COp::Eq(_))
        }
        COp::In(s) => {
            if tag == T_MISSING || tag == T_NULL {
                return s.has_null;
            }
            if is_arr {
                return col.elems(val).any(|e| in_set(col, col.el_tag[e], col.el_val[e], s));
            }
            in_set(col, tag, val, s)
        }
        COp::Nin(s) => {
            if tag == T_MISSING || tag == T_NULL {
                return !s.has_null;
            }
            if is_arr {
                return col.elems(val).all(|e| !in_set(col, col.el_tag[e], col.el_val[e], s));
            }
            !in_set(col, tag, val, s)
        }
        &COp::Cmp { code, num, str_op, threshold } => {
            if is_arr {
                col.elems(val).any(|e| cmp_cell(col, col.el_tag[e], col.el_val[e], code, num, str_op, threshold))
            } else {
                cmp_cell(col, tag, val, code, num, str_op, threshold)
            }
        }
    }
}
