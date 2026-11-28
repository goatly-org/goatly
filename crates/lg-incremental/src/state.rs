//! The incremental build state: node digests, the previous and current page tables, classify,
//! worker record merge, the unchanged-HTML decision and the deleted paths.
//!
//! Semantics follow packages/little-gatsby/src/node/build/incremental.ts (applyNodeChanges,
//! classifyPages, serializeDependencies, htmlDigest) and build/index.ts (unchanged-page loop,
//! deleted-page cleanup); see README.md for the differences (hash formats, conservative paths).

use crate::hash::{digest_u64, hash64, mix};
use crate::intern::Interner;

/// row flags
pub const F_RESULT: u16 = 1; // r/deps/mask are a valid query result
pub const F_OUT_HTML: u16 = 2; // the page's index.html exists (manifest)
pub const F_OUT_PD: u16 = 4; // the page's page-data.json exists (manifest)
pub const F_GONE: u16 = 8; // (pending image) not a page of that build, its output may exist
pub const F_HTML: u16 = 16; // `html` is the digest the output was rendered from
pub const F_WEIRD: u16 = 32; // output path needs Node's path normalization: never trusted

/// type mask bits: types 0..62 have their own bit, the rest share OTHER (conservative)
pub const ALL_BIT: u64 = 1 << 63;
pub const OTHER_BIT: u64 = 1 << 62;
/// build/incremental.ts MAX_NODE_DEPENDENCIES
pub const MAX_NODE_DEPENDENCIES: usize = 200;
pub const NONE: u32 = u32::MAX;

/// reasons (index into `reasons`)
pub const R_NEW: usize = 0;
pub const R_QUERY: usize = 1;
pub const R_NODE: usize = 2;
pub const R_TYPE: usize = 3;
pub const R_MISSING: usize = 4;
pub const R_WEIRD: usize = 5;
/// whole-build reasons (classify return header)
pub const ALL_NO_PREVIOUS: u32 = 1;
pub const ALL_SCHEMA: u32 = 2;

#[inline]
pub fn type_bit(t: u16) -> u64 {
    if t < 62 {
        1u64 << t
    } else {
        OTHER_BIT
    }
}

/// One page (56 bytes, no implicit padding: copied to and from images as raw bytes).
#[repr(C)]
#[derive(Clone, Copy, Default, PartialEq, Eq, Debug)]
pub struct Row {
    /// query hash: hash(componentQueryHash, path, matchPath, componentPath, context JSON)
    pub q: u64,
    /// result hash (the first 8 bytes of today's sha1 hex)
    pub r: u64,
    /// html digest: mix(hm, r)
    pub html: u64,
    /// hash(componentChunkName, matchPath)
    pub hm: u64,
    /// connection types (type_bit) + ALL_BIT
    pub mask: u64,
    pub dep_off: u32,
    pub dep_len: u32,
    pub comp: u16,
    pub flags: u16,
    pub _pad: u32,
}

#[derive(Clone, Default)]
pub struct Table {
    pub paths: Interner,
    pub rows: Vec<Row>,
    /// node ordinals
    pub deps: Vec<u32>,
}

impl Table {
    #[inline]
    pub fn deps_of(&self, r: &Row) -> &[u32] {
        &self.deps[r.dep_off as usize..(r.dep_off + r.dep_len) as usize]
    }
    pub fn heap_bytes(&self) -> usize {
        self.paths.heap_bytes() + self.rows.capacity() * 56 + self.deps.capacity() * 4
    }
}

#[derive(Clone, Default, PartialEq, Debug)]
pub struct Meta {
    pub schema: Vec<u8>,
    pub ssr: Vec<u8>,
    pub generation: Vec<u8>,
    /// the token written to public/.lg-output-generation by the build that wrote the output
    pub output_gen: Vec<u8>,
}

pub struct Prev {
    pub t: Table,
    pub meta: Meta,
    /// partition file names of the loaded head (reused when the content is the same)
    pub chunk_names: Vec<[u8; 32]>,
}

#[derive(Clone, Default)]
pub struct Nodes {
    /// node keys (see `node_key`)
    pub ids: Interner,
    pub digest: Vec<u64>,
    /// type ordinal (u16::MAX: none)
    pub ty: Vec<u16>,
    /// 1: the node exists (else: only referenced as a dependency)
    pub live: Vec<u8>,
    pub live_count: u32,
}

