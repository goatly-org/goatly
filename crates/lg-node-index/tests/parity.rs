//! Native parity tests: the index against a transcription of LogFileDataStore's Map-based index
//! semantics (datastore/logfile/index.ts: addresses/byType/parents/digests/owners, setNode,
//! deleteNode) and bootstrap.ts deleteStaleNodes, on random operation streams; image round-trips
//! and torn log replay.
use lg_node_index::*;
use std::collections::{HashMap, HashSet};

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
}

fn uuid(r: &mut Rng) -> String {
    let mut b = [0u8; 16];
    b[..8].copy_from_slice(&r.next().to_le_bytes());
    b[8..].copy_from_slice(&r.next().to_le_bytes());
    let mut v = Vec::new();
    format_uuid(&b, &mut v);
    String::from_utf8(v).unwrap()
}
fn hex32(r: &mut Rng) -> String {
    format!("{:016x}{:016x}", r.next(), r.next())
}

/// insertion-ordered map with JS Map semantics (an existing key keeps its position)
#[derive(Default, Clone)]
struct OMap {
    keys: Vec<Option<String>>,
    pos: HashMap<String, usize>,
}
impl OMap {
    fn insert(&mut self, k: &str) {
        if !self.pos.contains_key(k) {
            self.pos.insert(k.to_owned(), self.keys.len());
            self.keys.push(Some(k.to_owned()));
        }
    }
    fn remove(&mut self, k: &str) {
        if let Some(i) = self.pos.remove(k) {
            self.keys[i] = None;
        }
    }
    fn iter(&self) -> impl Iterator<Item = &String> {
        self.keys.iter().flatten()
    }
}

/// the TS index: addresses (order), byType, types, parents, digests, owners
#[derive(Default, Clone)]
struct Model {
    order: OMap,
    by_type: Vec<OMap>,
    /// byType's key order: a type joins at its first node (and stays when emptied)
    view: Vec<u16>,
    ty: HashMap<String, u16>,
    parent: HashMap<String, String>,
    digest: HashMap<String, String>,
    owner: HashMap<String, u16>,
    loc: HashMap<String, (u64, u32)>,
    touched: HashSet<String>,
}
impl Model {
    fn set_node(&mut self, id: &str, ty: u16, parent: Option<&str>, digest: Option<&str>, owner: u16) {
        if let Some(&prev) = self.ty.get(id) {
            if prev != ty {
                self.delete_node(id);
            }
        }
        while self.by_type.len() <= ty as usize {
            self.by_type.push(OMap::default());
        }
        self.order.insert(id);
        if !self.view.contains(&ty) {
            self.view.push(ty);
        }
        self.by_type[ty as usize].insert(id);
        self.ty.insert(id.to_owned(), ty);
        match parent.filter(|p| !p.is_empty()) {
            Some(p) => self.parent.insert(id.to_owned(), p.to_owned()),
            None => self.parent.remove(id),
        };
        match digest.filter(|d| !d.is_empty()) {
            Some(d) => self.digest.insert(id.to_owned(), d.to_owned()),
            None => self.digest.remove(id),
        };
        self.owner.insert(id.to_owned(), owner);
        self.loc.remove(id);
        self.touched.insert(id.to_owned());
    }
    fn delete_node(&mut self, id: &str) {
        let Some(ty) = self.ty.remove(id) else { return };
        self.by_type[ty as usize].remove(id);
        self.order.remove(id);
        self.parent.remove(id);
        self.digest.remove(id);
        self.owner.remove(id);
        self.loc.remove(id);
        self.touched.remove(id);
    }
    /// bootstrap.ts deleteStaleNodes (typed path), transcribed
    fn stale(&self, stateful: &HashSet<u16>) -> Vec<String> {
        let root_of = |id: &str| {
            let mut seen = HashSet::new();
            let mut cur = id.to_owned();
            loop {
                seen.insert(cur.clone());
                match self.parent.get(&cur) {
                    Some(p) if !seen.contains(p) && self.ty.contains_key(p) => cur = p.clone(),
                    _ => return cur,
                }
            }
        };
        let st = |id: &str| self.owner.get(id).is_some_and(|o| stateful.contains(o));
        let mut out = Vec::new();
        for &ty in &self.view {
            for id in self.by_type[ty as usize].iter() {
                let root = root_of(id);
                if self.touched.contains(&root) {
                    continue;
                }
                if st(id) || (root != *id && st(&root)) {
                    continue;
                }
                out.push(id.clone());
            }
        }
        out
    }
}

