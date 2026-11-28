//! Native golden tests of the kernels: values packed like msgpackr's plain mode, expected results
//! worked out from query-engine.ts semantics (compareAscending, compileLeaf/compileFilter,
//! filterAndSort, resolvers.ts distinct/min/max/sum). The JS parity check against the real TS
//! engine is packages/little-gatsby-wasm/bench/columns-parity.mjs.

use lg_columns::engine::{Engine, Status};
use lg_columns::plan::*;

#[derive(Clone, Debug)]
enum J {
    Null,
    B(bool),
    N(f64),
    S(&'static str),
    A(Vec<J>),
    O(Vec<(&'static str, J)>),
    /// a Date (msgpack timestamp ext)
    Date,
}

fn pack(v: &J, o: &mut Vec<u8>) {
    match v {
        J::Null => o.push(0xc0),
        J::B(b) => o.push(if *b { 0xc3 } else { 0xc2 }),
        J::N(x) => {
            if x.fract() == 0.0 && *x >= 0.0 && *x < 128.0 && !(x.is_sign_negative()) {
                o.push(*x as u8)
            } else {
                o.push(0xcb);
                o.extend_from_slice(&x.to_bits().to_be_bytes());
            }
        }
        J::S(s) => {
            o.push(0xd9);
            o.push(s.len() as u8);
            o.extend_from_slice(s.as_bytes());
        }
        J::A(a) => {
            o.push(0xdc);
            o.extend_from_slice(&(a.len() as u16).to_be_bytes());
            for x in a {
                pack(x, o);
            }
        }
        J::O(m) => {
            o.push(0xde);
            o.extend_from_slice(&(m.len() as u16).to_be_bytes());
            for (k, x) in m {
                pack(&J::S(k), o);
                pack(x, o);
            }
        }
        J::Date => o.extend_from_slice(&[0xd6, 0xff, 0, 0, 0, 0]),
    }
}

/// records of rows (ordinal = position), the `field` of each row (None: missing)
fn records(rows: &[Vec<(&'static str, J)>]) -> Vec<u8> {
    let mut out = Vec::new();
    for (i, r) in rows.iter().enumerate() {
        let mut m = Vec::new();
        pack(&J::O(r.clone()), &mut m);
        out.extend_from_slice(&(i as u32).to_le_bytes());
        out.extend_from_slice(&(m.len() as u32).to_le_bytes());
        out.extend_from_slice(&m);
    }
    out
}

fn path(p: &str) -> Path {
    p.split('.').map(|s| s.as_bytes().to_vec()).collect()
}

fn opnd(v: &J) -> Operand {
    match v {
        J::Null => Operand { kind: K_NULL, num: 0.0, s: vec![] },
        J::B(b) => Operand { kind: if *b { K_TRUE } else { K_FALSE }, num: *b as u8 as f64, s: vec![] },
        J::N(x) => Operand { kind: K_NUM, num: *x, s: vec![] },
        J::S(s) => Operand {
            kind: K_STR,
            num: lg_columns::js::string_to_number(s.as_bytes()),
            s: s.as_bytes().to_vec(),
        },
        _ => panic!(),
    }
}

struct Q {
    e: Engine,
    data: Vec<u8>,
}

impl Q {
    fn new(rows: Vec<Vec<(&'static str, J)>>) -> Q {
        let mut e = Engine::new();
        e.set_type(0, (0..rows.len() as u32).collect());
        Q { e, data: records(&rows) }
    }
    /// runs a plan, doing the passes it asks for (in windows of `window` bytes)
    fn run_spec(&mut self, spec: PlanSpec, skip: usize, limit: Option<usize>) -> Result<(usize, Vec<u32>), Status> {
        let h = self.e.plan(spec) as usize;
        loop {
            let r = self.e.run(h, skip, limit);
            match r.status {
                Status::Ok => return Ok((r.total, r.page.to_vec())),
                Status::NeedColumns => self.pass(7),
                s => return Err(s),
            }
        }
    }
    fn pass(&mut self, window: usize) {
        self.e.pass_begin(0);
        let mut off = 0;
        while off < self.data.len() {
            let end = (off + window.max(64)).min(self.data.len());
            let mut used = self.e.pass_feed(&self.data[off..end]);
            if used == 0 {
                // (a record longer than the window)
                used = self.e.pass_feed(&self.data[off..]);
            }
            off += used;
        }
        self.e.pass_end();
    }
    fn q(&mut self, leaves: Vec<(&str, Vec<(u8, Vec<J>)>)>, sorts: Vec<(&str, bool)>) -> Result<Vec<u32>, Status> {
        let spec = PlanSpec {
            type_idx: 0,
            first_only: false,
            sorts: sorts.into_iter().map(|(p, d)| (path(p), d)).collect(),
            leaves: leaves
                .into_iter()
                .map(|(p, ops)| Leaf {
                    path: path(p),
                    ops: ops.into_iter().map(|(code, xs)| Op { code, operands: xs.iter().map(opnd).collect() }).collect(),
                })
                .collect(),
        };
        self.run_spec(spec, 0, None).map(|(_, v)| v)
    }
}

fn rows_of(vals: Vec<Option<J>>) -> Vec<Vec<(&'static str, J)>> {
    vals.into_iter()
        .enumerate()
        .map(|(i, v)| {
            let mut r = vec![("id", J::N(i as f64))];
            if let Some(v) = v {
                r.push(("f", v));
            }
            r
        })
        .collect()
}

#[test]
fn sort_nil_last_and_ties_in_insertion_order() {
    use J::*;
    let mut q = Q::new(rows_of(vec![Some(N(2.0)), None, Some(Null), Some(N(1.0)), Some(N(2.0)), Some(N(f64::NAN)), Some(B(true))]));
    // asc: 1 (3), true=1 (6), 2 (0), 2 (4), then nil in order 1, 2, 5
    assert_eq!(q.q(vec![], vec![("f", false)]).unwrap(), vec![3, 6, 0, 4, 1, 2, 5]);
    // desc: nil first (in order), then 2, 2 (ties ascending), then 1s
    assert_eq!(q.q(vec![], vec![("f", true)]).unwrap(), vec![1, 2, 5, 0, 4, 3, 6]);
}

#[test]
fn sort_arrays_by_first_element_and_unsupported_mixes() {
    use J::*;
    let mut q = Q::new(rows_of(vec![Some(A(vec![S("b"), S("a")])), Some(S("a")), Some(A(vec![S("c")]))]));
    assert_eq!(q.q(vec![], vec![("f", false)]).unwrap(), vec![1, 0, 2]);
    // numbers and strings: `1 > "a"` is false both ways – no order
    let mut q = Q::new(rows_of(vec![Some(N(1.0)), Some(S("a"))]));
    assert_eq!(q.q(vec![], vec![("f", false)]), Err(Status::Unsupported));
    // an empty array compares as equal to everything
    let mut q = Q::new(rows_of(vec![Some(N(1.0)), Some(A(vec![]))]));
    assert_eq!(q.q(vec![], vec![("f", false)]), Err(Status::Unsupported));
}

#[test]
fn utf16_string_order() {
    use J::*;
    let mut q = Q::new(rows_of(vec![Some(S("\u{1F600}")), Some(S("\u{E000}")), Some(S("z")), Some(S("Z")), Some(S("é"))]));
    // code units: Z (5A) < z (7A) < é (E9) < U+D83D.. (surrogate) < U+E000
    assert_eq!(q.q(vec![], vec![("f", false)]).unwrap(), vec![3, 2, 4, 0, 1]);
}

#[test]
fn multi_key_sort() {
    use J::*;
    let rows = vec![
        vec![("a", N(1.0)), ("b", S("x"))],
        vec![("a", N(0.0)), ("b", S("y"))],
        vec![("a", N(1.0)), ("b", S("y"))],
        vec![("a", N(0.0)), ("b", S("x"))],
    ];
    let mut q = Q::new(rows);
    assert_eq!(q.q(vec![], vec![("a", false), ("b", true)]).unwrap(), vec![1, 3, 2, 0]);
}

#[test]
fn eq_ne_null_rules() {
    use J::*;
    let vals = vec![Some(Null), None, Some(A(vec![])), Some(A(vec![Null])), Some(S("x")), Some(A(vec![S("x"), S("y")])), Some(O(vec![]))];
    let mut q = Q::new(rows_of(vals));
    assert_eq!(q.q(vec![("f", vec![(OP_EQ, vec![Null])])], vec![]).unwrap(), vec![0, 1, 2]);
    assert_eq!(q.q(vec![("f", vec![(OP_NE, vec![Null])])], vec![]).unwrap(), vec![3, 4, 5, 6]);
    assert_eq!(q.q(vec![("f", vec![(OP_EQ, vec![S("x")])])], vec![]).unwrap(), vec![4, 5]);
    assert_eq!(q.q(vec![("f", vec![(OP_NE, vec![S("x")])])], vec![]).unwrap(), vec![0, 1, 2, 3, 6]);
    assert_eq!(q.q(vec![("f", vec![(OP_EQ, vec![S("nope")])])], vec![]).unwrap(), Vec::<u32>::new());
}

#[test]
fn in_nin_with_null() {
    use J::*;
    let vals = vec![Some(Null), None, Some(A(vec![])), Some(A(vec![Null, S("a")])), Some(S("a")), Some(S("b")), Some(N(1.0))];
    let mut q = Q::new(rows_of(vals));
    assert_eq!(q.q(vec![("f", vec![(OP_IN, vec![S("a"), Null])])], vec![]).unwrap(), vec![0, 1, 3, 4]);
    assert_eq!(q.q(vec![("f", vec![(OP_IN, vec![S("a")])])], vec![]).unwrap(), vec![3, 4]);
    assert_eq!(q.q(vec![("f", vec![(OP_NIN, vec![S("a")])])], vec![]).unwrap(), vec![0, 1, 2, 5, 6]);
    assert_eq!(q.q(vec![("f", vec![(OP_NIN, vec![S("b"), Null])])], vec![]).unwrap(), vec![2, 4, 6]);
    assert_eq!(q.q(vec![("f", vec![(OP_IN, vec![N(1.0), S("b")])])], vec![]).unwrap(), vec![5, 6]);
}

#[test]
fn comparisons_coerce_like_js() {
    use J::*;
    let vals = vec![Some(N(5.0)), Some(S("10")), Some(S("abc")), Some(B(true)), Some(Null), Some(A(vec![N(1.0), N(20.0)])), Some(S("2"))];
    let mut q = Q::new(rows_of(vals));
    // x > 3: 5, "10" (ToNumber), [1,20] (some); not "abc" (NaN), true (1), null, "2"
    assert_eq!(q.q(vec![("f", vec![(OP_GT, vec![N(3.0)])])], vec![]).unwrap(), vec![0, 1, 5]);
    // x > "3": strings compare as strings ("abc" > "3"; "10" < "3"); numbers with ToNumber("3")
    assert_eq!(q.q(vec![("f", vec![(OP_GT, vec![S("3")])])], vec![]).unwrap(), vec![0, 2, 5]);
    // x <= null (0): nothing non-null is <= 0 except... none here; null itself is excluded
    assert_eq!(q.q(vec![("f", vec![(OP_LTE, vec![Null])])], vec![]).unwrap(), Vec::<u32>::new());
    // gte + lt on one leaf
    assert_eq!(q.q(vec![("f", vec![(OP_GTE, vec![N(1.0)]), (OP_LT, vec![N(6.0)])])], vec![]).unwrap(), vec![0, 3, 5, 6]);
}

#[test]
fn nested_paths_missing_parent_is_empty() {
    use J::*;
    let rows = vec![
        vec![("n", O(vec![("x", N(1.0))]))],
        vec![("n", Null)],
        vec![],
        vec![("n", O(vec![("x", N(2.0))]))],
        vec![("n", N(3.0))],
    ];
    let mut q = Q::new(rows);
    assert_eq!(q.q(vec![("n.x", vec![(OP_NE, vec![N(1.0)])])], vec![]).unwrap(), vec![1, 2, 3, 4]);
    assert_eq!(q.q(vec![("n.x", vec![(OP_NIN, vec![N(2.0)])])], vec![]).unwrap(), vec![0, 1, 2, 4]);
    assert_eq!(q.q(vec![], vec![("n.x", true)]).unwrap(), vec![1, 2, 4, 3, 0]);
    // an array on the way: filters test "some element" – unsupported
    let mut q = Q::new(vec![vec![("n", A(vec![O(vec![("x", N(1.0))])]))]]);
    assert_eq!(q.q(vec![("n.x", vec![(OP_EQ, vec![N(1.0)])])], vec![]), Err(Status::Unsupported));
    // ... but sorting flattens like getValueAt
    assert_eq!(q.q(vec![], vec![("n.x", false)]).unwrap(), vec![0]);
}

#[test]
fn opaque_values_are_unsupported() {
    use J::*;
    let mut q = Q::new(rows_of(vec![Some(Date), Some(S("a"))]));
    assert_eq!(q.q(vec![("f", vec![(OP_EQ, vec![S("a")])])], vec![]), Err(Status::Unsupported));
    // rows naming the field as left out / opaque (the writer's "\0lg" entry)
    let mut q = Q::new(vec![vec![("\0lg", O(vec![("o", A(vec![S("f")]))])), ("g", N(1.0))], vec![("f", S("x"))]]);
    assert_eq!(q.q(vec![("f", vec![(OP_EQ, vec![S("x")])])], vec![]), Err(Status::Unsupported));
    assert_eq!(q.q(vec![("g", vec![(OP_EQ, vec![N(1.0)])])], vec![]).unwrap(), vec![0]);
}

#[test]
fn indexed_in_with_sort_and_pagination() {
    use J::*;
    let tags = ["a", "b", "c"];
    let rows: Vec<Vec<(&'static str, J)>> = (0..300)
        .map(|i| {
            vec![
                ("date", N(((i * 7919) % 300) as f64)),
                ("tags", A(vec![S(tags[i % 3]), S(tags[(i / 3) % 3])])),
            ]
        })
        .collect();
    let mut q = Q::new(rows.clone());
    let all = q.q(vec![("tags", vec![(OP_IN, vec![S("b")])])], vec![("date", true)]).unwrap();
    // reference: filter + stable sort
    let mut want: Vec<u32> = (0..300u32).filter(|&i| tags[i as usize % 3] == "b" || tags[(i as usize / 3) % 3] == "b").collect();
    want.sort_by(|&a, &b| ((b * 7919) % 300).cmp(&((a * 7919) % 300)).then(a.cmp(&b)));
    assert_eq!(all, want);
    let spec = PlanSpec {
        type_idx: 0,
        first_only: false,
        sorts: vec![(path("date"), true)],
        leaves: vec![Leaf { path: path("tags"), ops: vec![Op { code: OP_IN, operands: vec![opnd(&S("b"))] }] }],
    };
    let (total, page) = q.run_spec(spec, 20, Some(20)).unwrap();
    assert_eq!(total, want.len());
    assert_eq!(page, want[20..40].to_vec());
}

#[test]
fn distinct_and_aggregates() {
    use J::*;
    let vals = vec![Some(A(vec![S("b"), N(1.0)])), Some(S("a")), Some(A(vec![A(vec![S("c")]), B(true)])), Some(Null), Some(S("1")), Some(N(0.5))];
    let mut q = Q::new(rows_of(vals));
    let h = q.e.plan(PlanSpec { type_idx: 0, first_only: false, sorts: vec![], leaves: vec![] }) as usize;
    assert_eq!(q.e.run(h, 0, None).status, Status::Ok);
    assert_eq!(q.e.distinct(h, &path("f"), 0, None), Status::NeedColumns);
    q.pass(1 << 20);
    assert_eq!(q.e.distinct(h, &path("f"), 0, None), Status::Ok);
    let out = &q.e.out;
    let n = u32::from_le_bytes(out[0..4].try_into().unwrap());
    let mut p = 4;
    let mut got = Vec::new();
    for _ in 0..n {
        let len = u32::from_le_bytes(out[p..p + 4].try_into().unwrap()) as usize;
        got.push(String::from_utf8(out[p + 4..p + 4 + len].to_vec()).unwrap());
        p += 4 + len;
    }
    assert_eq!(got, vec!["0.5", "1", "a", "b", "c", "true"]);
    // nested arrays: Number([..]) – unsupported for numeric aggregates
    assert_eq!(q.e.aggregate(h, &path("f"), 1, 0, None), Err(Status::Unsupported));
    let mut q = Q::new(rows_of(vec![Some(N(3.0)), Some(S("10")), Some(S("x")), Some(A(vec![N(-1.0), B(true)])), Some(Null)]));
    let h = q.e.plan(PlanSpec { type_idx: 0, first_only: false, sorts: vec![], leaves: vec![] }) as usize;
    q.e.run(h, 0, None);
    q.e.require(0, &[path("f")]);
    q.pass(1 << 20);
    assert_eq!(q.e.aggregate(h, &path("f"), 0, 0, None), Ok(Some(-1.0)));
    assert_eq!(q.e.aggregate(h, &path("f"), 1, 0, None), Ok(Some(10.0)));
    assert_eq!(q.e.aggregate(h, &path("f"), 2, 0, None), Ok(Some(13.0)));
}

#[test]
fn image_round_trip() {
    use J::*;
    let rows: Vec<Vec<(&'static str, J)>> = (0..50).map(|i| vec![("d", N((50 - i) as f64)), ("t", S(["x", "y"][i % 2]))]).collect();
    let mut q = Q::new(rows);
    let a = q.q(vec![("t", vec![(OP_EQ, vec![S("y")])])], vec![("d", false)]).unwrap();
    let mut img = Vec::new();
    lg_columns::image::serialize(q.e.types[0].as_ref().unwrap(), 7, &mut img);
    let (t, generation) = lg_columns::image::load(&img).unwrap();
    assert_eq!(generation, 7);
    let mut e2 = Engine::new();
    e2.set_type(0, vec![]);
    e2.types[0] = Some(t);
    let mut q2 = Q { e: e2, data: vec![] };
    let b = q2.q(vec![("t", vec![(OP_EQ, vec![S("y")])])], vec![("d", false)]).unwrap();
    assert_eq!(a, b);
    // corrupt images are refused
    let mut bad = img.clone();
    let last = bad.len() - 1;
    bad[last] ^= 1;
    assert!(lg_columns::image::load(&bad).is_none());
}

#[test]
fn rows_split_across_windows_and_later_rows_win() {
    use J::*;
    let mut rows = rows_of(vec![Some(S("old")), Some(S("b"))]);
    rows.push(vec![("id", N(0.0)), ("f", S("new"))]);
    let mut e = Engine::new();
    e.set_type(0, vec![0, 1]);
    // (the third record is ordinal 2 in `records`: rewrite it as ordinal 0)
    let mut data = records(&rows);
    let first = 8 + u32::from_le_bytes(data[4..8].try_into().unwrap()) as usize;
    let second = first + 8 + u32::from_le_bytes(data[first + 4..first + 8].try_into().unwrap()) as usize;
    data[second..second + 4].copy_from_slice(&0u32.to_le_bytes());
    let mut q = Q { e, data };
    assert_eq!(q.q(vec![("f", vec![(OP_EQ, vec![S("new")])])], vec![]).unwrap(), vec![0]);
}

#[test]
fn freed_plan_slots_are_reused() {
    let mut q = Q::new(rows_of(vec![Some(J::N(1.0)), Some(J::N(2.0))]));
    let spec = || PlanSpec { type_idx: 0, first_only: false, sorts: vec![], leaves: vec![] };
    let a = q.e.plan(spec());
    let b = q.e.plan(spec());
    assert_ne!(a, b);
    q.e.free_plan(a as usize);
    assert_eq!(q.e.plan(spec()), a);
    assert_eq!(q.e.plan(spec()), b + 1);
    assert_eq!(q.e.run(a as usize, 0, None).total, 2);
}