impl Nodes {
    pub fn heap_bytes(&self) -> usize {
        self.ids.heap_bytes() + self.digest.capacity() * 8 + self.ty.capacity() * 2 + self.live.capacity()
    }
}

pub struct Comp {
    pub qhash: u64,
    pub path: Vec<u8>,
    pub chunk: Vec<u8>,
}

#[derive(Clone, Copy)]
pub struct Part {
    /// 1 nodes chunk, 2 pages chunk, 3 head, 4 single image
    pub kind: u32,
    pub off: u32,
    pub len: u32,
    pub reused: u32,
    pub name: [u8; 32],
}

#[derive(Default)]
pub struct State {
    pub types: Interner,
    pub nodes: Nodes,
    pub prev: Option<Prev>,
    pub cur: Table,
    pub schema: Vec<u8>,
    pub ssr: Vec<u8>,
    pub comps: Vec<Comp>,
    changed: Vec<u64>,
    pub changed_count: u32,
    pub changed_mask: u64,
    full: bool,
    seen: Vec<u64>,
    pub cur_prev: Vec<u32>,
    pub dirty: Vec<u32>,
    pub render: Vec<u32>,
    pub skipped: u32,
    pub reasons: [u32; 8],
    pub all_reason: u32,
    pub out: Vec<u8>,
    pub parts: Vec<Part>,
    pub(crate) buf: Vec<u8>,
    tmp: Vec<u32>,
    /// the output listing (hashes of paths relative to publicDir), see `manifest_add`
    pub manifest: HashSet64,
    pub(crate) loading: Option<crate::image::Loading>,
}

// ---- byte readers -----------------------------------------------------------------------------

/// A little-endian reader. Out-of-range reads return zeros / empty slices and set `bad` (images
/// are checked with it; batches from the shim are trusted).
pub struct Rd<'a> {
    pub b: &'a [u8],
    pub i: usize,
    pub bad: bool,
}

impl<'a> Rd<'a> {
    pub fn new(b: &'a [u8]) -> Self {
        Rd { b, i: 0, bad: false }
    }
    #[inline]
    pub fn bytes(&mut self, n: usize) -> &'a [u8] {
        match self.i.checked_add(n) {
            Some(e) if e <= self.b.len() => {
                let v = &self.b[self.i..e];
                self.i = e;
                v
            }
            _ => {
                self.bad = true;
                self.i = self.b.len();
                &[]
            }
        }
    }
    #[inline]
    fn arr<const N: usize>(&mut self) -> [u8; N] {
        let s = self.bytes(N);
        if s.len() == N {
            s.try_into().unwrap()
        } else {
            [0; N]
        }
    }
    #[inline]
    pub fn u8(&mut self) -> u8 {
        self.arr::<1>()[0]
    }
    #[inline]
    pub fn u16(&mut self) -> u16 {
        u16::from_le_bytes(self.arr())
    }
    #[inline]
    pub fn u32(&mut self) -> u32 {
        u32::from_le_bytes(self.arr())
    }
    #[inline]
    pub fn u64(&mut self) -> u64 {
        u64::from_le_bytes(self.arr())
    }
    /// [u32 len][bytes]
    #[inline]
    pub fn str32(&mut self) -> &'a [u8] {
        let n = self.u32() as usize;
        self.bytes(n)
    }
}

/// [u32 count]([u32 len][bytes])* (Core.encodeStrings)
pub fn packed_strings(b: &[u8]) -> Option<Vec<&[u8]>> {
    let mut r = Rd::new(b);
    let n = r.u32() as usize;
    let mut v = Vec::with_capacity(n.min(b.len() / 4));
    for _ in 0..n {
        v.push(r.str32());
        if r.bad {
            return None;
        }
    }
    Some(v)
}

pub fn write_packed(out: &mut Vec<u8>, strs: &[&[u8]]) {
    out.extend_from_slice(&(strs.len() as u32).to_le_bytes());
    for s in strs {
        out.extend_from_slice(&(s.len() as u32).to_le_bytes());
        out.extend_from_slice(s);
    }
}

// ---- node keys and output paths -----------------------------------------------------------------

#[inline]
fn hexval(c: u8) -> Option<u8> {
    match c {
        b'0'..=b'9' => Some(c - b'0'),
        b'a'..=b'f' => Some(c - b'a' + 10),
        _ => None,
    }
}