/// compares lists, reporting the first difference (not the whole lists)
#[track_caller]
fn same<T: PartialEq + std::fmt::Debug>(a: &[T], b: &[T], what: &str) {
    if a == b {
        return;
    }
    let i = a.iter().zip(b).position(|(x, y)| x != y).unwrap_or(a.len().min(b.len()));
    panic!("{what}: lengths {} vs {}, first difference at {i}: {:?} vs {:?}", a.len(), b.len(), a.get(i), b.get(i));
}

fn ids_of_type(ix: &NodeIndex, ty: u16) -> Vec<String> {
    ix.type_ordinals(ty).map(|o| ix.id_string(o)).collect()
}

fn check(ix: &NodeIndex, m: &Model, ntypes: u16) {
    assert_eq!(ix.live as usize, m.ty.len(), "live count");
    let order: Vec<String> = ix.ordinals().map(|o| ix.id_string(o)).collect();
    let morder: Vec<String> = m.order.iter().cloned().collect();
    same(&order, &morder, "insertion order");
    for t in 0..ntypes {
        let mt: Vec<String> = m.by_type.get(t as usize).map(|l| l.iter().cloned().collect()).unwrap_or_default();
        same(&ids_of_type(ix, t), &mt, &format!("getNodeIdsByType order of type {t}"));
    }
    for (id, &ty) in &m.ty {
        let o = ix.lookup(id.as_bytes()).expect("node known");
        assert_eq!(ix.type_of(o), Some(ty), "type of {id}");
        let p = ix.parent_of(o).unwrap();
        let mp = m.parent.get(id);
        assert_eq!(if p == NONE { None } else { Some(ix.id_string(p)) }.as_ref(), mp, "parent of {id}");
        let mut d = Vec::new();
        let has = ix.digest_text(o, &mut d);
        assert_eq!(has.then(|| String::from_utf8(d).unwrap()).as_ref(), m.digest.get(id), "digest of {id}");
        assert!(ix.digest_eq(o, m.digest.get(id).map(|s| s.as_bytes())));
        assert_eq!(ix.row(o).owner, m.owner[id]);
        let r = ix.row(o);
        match m.loc.get(id) {
            Some(&(off, len)) => {
                assert!(r.flags & flag::HAS_LOC != 0);
                assert_eq!((r.off, r.len), (off, len), "location of {id}");
            }
            None => assert!(r.flags & flag::HAS_LOC == 0, "pending {id}"),
        }
    }
}

struct Gen {
    r: Rng,
    ids: Vec<String>,
}

/// a random stream of setNode/deleteNode/location ops applied to both
fn random_ops(g: &mut Gen, ix: &mut NodeIndex, m: &mut Model, n: usize, ntypes: u16) {
    for _ in 0..n {
        let op = g.r.below(100);
        if op < 70 || g.ids.is_empty() {
            // new node (10% non-UUID ids) or update of an existing one
            let id = if g.ids.is_empty() || g.r.below(3) > 0 {
                let id = if g.r.below(10) == 0 { format!("custom-{}", g.r.next() % 100000) } else { uuid(&mut g.r) };
                g.ids.push(id.clone());
                id
            } else {
                g.ids[g.r.below(g.ids.len() as u64) as usize].clone()
            };
            let ty = g.r.below(ntypes as u64) as u16;
            let parent = match g.r.below(20) {
                0 => Some(g.ids[g.r.below(g.ids.len() as u64) as usize].clone()),
                1 => Some(uuid(&mut g.r)), // unknown parent: a placeholder
                _ => None,
            };
            let digest = match g.r.below(10) {
                0 => None,
                1 => Some(format!("d{}", g.r.below(1000))),
                _ => Some(hex32(&mut g.r)),
            };
            let owner = g.r.below(3) as u16;
            let p = Put {
                id: id.as_bytes(),
                ty,
                owner,
                counter: 0,
                loc: None,
                parent: parent.as_deref().map(str::as_bytes),
                digest: digest.as_deref().map(str::as_bytes),
                node_digest: 0,
            };
            ix.put(&p);
            m.set_node(&id, ty, parent.as_deref(), digest.as_deref(), owner);
        } else if op < 80 {
            let id = g.ids[g.r.below(g.ids.len() as u64) as usize].clone();
            assert_eq!(ix.delete(id.as_bytes()), m.ty.contains_key(&id));
            m.delete_node(&id);
        } else {
            // flush: locations of pending nodes
            let pending: Vec<String> = m.ty.keys().filter(|id| !m.loc.contains_key(*id)).cloned().collect();
            for id in pending {
                let off = g.r.below(1 << 40);
                let len = g.r.below(10000) as u32 + 20;
                ix.set_location(ix.lookup(id.as_bytes()).unwrap(), 0, off, len);
                m.loc.insert(id, (off, len));
            }
        }
    }
}

fn new_pair(ntypes: u16) -> (NodeIndex, Model) {
    let mut ix = NodeIndex::new();
    for t in 0..ntypes {
        ix.intern_type(&format!("T{t}"));
    }
    for o in 0..3 {
        ix.intern_owner(&format!("plugin-{o}"));
    }
    (ix, Model::default())
}

#[test]
fn uuid_round_trip() {
    let s = "0f8fad5b-d9cb-469f-a165-70867728950e";
    let u = parse_uuid(s.as_bytes()).unwrap();
    let mut v = Vec::new();
    format_uuid(&u, &mut v);
    assert_eq!(v, s.as_bytes());
    assert!(parse_uuid(b"0F8FAD5B-D9CB-469F-A165-70867728950E").is_none());
    assert!(parse_uuid(b"0f8fad5b-d9cb-469f-a165-70867728950").is_none());
}

#[test]
fn index_matches_ts_maps() {
    for seed in 1..6 {
        let (mut ix, mut m) = new_pair(4);
        let mut g = Gen { r: Rng(seed * 7919), ids: Vec::new() };
        random_ops(&mut g, &mut ix, &mut m, 20_000, 4);
        check(&ix, &m, 4);
        ix.seal();
        check(&ix, &m, 4);
    }
}

#[test]
fn stale_matches_delete_stale_nodes() {
    let (mut ix, mut m) = new_pair(3);
    let mut g = Gen { r: Rng(42), ids: Vec::new() };
    random_ops(&mut g, &mut ix, &mut m, 30_000, 3);
    // a parent cycle (a <-> b)
    let (a, b) = (uuid(&mut g.r), uuid(&mut g.r));
    for (id, p) in [(&a, &b), (&b, &a)] {
        ix.put(&Put { id: id.as_bytes(), ty: 0, owner: 1, parent: Some(p.as_bytes()), ..Default::default() });
        m.set_node(id, 0, Some(p), None, 1);
    }
    // a new run: every node untouched, then 99% touched again (roots and children alike)
    ix.clear_touched();
    m.touched.clear();
    let ids: Vec<String> = m.order.iter().cloned().collect();
    for id in &ids {
        if g.r.below(100) != 0 && id != &a && id != &b {
            assert!(ix.touch(id.as_bytes(), None, true, true));
            m.touched.insert(id.clone());
        }
    }
    for stateful in [HashSet::new(), HashSet::from([1u16])] {
        let mask: Vec<bool> = (0..3).map(|o| stateful.contains(&o)).collect();
        let got: Vec<String> = ix.stale(&mask, NO_TYPE).into_iter().map(|o| ix.id_string(o)).collect();
        let want = m.stale(&stateful);
        assert!(!want.is_empty());
        assert_eq!(ix.view, m.view, "getTypes order");
        same(&got, &want, "stale nodes");
    }
}