/// A node id as a compact key: lowercase canonical UUIDs as 0x00 + 16 bytes, anything else as
/// 0x01 + utf8 (exact string equality is kept: an uppercase UUID is a different id).
pub fn node_key(id: &[u8], out: &mut Vec<u8>) {
    out.clear();
    if id.len() == 36 && id[8] == b'-' && id[13] == b'-' && id[18] == b'-' && id[23] == b'-' {
        out.push(0);
        let mut hi: Option<u8> = None;
        let mut ok = true;
        for (i, &c) in id.iter().enumerate() {
            if i == 8 || i == 13 || i == 18 || i == 23 {
                continue;
            }
            match hexval(c) {
                Some(v) => match hi.take() {
                    None => hi = Some(v),
                    Some(h) => out.push((h << 4) | v),
                },
                None => {
                    ok = false;
                    break;
                }
            }
        }
        if ok {
            return;
        }
        out.clear();
    }
    out.push(1);
    out.extend_from_slice(id);
}

/// Inverse of `node_key`.
pub fn node_id(key: &[u8]) -> Vec<u8> {
    if key.first() == Some(&0) && key.len() == 17 {
        const HEX: &[u8; 16] = b"0123456789abcdef";
        let mut s = Vec::with_capacity(36);
        for (i, &b) in key[1..].iter().enumerate() {
            if i == 4 || i == 6 || i == 8 || i == 10 {
                s.push(b'-');
            }
            s.push(HEX[(b >> 4) as usize]);
            s.push(HEX[(b & 15) as usize]);
        }
        s
    } else {
        key[1..].to_vec()
    }
}

/// Paths whose output file name needs Node's path.join normalization (or an extname corner case).
fn weird_path(p: &[u8]) -> bool {
    if p.first() != Some(&b'/') {
        return true;
    }
    if p.contains(&b'\\') || p.contains(&0) {
        return true;
    }
    // empty, "." and ".." segments
    let inner = &p[1..];
    let inner = inner.strip_suffix(b"/").unwrap_or(inner);
    if inner.is_empty() {
        return false; // "/"
    }
    for seg in inner.split(|&c| c == b'/') {
        if seg.is_empty() || seg == b"." || seg == b".." {
            return true;
        }
    }
    // "/a.html/" (extname ignores the trailing slash) and dot-files like "/.html"
    let last = inner.rsplit(|&c| c == b'/').next().unwrap();
    if last.ends_with(b".html") && (p.ends_with(b"/") || last == b".html") {
        return true;
    }
    false
}

/// utils/paths.ts generateHtmlPath, relative to publicDir (false: weird)
pub fn html_key(p: &[u8], out: &mut Vec<u8>) -> bool {
    out.clear();
    if weird_path(p) {
        return false;
    }
    let s = &p[1..];
    let last = s.rsplit(|&c| c == b'/').next().unwrap_or(b"");
    if last.ends_with(b".html") && last != b".html" {
        out.extend_from_slice(s);
    } else {
        out.extend_from_slice(s);
        if !s.is_empty() && !s.ends_with(b"/") {
            out.push(b'/');
        }
        out.extend_from_slice(b"index.html");
    }
    true
}

/// utils/paths.ts generatePageDataPath, relative to publicDir (false: weird)
pub fn pd_key(p: &[u8], out: &mut Vec<u8>) -> bool {
    out.clear();
    if weird_path(p) {
        return false;
    }
    out.extend_from_slice(b"page-data/");
    if p == b"/" {
        out.extend_from_slice(b"index");
    } else {
        let s = &p[1..];
        out.extend_from_slice(s.strip_suffix(b"/").unwrap_or(s));
    }
    out.extend_from_slice(b"/page-data.json");
    true
}

/// classify modes
pub const M_TRUST: u8 = 0;
pub const M_FILES: u8 = 1;
pub const M_DIRS: u8 = 2;

/// What M_DIRS checks of an output file: its page directory ("posts/a/index.html" -> "posts/a"),
/// or the file itself when it is not in a page directory of its own ("404.html", "index.html").
pub fn check_key(k: &[u8]) -> &[u8] {
    for suffix in [&b"/index.html"[..], &b"/page-data.json"[..]] {
        if let Some(d) = k.strip_suffix(suffix) {
            return d;
        }
    }
    k
}

/// A set of u64 hashes (open addressing; 0 is stored as 1).
pub struct HashSet64 {
    slots: Vec<u64>,
    len: usize,
}

impl Default for HashSet64 {
    fn default() -> Self {
        Self::with_capacity(8)
    }
}