#[test]
fn digest_compare_and_touch() {
    let (mut ix, _) = new_pair(1);
    let d = "0123456789abcdef0123456789abcdef";
    ix.put(&Put { id: b"x", digest: Some(d.as_bytes()), ..Default::default() });
    ix.clear_touched();
    assert!(!ix.touch(b"x", Some(b"0123456789abcdef0123456789abcdee"), false, true));
    assert!(ix.row(0).flags & flag::TOUCHED == 0);
    assert!(ix.touch(b"x", Some(d.as_bytes()), false, true));
    assert!(ix.row(0).flags & flag::TOUCHED != 0);
    assert!(!ix.touch(b"missing", None, true, true));
    // uppercase hex is a different string: stored as a string, compared exactly
    ix.put(&Put { id: b"y", digest: Some(b"0123456789ABCDEF0123456789ABCDEF"), ..Default::default() });
    let y = ix.lookup(b"y").unwrap();
    assert!(!ix.digest_eq(y, Some(d.as_bytes())));
    assert!(ix.digest_eq(y, Some(b"0123456789ABCDEF0123456789ABCDEF")));
}

#[test]
fn changed_since_and_ticks() {
    let (mut ix, _) = new_pair(2);
    ix.put(&Put { id: b"a", ty: 0, ..Default::default() });
    let t = ix.mark();
    let tick0 = ix.types[0].tick;
    ix.put(&Put { id: b"b", ty: 1, ..Default::default() });
    assert_eq!(ix.types[0].tick, tick0);
    ix.put(&Put { id: b"a", ty: 1, ..Default::default() }); // retyped: both types tick
    assert!(ix.types[0].tick > tick0);
    ix.delete(b"b");
    let ch: Vec<(String, bool)> = ix.changed_since(t).map(|(o, r)| (ix.id_string(o), r.flags & flag::LIVE != 0)).collect();
    assert_eq!(ch, vec![("a".into(), true), ("b".into(), false)]);
}

#[test]
fn node_digest_text() {
    let mut t = Vec::new();
    let a = node_digest(&mut t, Some(b"d"), None, &[b"c1", b"c2"], Some(b"{\"x\":1}"));
    assert_eq!(t, b"d||c1,c2|{\"x\":1}");
    let b = node_digest(&mut t, Some(b"d"), None, &[b"c1"], Some(b"{\"x\":1}"));
    let c = node_digest(&mut t, None, Some(b"p"), &[], None);
    assert_eq!(t, b"undefined|p||");
    assert!(a != b && b != c);
}

fn snapshot(ix: &NodeIndex) -> (Vec<String>, Vec<Vec<String>>, Vec<Row>) {
    let order = ix.ordinals().map(|o| ix.id_string(o)).collect();
    let types = (0..ix.types.len() as u16).map(|t| ids_of_type(ix, t)).collect();
    let mut rows: Vec<Row> = ix.ordinals().map(|o| *ix.row(o)).collect();
    for r in &mut rows {
        // (bookkeeping that differs by construction, not state)
        r.flags &= !(flag::DIRTY | flag::APPENDED | flag::TOUCHED);
        r.changed_gen = 0;
        r.order_pos = 0;
        r.type_pos = 0;
        // (index into the uuid/string tables: the order strings were added in may differ)
        r.id = 0;
        if r.flags & flag::DIGEST_STR != 0 {
            r.digest = [0; 16];
        }
    }
    (order, types, rows)
}