impl HashSet64 {
    pub fn len(&self) -> usize {
        self.len
    }
    pub fn is_empty(&self) -> bool {
        self.len == 0
    }
    pub fn heap_bytes(&self) -> usize {
        self.slots.capacity() * 8
    }
    pub fn with_capacity(n: usize) -> Self {
        HashSet64 { slots: vec![0; (n.max(8) * 2).next_power_of_two()], len: 0 }
    }
    #[inline]
    pub fn insert(&mut self, h: u64) {
        let h = h.max(1);
        if (self.len + 1) * 2 > self.slots.len() {
            let grown = vec![0; self.slots.len() * 2];
            let old = std::mem::replace(&mut self.slots, grown);
            self.len = 0;
            for v in old {
                if v != 0 {
                    self.insert(v);
                }
            }
        }
        let mask = self.slots.len() - 1;
        let mut i = (h as usize) & mask;
        loop {
            let s = self.slots[i];
            if s == 0 {
                self.slots[i] = h;
                self.len += 1;
                return;
            }
            if s == h {
                return;
            }
            i = (i + 1) & mask;
        }
    }
    #[inline]
    pub fn contains(&self, h: u64) -> bool {
        let h = h.max(1);
        let mask = self.slots.len() - 1;
        let mut i = (h as usize) & mask;
        loop {
            let s = self.slots[i];
            if s == 0 {
                return false;
            }
            if s == h {
                return true;
            }
            i = (i + 1) & mask;
        }
    }
}

#[inline]
fn bit_get(b: &[u64], i: u32) -> bool {
    let w = (i >> 6) as usize;
    w < b.len() && b[w] & (1 << (i & 63)) != 0
}
#[inline]
fn bit_set(b: &mut Vec<u64>, i: u32) {
    let w = (i >> 6) as usize;
    if w >= b.len() {
        b.resize(w + 1 + b.len() / 2, 0);
    }
    b[w] |= 1 << (i & 63);
}

// ---- the state ---------------------------------------------------------------------------------

impl State {
    pub fn new() -> Self {
        Self::default()
    }

    /// Interns type names, returns their ordinals ("*" is ALL_TYPES and never a type).
    pub fn intern_type(&mut self, name: &[u8]) -> u16 {
        self.types.intern(name).0 as u16
    }

    /// Registers the components (componentPath, componentChunkName, query text); returns the count.
    pub fn set_components(&mut self, strs: &[&[u8]]) -> u32 {
        self.comps.clear();
        for c in strs.chunks(3) {
            self.comps.push(Comp { qhash: hash64(c[2]), path: c[0].to_vec(), chunk: c[1].to_vec() });
        }
        self.comps.len() as u32
    }

    /// Starts a build: the schema hash, an empty current page table.
    pub fn begin(&mut self, schema: &[u8]) {
        self.schema = schema.to_vec();
        self.cur = Table::default();
        self.cur_prev.clear();
        self.dirty.clear();
        self.render.clear();
        self.reasons = [0; 8];
        self.all_reason = 0;
        self.skipped = 0;
        self.ssr.clear();
        // (the node changes of this build: several nodes_begin..nodes_end passes accumulate, like
        // currentNodeStates' fallback that diffs all nodes after the changes were applied)
        self.changed.clear();
        self.changed_count = 0;
        self.changed_mask = 0;
    }

    // ---- nodes ---------------------------------------------------------------------------------

    /// Starts a pass of node changes. The changed set is kept from earlier passes of this build
    /// (cleared by `begin`): a full listing after the incremental changes (currentNodeStates'
    /// count-mismatch fallback) must not lose the nodes the first pass changed.
    pub fn nodes_begin(&mut self, full: bool) {
        self.full = full;
        self.seen.clear();
        if full {
            self.seen.resize(self.nodes.ids.len() / 64 + 1, 0);
        }
    }

    #[inline]
    fn node_ord_key(&mut self, key_h: u64) -> (u32, bool) {
        let key = std::mem::take(&mut self.buf);
        let (o, new) = self.nodes.ids.intern_h(&key, key_h);
        self.buf = key;
        if new {
            self.nodes.digest.push(0);
            self.nodes.ty.push(u16::MAX);
            self.nodes.live.push(0);
        }
        (o, new)
    }

    /// the ordinal of a node id (interned: also ids of nodes that do not exist)
    pub fn node_ord(&mut self, id: &[u8]) -> u32 {
        let mut key = std::mem::take(&mut self.buf);
        node_key(id, &mut key);
        let h = hash64(&key);
        self.buf = key;
        self.node_ord_key(h).0
    }

    pub fn find_node(&mut self, id: &[u8]) -> Option<u32> {
        let mut key = std::mem::take(&mut self.buf);
        node_key(id, &mut key);
        let r = self.nodes.ids.find(&key);
        self.buf = key;
        r
    }

    #[inline]
    fn mark_changed(&mut self, o: u32, ty: u16) {
        if !bit_get(&self.changed, o) {
            bit_set(&mut self.changed, o);
            self.changed_count += 1;
        }
        if ty != u16::MAX {
            self.changed_mask |= type_bit(ty);
        }
    }

    /// applyNodeChanges for one node: Some((digest, type)) = created/updated, None = deleted
    pub fn node_change(&mut self, id: &[u8], state: Option<(u64, u16)>) {
        let o = self.node_ord(id);
        let i = o as usize;
        if self.full {
            bit_set(&mut self.seen, o);
        }
        let live = self.nodes.live[i] == 1;
        match state {
            Some((d, t)) => {
                if live {
                    if self.nodes.digest[i] == d && self.nodes.ty[i] == t {
                        return;
                    }
                    let before = self.nodes.ty[i];
                    self.mark_changed(o, before);
                } else {
                    self.nodes.live_count += 1;
                }
                self.mark_changed(o, t);
                self.nodes.digest[i] = d;
                self.nodes.ty[i] = t;
                self.nodes.live[i] = 1;
            }
            None => {
                if live {
                    self.nodes.live_count -= 1;
                    let before = self.nodes.ty[i];
                    self.mark_changed(o, before);
                    self.nodes.live[i] = 0;
                    self.nodes.digest[i] = 0;
                }
            }
        }
    }

    /// NodeChangeBatch: [u32 count]([u8 op][u32 idLen][id] (op 1: [u16 type][u8 dLen][digest]))*
    pub fn add_node_changes(&mut self, b: &[u8]) -> u32 {
        let mut r = Rd::new(b);
        let n = r.u32();
        for _ in 0..n {
            let op = r.u8();
            let id = r.str32();
            if op == 1 {
                let t = r.u16();
                let dl = r.u8() as usize;
                let d = digest_u64(r.bytes(dl));
                self.node_change(id, Some((d, t)));
            } else {
                self.node_change(id, None);
            }
        }
        n
    }

    /// Ends the node changes; with `full`, every live node not passed was deleted.
    pub fn nodes_end(&mut self) -> u32 {
        if self.full {
            for i in 0..self.nodes.ids.len() as u32 {
                if self.nodes.live[i as usize] == 1 && !bit_get(&self.seen, i) {
                    self.nodes.live_count -= 1;
                    let before = self.nodes.ty[i as usize];
                    self.mark_changed(i, before);
                    self.nodes.live[i as usize] = 0;
                    self.nodes.digest[i as usize] = 0;
                }
            }
            self.full = false;
            self.seen = Vec::new();
        }
        self.nodes.live_count
    }

    // ---- pages ---------------------------------------------------------------------------------

    /// Reserves the current table for `n` pages (with `path_bytes` of paths) before set_pages.
    pub fn reserve_pages(&mut self, n: usize, path_bytes: usize) {
        if self.cur.rows.is_empty() {
            self.cur.paths = Interner::with_capacity(n, path_bytes);
        }
        self.cur.rows.reserve_exact(n.saturating_sub(self.cur.rows.len()));
        let deps = self.prev.as_ref().map_or(n, |p| p.t.deps.len());
        self.cur.deps.reserve_exact(deps.saturating_sub(self.cur.deps.len()));
        self.cur_prev.reserve_exact(n);
        self.dirty.reserve_exact(n / 8);
    }