type Snap = (Vec<String>, Vec<Vec<String>>, Vec<Row>);
#[track_caller]
fn same_snap(a: &Snap, b: &Snap, what: &str) {
    same(&a.0, &b.0, &format!("{what}: order"));
    assert_eq!(a.1.len(), b.1.len());
    for (t, (x, y)) in a.1.iter().zip(&b.1).enumerate() {
        same(x, y, &format!("{what}: type {t}"));
    }
    same(&a.2, &b.2, &format!("{what}: rows"));
}

#[test]
fn image_round_trip() {
    let (mut ix, mut m) = new_pair(4);
    let mut g = Gen { r: Rng(99), ids: Vec::new() };
    random_ops(&mut g, &mut ix, &mut m, 20_000, 4);
    let img = ix.serialize_image(0xabcdef);
    assert_eq!(NodeIndex::image_schema_hash(&img), Some(0xabcdef));
    let mut ld = NodeIndex::new();
    ld.load_image(ImageBuf::copy_from(&img), true).unwrap();
    assert!(ld.rows.is_image() && ld.slots.is_image());
    check(&ld, &m, 4);
    assert_eq!(ld.generation, ix.generation);
    // the loaded image keeps working after changes (copy-on-write), like the original
    let mut g2 = Gen { r: Rng(5), ids: g.ids.clone() };
    let mut m2 = m.clone();
    random_ops(&mut g2, &mut ld, &mut m2, 5_000, 4);
    check(&ld, &m2, 4);
    // a corrupt image is rejected and leaves an empty index
    let mut bad = img.clone();
    let k = bad.len() / 2;
    bad[k] ^= 1;
    let mut ld2 = NodeIndex::new();
    assert_eq!(ld2.load_image(ImageBuf::copy_from(&bad), true), Err(image::ImageError::Checksum));
    assert_eq!(ld2.live, 0);
    assert!(ld2.load_image(ImageBuf::copy_from(&img[..100]), true).is_err());
}

#[test]
fn log_frames_replay_and_torn_tail() {
    let (mut ix, mut m) = new_pair(3);
    let mut g = Gen { r: Rng(1234), ids: Vec::new() };
    random_ops(&mut g, &mut ix, &mut m, 5_000, 3);
    let img = ix.serialize_image(0);
    let mut log = Vec::new();
    let mut states = vec![snapshot(&ix)];
    let mut ends = vec![0usize];
    for f in 0..5 {
        random_ops(&mut g, &mut ix, &mut m, 1_500, 3);
        if f == 2 {
            ix.intern_type("Late");
            ix.intern_owner("late-owner");
            ix.put(&Put { id: b"late-node", ty: 3, owner: 3, digest: Some(b"x"), ..Default::default() });
            m.set_node("late-node", 3, None, Some("x"), 3);
        }
        let frame = ix.append_log_frame();
        assert!(!frame.is_empty());
        log.extend_from_slice(&frame);
        ends.push(log.len());
        states.push(snapshot(&ix));
    }
    assert!(ix.append_log_frame().is_empty(), "nothing changed since the last frame");
    // full replay
    let mut ld = NodeIndex::new();
    ld.load_image(ImageBuf::copy_from(&img), true).unwrap();
    assert_eq!(ld.replay_frames(&log), (log.len(), 5));
    check(&ld, &m, 4);
    same_snap(&snapshot(&ld), states.last().unwrap(), "full replay");
    // torn tails: the state of the complete frames before the cut
    let mut r = Rng(77);
    for _ in 0..60 {
        let cut = r.below(log.len() as u64) as usize;
        let mut ld = NodeIndex::new();
        ld.load_image(ImageBuf::copy_from(&img), false).unwrap();
        let (n, frames) = ld.replay_frames(&log[..cut]);
        let k = ends.iter().rposition(|&e| e <= cut).unwrap();
        assert_eq!((n, frames as usize), (ends[k], k), "cut at {cut}");
        same_snap(&snapshot(&ld), &states[k], &format!("state after a cut at {cut}"));
    }
    // a flipped byte inside a frame stops the replay before that frame
    let mut bad = log.clone();
    let at = ends[3] + 40;
    bad[at] ^= 0x10;
    let mut ld = NodeIndex::new();
    ld.load_image(ImageBuf::copy_from(&img), false).unwrap();
    assert_eq!(ld.replay_frames(&bad).0, ends[3]);
    // frames of another generation are not replayed
    let mut other = NodeIndex::new();
    other.generation = 7;
    assert_eq!(other.replay_frames(&log), (0, 0));
    // frames continue after a replay: a new frame on the replayed index replays too
    let mut ld = NodeIndex::new();
    ld.load_image(ImageBuf::copy_from(&img), false).unwrap();
    ld.replay_frames(&log);
    let mut m2 = m.clone();
    random_ops(&mut g, &mut ld, &mut m2, 1_000, 3);
    let f6 = ld.append_log_frame();
    let mut ld2 = NodeIndex::new();
    ld2.load_image(ImageBuf::copy_from(&img), false).unwrap();
    let mut all = log.clone();
    all.extend_from_slice(&f6);
    assert_eq!(ld2.replay_frames(&all).1, 6);
    check(&ld2, &m2, 4);
}

#[test]
fn deleted_node_created_again_keeps_ordinal_and_moves_to_end() {
    let (mut ix, _) = new_pair(1);
    for id in ["a", "b", "c"] {
        ix.put(&Put { id: id.as_bytes(), ..Default::default() });
    }
    let a = ix.lookup(b"a").unwrap();
    ix.delete(b"a");
    ix.put(&Put { id: b"a", ..Default::default() });
    assert_eq!(ix.lookup(b"a"), Some(a));
    assert_eq!(ids_of_type(&ix, 0), ["b", "c", "a"]);
    ix.put(&Put { id: b"b", digest: Some(b"z"), ..Default::default() }); // update: keeps position
    assert_eq!(ids_of_type(&ix, 0), ["b", "c", "a"]);
}

/// getTypes() order (index.ts byType key order): within a run a type keeps its place when emptied;
/// after a load it is rebuilt from the first live node of each type (TS `restore`)
#[test]
fn type_view_order_like_by_type() {
    let mut ix = NodeIndex::new();
    let (a, b, c) = (ix.intern_type("A"), ix.intern_type("B"), ix.intern_type("C"));
    let put = |ix: &mut NodeIndex, id: &[u8], ty| {
        ix.put(&Put { id, ty, owner: NO_OWNER, ..Default::default() });
    };
    // (C interned before it gets a node: it joins the order at its first node)
    put(&mut ix, b"b1", b);
    put(&mut ix, b"solo", a);
    put(&mut ix, b"b2", b);
    ix.delete(b"solo");
    put(&mut ix, b"c1", c);
    put(&mut ix, b"solo", a);
    assert_eq!(ix.view, vec![b, a, c]);
    assert_eq!(ix.stale(&[], NO_TYPE).len(), 0);
    ix.clear_touched();
    let stale: Vec<String> = ix.stale(&[], NO_TYPE).into_iter().map(|o| ix.id_string(o)).collect();
    assert_eq!(stale, ["b1", "b2", "solo", "c1"]);
    // reloaded: A's first live node now comes after C's
    let img = ix.serialize_image(0);
    let mut ld = NodeIndex::new();
    ld.load_image(lg_node_index::col::ImageBuf::copy_from(&img), true).unwrap();
    assert_eq!(ld.view, vec![b, c, a]);
    let stale: Vec<String> = ld.stale(&[], NO_TYPE).into_iter().map(|o| ld.id_string(o)).collect();
    assert_eq!(stale, ["b1", "b2", "c1", "solo"]);
}