    /// PageBatch: [u32 count]([u16 comp][u32 len][path][u32 len][matchPath][u32 len][context JSON])*
    pub fn set_pages(&mut self, b: &[u8]) -> u32 {
        let mut r = Rd::new(b);
        let n = r.u32();
        self.cur.rows.reserve(n as usize);
        let mut buf = std::mem::take(&mut self.buf);
        for _ in 0..n {
            let comp = r.u16();
            let path = r.str32();
            let mpath = r.str32();
            let ctx = r.str32();
            let c = &self.comps[comp as usize];
            // query hash: (query, path, matchPath, componentPath, context) like pageQueryHash
            buf.clear();
            buf.extend_from_slice(&c.qhash.to_le_bytes());
            for part in [path, mpath, &c.path[..], ctx] {
                buf.push(0);
                buf.extend_from_slice(part);
            }
            let q = hash64(&buf);
            buf.clear();
            buf.extend_from_slice(&c.chunk);
            buf.push(b'|');
            buf.extend_from_slice(mpath);
            let hm = hash64(&buf);
            let h = hash64(path);
            let (o, new) = self.cur.paths.intern_h(path, h);
            let mut row = Row { q, hm, comp, ..Row::default() };
            if weird_path(path) {
                row.flags |= F_WEIRD;
            }
            if new {
                self.cur.rows.push(row);
            } else {
                // (the same path twice: the later page wins, like the pages Map)
                self.cur.rows[o as usize] = row;
            }
        }
        self.buf = buf;
        self.cur.rows.len() as u32
    }

    /// Adds packed output file paths (relative to publicDir) to the manifest; returns its size.
    pub fn manifest_add(&mut self, b: &[u8]) -> u32 {
        let mut r = Rd::new(b);
        let n = r.u32();
        for _ in 0..n {
            self.manifest.insert(hash64(r.str32()));
        }
        self.manifest.len() as u32
    }

    pub fn manifest_clear(&mut self) {
        self.manifest = HashSet64::default();
    }

    /// `classify_with` with a listing: packed output file paths (tests, small sites).
    pub fn classify(&mut self, listing: Option<&[u8]>) -> u32 {
        match listing {
            Some(b) => {
                self.manifest_clear();
                self.manifest_add(b);
                let n = self.classify_with(M_FILES);
                self.manifest_clear();
                n
            }
            None => self.classify_with(M_TRUST),
        }
    }

    /// The directories whose listings verify the outputs in M_DIRS mode (packed into `out`,
    /// relative to publicDir, "" = publicDir itself). Returns their count.
    pub fn output_dirs(&mut self) -> u32 {
        let mut seen = HashSet64::with_capacity(64);
        let mut list: Vec<Vec<u8>> = Vec::new();
        let mut k = Vec::new();
        for i in 0..self.cur.rows.len() as u32 {
            let p = self.cur.paths.get(i);
            for html in [true, false] {
                let ok = if html { html_key(p, &mut k) } else { pd_key(p, &mut k) };
                if !ok {
                    continue;
                }
                let c = check_key(&k);
                let parent = match c.iter().rposition(|&b| b == b'/') {
                    Some(j) => &c[..j],
                    None => &b""[..],
                };
                let h = hash64(parent);
                if !seen.contains(h) {
                    seen.insert(h);
                    list.push(parent.to_vec());
                }
            }
        }
        self.out.clear();
        let refs: Vec<&[u8]> = list.iter().map(|v| &v[..]).collect();
        write_packed(&mut self.out, &refs);
        list.len() as u32
    }

    /// Decides which page queries run. `mode`: how the outputs are checked: M_TRUST: the previous
    /// build's output flags (the sentinel matched); M_FILES: the manifest lists the output files;
    /// M_DIRS: the manifest lists the entries of `output_dirs` (page directories are checked, not
    /// the files in them). Returns the number of dirty pages (ordinals in `dirty`).
    pub fn classify_with(&mut self, mode: u8) -> u32 {
        let n = self.cur.rows.len();
        self.dirty.clear();
        self.reasons = [0; 8];
        self.cur_prev.clear();
        self.cur_prev.reserve(n);
        let cm = self.changed_mask | if self.changed_count > 0 { ALL_BIT } else { 0 };
        // previous rows by path
        if let Some(p) = &self.prev {
            for i in 0..n as u32 {
                let h = self.cur.paths.hashes[i as usize];
                let path = self.cur.paths.get(i);
                self.cur_prev.push(p.t.paths.find_h(path, h).unwrap_or(NONE));
            }
        } else {
            self.cur_prev.resize(n, NONE);
        }
        // output manifest
        let out_mask = F_OUT_HTML | F_OUT_PD;
        match mode != M_TRUST {
            true => {
                let dirs = mode == M_DIRS;
                let set = &self.manifest;
                let mut k = std::mem::take(&mut self.buf);
                for i in 0..n {
                    let row = &mut self.cur.rows[i];
                    row.flags &= !out_mask;
                    let path = self.cur.paths.get(i as u32);
                    if html_key(path, &mut k) && set.contains(hash64(if dirs { check_key(&k) } else { &k })) {
                        row.flags |= F_OUT_HTML;
                    }
                    if pd_key(path, &mut k) && set.contains(hash64(if dirs { check_key(&k) } else { &k })) {
                        row.flags |= F_OUT_PD;
                    }
                }
                self.buf = k;
            }
            false => {
                for i in 0..n {
                    let p = self.cur_prev[i];
                    let f = match (&self.prev, p) {
                        (Some(prev), p) if p != NONE => prev.t.rows[p as usize].flags & out_mask,
                        _ => 0,
                    };
                    let row = &mut self.cur.rows[i];
                    row.flags = (row.flags & !out_mask) | f;
                }
            }
        }
        self.all_reason = match &self.prev {
            None => ALL_NO_PREVIOUS,
            Some(p) if p.meta.schema != self.schema => ALL_SCHEMA,
            _ => 0,
        };
        self.cur.deps.clear();
        if self.all_reason != 0 {
            for i in 0..n {
                self.cur.rows[i].flags &= !F_RESULT;
                self.dirty.push(i as u32);
            }
            return n as u32;
        }
        let prev = self.prev.as_ref().unwrap();
        for i in 0..n {
            let p = self.cur_prev[i];
            let row = self.cur.rows[i];
            let reason = if p == NONE || prev.t.rows[p as usize].flags & F_RESULT == 0 {
                Some(R_NEW)
            } else {
                let b = &prev.t.rows[p as usize];
                if b.q != row.q {
                    Some(R_QUERY)
                } else if prev.t.deps_of(b).iter().any(|&d| bit_get(&self.changed, d)) {
                    Some(R_NODE)
                } else if b.mask & cm != 0 {
                    Some(R_TYPE)
                } else if row.flags & F_WEIRD != 0 {
                    Some(R_WEIRD)
                } else if row.flags & F_OUT_PD == 0 {
                    Some(R_MISSING)
                } else {
                    None
                }
            };
            let row = &mut self.cur.rows[i];
            match reason {
                Some(k) => {
                    self.reasons[k] += 1;
                    row.flags &= !F_RESULT;
                    row.dep_off = 0;
                    row.dep_len = 0;
                    row.mask = 0;
                    self.dirty.push(i as u32);
                }
                None => {
                    // the nextQueries copy: the previous result stays valid
                    let b = &prev.t.rows[p as usize];
                    row.r = b.r;
                    row.mask = b.mask;
                    row.dep_off = self.cur.deps.len() as u32;
                    row.dep_len = b.dep_len;
                    row.flags |= F_RESULT;
                    self.cur.deps.extend_from_slice(prev.t.deps_of(b));
                }
            }
        }
        self.dirty.len() as u32
    }

    /// RecordBatch: [u32 count]([u32 ord][u64 r][u32 n]([u32 len][id])*[u32 c]([u32 len][type])*)*
    /// (connection "*" is ALL_TYPES)
    pub fn add_records(&mut self, b: &[u8]) -> u32 {
        let mut r = Rd::new(b);
        let count = r.u32();
        let mut deps = std::mem::take(&mut self.tmp);
        for _ in 0..count {
            let ord = r.u32() as usize;
            let res = r.u64();
            let nn = r.u32() as usize;
            let mut mask = 0u64;
            deps.clear();
            if nn <= MAX_NODE_DEPENDENCIES {
                for _ in 0..nn {
                    let id = r.str32();
                    deps.push(self.node_ord(id));
                }
            } else {
                // serializeDependencies: many node ids collapse to their types (ids of nodes that do
                // not exist stay node dependencies)
                for _ in 0..nn {
                    let id = r.str32();
                    match self.find_node(id) {
                        Some(o) if self.nodes.live[o as usize] == 1 => {
                            mask |= type_bit(self.nodes.ty[o as usize])
                        }
                        _ => deps.push(self.node_ord(id)),
                    }
                }
            }
            let nc = r.u32();
            for _ in 0..nc {
                let t = r.str32();
                mask |= if t == b"*" { ALL_BIT } else { type_bit(self.intern_type(t)) };
            }
            deps.sort_unstable();
            deps.dedup();
            let row = &mut self.cur.rows[ord];
            row.r = res;
            row.mask = mask;
            row.dep_off = self.cur.deps.len() as u32;
            row.dep_len = deps.len() as u32;
            row.flags |= F_RESULT;
            self.cur.deps.extend_from_slice(&deps);
        }
        self.tmp = deps;
        count
    }

    /// The pages whose HTML has to be rendered (build/index.ts unchanged-page loop and the
    /// query-worker.ts skip check): everything but pages with the same ssrHash, the same html digest
    /// and both output files present. Sets the html digests of the current rows.
    pub fn unchanged_html(&mut self, ssr: &[u8]) -> u32 {
        self.ssr = ssr.to_vec();
        self.render.clear();
        self.skipped = 0;
        let prev = self.prev.as_ref();
        let same_ssr = prev.is_some_and(|p| p.meta.ssr == ssr);
        let both = F_OUT_HTML | F_OUT_PD;
        for i in 0..self.cur.rows.len() {
            let row = &mut self.cur.rows[i];
            if row.flags & F_RESULT == 0 {
                row.flags &= !F_HTML;
                self.render.push(i as u32);
                continue;
            }
            row.html = mix(row.hm, row.r);
            row.flags |= F_HTML;
            let p = self.cur_prev.get(i).copied().unwrap_or(NONE);
            let skip = same_ssr
                && p != NONE
                && row.flags & both == both
                && row.flags & F_WEIRD == 0
                && {
                    let b = &prev.unwrap().t.rows[p as usize];
                    b.flags & F_HTML != 0 && b.html == row.html
                };
            if skip {
                self.skipped += 1;
            } else {
                self.render.push(i as u32);
            }
        }
        self.render.len() as u32
    }

    /// Paths of the previous state that are no current page, packed
    /// [u32 count]([u8 flags][u32 len][path])* into `out` (flags 1: delete index.html, 2: delete
    /// page-data.json (+ rmdir), 4: a weird path (this one or a current page's): JS decides 1 and 2).
    pub fn deleted_paths(&mut self) -> u32 {
        self.out.clear();
        self.out.extend_from_slice(&0u32.to_le_bytes());
        let Some(prev) = &self.prev else { return 0 };
        let mut gone: Vec<u32> = Vec::new();
        for i in 0..prev.t.rows.len() as u32 {
            let path = prev.t.paths.get(i);
            if self.cur.paths.find_h(path, prev.t.paths.hashes[i as usize]).is_none() {
                gone.push(i);
            }
        }
        if gone.is_empty() {
            return 0;
        }
        // the output files current pages write (e.g. /a and /a/ write the same files)
        let n = self.cur.rows.len();
        let mut html_set = HashSet64::with_capacity(n);
        let mut pd_set = HashSet64::with_capacity(n);
        let mut k = Vec::new();
        // a current page with a weird path writes files Rust cannot name (Node's path.join
        // normalization): then no gone path is decided here (flag 4 on all, JS decides), or the
        // output of e.g. "/a//" would be removed as the output of a deleted "/a"
        let mut cur_weird = false;
        for i in 0..n as u32 {
            let p = self.cur.paths.get(i);
            if html_key(p, &mut k) {
                html_set.insert(hash64(&k));
            } else {
                cur_weird = true;
            }
            if pd_key(p, &mut k) {
                pd_set.insert(hash64(&k));
            }
        }
        for &i in &gone {
            let p = prev.t.paths.get(i);
            let mut f = 0u8;
            if html_key(p, &mut k) {
                if !html_set.contains(hash64(&k)) {
                    f |= 1;
                }
                pd_key(p, &mut k);
                if !pd_set.contains(hash64(&k)) {
                    f |= 2;
                }
            } else {
                f = 4;
            }
            if cur_weird {
                f |= 4;
            }
            self.out.push(f);
            self.out.extend_from_slice(&(p.len() as u32).to_le_bytes());
            self.out.extend_from_slice(p);
        }
        let c = gone.len() as u32;
        self.out[..4].copy_from_slice(&c.to_le_bytes());
        c
    }

    /// Bytes of the structures (lg_bytes_in_use covers them all; this is the breakdown).
    pub fn heap_breakdown(&self) -> [f64; 4] {
        [
            self.nodes.heap_bytes() as f64,
            self.prev.as_ref().map_or(0, |p| p.t.heap_bytes()) as f64,
            self.cur.heap_bytes() as f64,
            (self.out.capacity() + self.dirty.capacity() * 4 + self.render.capacity() * 4 + self.cur_prev.capacity() * 4)
                as f64,
        ]
    }

    /// Releases the output buffers.
    pub fn release_output(&mut self) {
        self.out = Vec::new();
        self.parts.clear();
    }
}
