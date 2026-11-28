//! The binary state image (one file) and the partitioned layout (content-addressed chunks + head).
//!
//! Image: header {magic 'LGIM', u32 version, u32 kind, u32 0, u64 generationHash, u64 schemaHash,
//! u32 sectionCount, u32 0, u64 checksum} (48 bytes), a section table ([u32 kind, u32 0, u64 off,
//! u64 len] each) and the 8-aligned raw section bytes. The checksum (hash64) covers everything after
//! the header. Loading copies each section into its Vec (memcpy, no per-entry parse; the slot tables
//! are stored too) and validates the ranges.
//!
//! Partitioned: node chunks of NODE_CHUNK ordinals each (ordinals are append-only: unchanged nodes
//! keep their chunk) and content-defined page chunks (a cut after a row whose path hash matches,
//! so inserting or deleting a page changes one or two chunks only), each named by the hex of its
//! 128-bit digest, and a head image listing them.

use crate::hash::{hash128, hash64, hex128};
use crate::intern::{Index, Interner};
use crate::state::*;

pub const MAGIC: u32 = u32::from_le_bytes(*b"LGIM");
pub const VERSION: u32 = 1;
pub const KIND_SINGLE: u32 = 3;
pub const KIND_HEAD: u32 = 4;
const HEADER: usize = 48;

pub const NODE_CHUNK: usize = 8192;
const PAGE_MIN: usize = 64 * 1024;
const PAGE_MAX: usize = 1024 * 1024;
const PAGE_CUT_MASK: u64 = 2047;

// section kinds
const S_META: u32 = 1;
const S_TYPES: u32 = 2;
const S_N_ARENA: u32 = 3;
const S_N_OFFS: u32 = 4;
const S_N_HASH: u32 = 5;
const S_N_SLOTS: u32 = 6;
const S_N_DIGEST: u32 = 7;
const S_N_TYPE: u32 = 8;
const S_N_LIVE: u32 = 9;
const S_P_ARENA: u32 = 10;
const S_P_OFFS: u32 = 11;
const S_P_HASH: u32 = 12;
const S_P_SLOTS: u32 = 13;
const S_ROWS: u32 = 14;
const S_DEPS: u32 = 15;
const S_NCH: u32 = 16;
const S_PCH: u32 = 17;
const S_COUNTS: u32 = 18;

/// Plain integer types (and Row: repr(C), no padding) that can be viewed as bytes.
///
/// # Safety
/// Implementors must have no padding and accept any bit pattern.
pub unsafe trait Pod: Copy + Default {}
unsafe impl Pod for u8 {}
unsafe impl Pod for u16 {}
unsafe impl Pod for u32 {}
unsafe impl Pod for u64 {}
unsafe impl Pod for Row {}
const _: () = assert!(std::mem::size_of::<Row>() == 56);

pub fn as_bytes<T: Pod>(s: &[T]) -> &[u8] {
    // SAFETY: T is Pod (no padding), the byte view covers exactly the slice's memory.
    unsafe { std::slice::from_raw_parts(s.as_ptr() as *const u8, std::mem::size_of_val(s)) }
}

pub fn vec_from<T: Pod>(b: &[u8]) -> Option<Vec<T>> {
    let size = std::mem::size_of::<T>();
    if b.len() % size != 0 {
        return None;
    }
    let mut v = vec![T::default(); b.len() / size];
    // SAFETY: v has exactly b.len() bytes, T accepts any bit pattern (Pod), the regions are distinct.
    unsafe { std::ptr::copy_nonoverlapping(b.as_ptr(), v.as_mut_ptr() as *mut u8, b.len()) };
    Some(v)
}

fn image(kind: u32, generation: &[u8], schema: &[u8], sections: &[(u32, &[u8])], out: &mut Vec<u8>) {
    let start = out.len();
    let table = sections.len() * 24;
    let mut off = HEADER + table;
    let mut offs = Vec::with_capacity(sections.len());
    for (_, b) in sections {
        off = (off + 7) & !7;
        offs.push(off);
        off += b.len();
    }
    out.reserve(off);
    out.extend_from_slice(&MAGIC.to_le_bytes());
    out.extend_from_slice(&VERSION.to_le_bytes());
    out.extend_from_slice(&kind.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&hash64(generation).to_le_bytes());
    out.extend_from_slice(&hash64(schema).to_le_bytes());
    out.extend_from_slice(&(sections.len() as u32).to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&0u64.to_le_bytes()); // checksum
    for ((k, b), o) in sections.iter().zip(&offs) {
        out.extend_from_slice(&k.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&(*o as u64).to_le_bytes());
        out.extend_from_slice(&(b.len() as u64).to_le_bytes());
    }
    for ((_, b), o) in sections.iter().zip(&offs) {
        out.resize(start + o, 0);
        out.extend_from_slice(b);
    }
    let sum = hash64(&out[start + HEADER..]);
    out[start + 40..start + 48].copy_from_slice(&sum.to_le_bytes());
}

/// The sections of an image by kind (None: not an image of this kind, or damaged).
fn parse_image(b: &[u8], kind: u32) -> Option<Vec<(u32, &[u8])>> {
    if b.len() < HEADER {
        return None;
    }
    let mut r = Rd::new(b);
    if r.u32() != MAGIC || r.u32() != VERSION || r.u32() != kind {
        return None;
    }
    r.i = 32;
    let count = r.u32() as usize;
    r.i = 40;
    let sum = r.u64();
    if hash64(&b[HEADER..]) != sum || HEADER + count * 24 > b.len() {
        return None;
    }
    let mut secs = Vec::with_capacity(count);
    for _ in 0..count {
        let k = r.u32();
        r.u32();
        let off = r.u64() as usize;
        let len = r.u64() as usize;
        if off.checked_add(len)? > b.len() {
            return None;
        }
        secs.push((k, &b[off..off + len]));
    }
    Some(secs)
}

fn sec<'a>(secs: &[(u32, &'a [u8])], k: u32) -> Option<&'a [u8]> {
    secs.iter().find(|s| s.0 == k).map(|s| s.1)
}

fn meta_bytes(m: &Meta) -> Vec<u8> {
    let mut v = Vec::new();
    write_packed(&mut v, &[&m.schema, &m.ssr, &m.generation, &m.output_gen]);
    v
}

fn meta_from(b: &[u8]) -> Option<Meta> {
    let s = packed_strings(b)?;
    if s.len() < 4 {
        return None;
    }
    Some(Meta { schema: s[0].to_vec(), ssr: s[1].to_vec(), generation: s[2].to_vec(), output_gen: s[3].to_vec() })
}

fn types_bytes(t: &Interner) -> Vec<u8> {
    let names: Vec<&[u8]> = (0..t.len() as u32).map(|i| t.get(i)).collect();
    let mut v = Vec::new();
    write_packed(&mut v, &names);
    v
}

fn types_from(b: &[u8]) -> Option<Interner> {
    let s = packed_strings(b)?;
    let mut t = Interner::default();
    for x in s {
        t.push_unindexed(x);
    }
    t.reindex();
    Some(t)
}

fn interner_from(arena: &[u8], offs: &[u8], hashes: &[u8], slots: &[u8]) -> Option<Interner> {
    let offs: Vec<u32> = vec_from(offs)?;
    let hashes: Vec<u64> = vec_from(hashes)?;
    let slots: Vec<u32> = vec_from(slots)?;
    let n = hashes.len();
    if offs.len() != n + 1 || offs[0] != 0 || offs[n] as usize != arena.len() {
        return None;
    }
    if offs.windows(2).any(|w| w[0] > w[1]) {
        return None;
    }
    let mut it = Interner { arena: arena.to_vec(), offs, hashes, index: Index { slots } };
    let s = &it.index.slots;
    if !s.len().is_power_of_two() || s.len() < n * 2 || s.iter().any(|&x| x as usize > n) {
        it.reindex();
    }
    Some(it)
}

/// The next state's tables: rows with compacted deps (final: outputs written; pending: no html
/// digests, the previous paths that are gone kept as F_GONE).
struct Next {
    paths: Option<Interner>,
    rows: Vec<Row>,
    deps: Vec<u32>,
    nodes: Option<Nodes>,
    meta: Meta,
}

impl State {
    fn next_tables(&self, pending: bool, generation: &[u8], output_gen: &[u8]) -> Next {
        let mut rows = Vec::with_capacity(self.cur.rows.len());
        let mut deps = Vec::with_capacity(self.cur.deps.len());
        let mut push = |rows: &mut Vec<Row>, row: &Row, d: &[u32]| {
            let mut r = *row;
            r.dep_off = deps.len() as u32;
            r.dep_len = d.len() as u32;
            deps.extend_from_slice(d);
            rows.push(r);
        };
        for row in &self.cur.rows {
            let mut r = *row;
            r.flags &= !F_GONE;
            if pending {
                r.flags &= !F_HTML;
                r.html = 0;
            } else {
                r.flags |= F_OUT_HTML | F_OUT_PD;
            }
            if r.flags & F_RESULT == 0 {
                r.r = 0;
                r.mask = 0;
                r.dep_len = 0;
            }
            push(&mut rows, &r, self.cur.deps_of(&r));
        }
        let mut paths = None;
        if pending {
            if let Some(p) = &self.prev {
                let mut ps: Option<Interner> = None;
                for i in 0..p.t.rows.len() as u32 {
                    let path = p.t.paths.get(i);
                    let h = p.t.paths.hashes[i as usize];
                    if self.cur.paths.find_h(path, h).is_some() {
                        continue;
                    }
                    let ps = ps.get_or_insert_with(|| self.cur.paths.clone());
                    ps.push_h(path, h);
                    let mut r = p.t.rows[i as usize];
                    r.flags = (r.flags | F_GONE) & !F_HTML;
                    r.html = 0;
                    push(&mut rows, &r, p.t.deps_of(&r));
                }
                paths = ps;
            }
        }
        // node table compaction: ids that are neither nodes nor referenced, once they are many
        let n = self.nodes.ids.len();
        let mut referenced = vec![false; n];
        for &d in &deps {
            referenced[d as usize] = true;
        }
        let dead = (0..n).filter(|&i| self.nodes.live[i] == 0 && !referenced[i]).count();
        let mut nodes = None;
        if dead > 1024 && dead * 4 > n {
            let mut remap = vec![NONE; n];
            let mut c = Nodes::default();
            for i in 0..n {
                if self.nodes.live[i] == 1 || referenced[i] {
                    remap[i] = c.ids.len() as u32;
                    c.ids.push_h(self.nodes.ids.get(i as u32), self.nodes.ids.hashes[i]);
                    c.digest.push(self.nodes.digest[i]);
                    c.ty.push(self.nodes.ty[i]);
                    c.live.push(self.nodes.live[i]);
                }
            }
            c.live_count = self.nodes.live_count;
            for d in deps.iter_mut() {
                *d = remap[*d as usize];
            }
            nodes = Some(c);
        }
        let meta = Meta {
            schema: self.schema.clone(),
            ssr: if pending { Vec::new() } else { self.ssr.clone() },
            generation: generation.to_vec(),
            output_gen: if pending { Vec::new() } else { output_gen.to_vec() },
        };
        Next { paths, rows, deps, nodes, meta }
    }

    /// Serializes the next state into `out`; `parts` lists the files (layout 0: one image, 1:
    /// partitions + head). Returns the number of parts.
    pub fn serialize(&mut self, layout: u32, pending: bool, generation: &[u8], output_gen: &[u8]) -> u32 {
        let next = self.next_tables(pending, generation, output_gen);
        let paths = next.paths.as_ref().unwrap_or(&self.cur.paths);
        let nodes = next.nodes.as_ref().unwrap_or(&self.nodes);
        let mut out = std::mem::take(&mut self.out);
        out.clear();
        self.parts.clear();
        let meta = meta_bytes(&next.meta);
        let types = types_bytes(&self.types);
        if layout == 0 {
            image(
                KIND_SINGLE,
                generation,
                &self.schema,
                &[
                    (S_META, &meta),
                    (S_TYPES, &types),
                    (S_N_ARENA, &nodes.ids.arena),
                    (S_N_OFFS, as_bytes(&nodes.ids.offs)),
                    (S_N_HASH, as_bytes(&nodes.ids.hashes)),
                    (S_N_SLOTS, as_bytes(&nodes.ids.index.slots)),
                    (S_N_DIGEST, as_bytes(&nodes.digest)),
                    (S_N_TYPE, as_bytes(&nodes.ty)),
                    (S_N_LIVE, &nodes.live),
                    (S_P_ARENA, &paths.arena),
                    (S_P_OFFS, as_bytes(&paths.offs)),
                    (S_P_HASH, as_bytes(&paths.hashes)),
                    (S_P_SLOTS, as_bytes(&paths.index.slots)),
                    (S_ROWS, as_bytes(&next.rows)),
                    (S_DEPS, as_bytes(&next.deps)),
                ],
                &mut out,
            );
            self.parts.push(Part { kind: 4, off: 0, len: out.len() as u32, reused: 0, name: [0; 32] });
        } else {
            let known: &[[u8; 32]] = self.prev.as_ref().map_or(&[], |p| &p.chunk_names);
            let add = |out: &mut Vec<u8>, parts: &mut Vec<Part>, kind: u32, start: usize| {
                let name = hex128(hash128(&out[start..]));
                parts.push(Part {
                    kind,
                    off: start as u32,
                    len: (out.len() - start) as u32,
                    reused: known.contains(&name) as u32,
                    name,
                });
            };
            // node chunks
            let n = nodes.ids.len();
            let mut i = 0;
            while i < n {
                let start = out.len();
                let end = (i + NODE_CHUNK).min(n);
                out.extend_from_slice(&((end - i) as u32).to_le_bytes());
                for o in i..end {
                    let key = nodes.ids.get(o as u32);
                    out.extend_from_slice(&(key.len() as u16).to_le_bytes());
                    out.extend_from_slice(key);
                    out.extend_from_slice(&nodes.digest[o].to_le_bytes());
                    out.extend_from_slice(&nodes.ty[o].to_le_bytes());
                    out.push(nodes.live[o]);
                }
                add(&mut out, &mut self.parts, 1, start);
                i = end;
            }
            // page chunks (content-defined cuts)
            let rows = &next.rows;
            let mut i = 0;
            while i < rows.len() {
                let start = out.len();
                out.extend_from_slice(&0u32.to_le_bytes());
                let mut count = 0u32;
                while i < rows.len() {
                    let r = &rows[i];
                    let path = paths.get(i as u32);
                    out.extend_from_slice(&(path.len() as u32).to_le_bytes());
                    out.extend_from_slice(path);
                    for v in [r.q, r.r, r.html, r.hm, r.mask] {
                        out.extend_from_slice(&v.to_le_bytes());
                    }
                    out.extend_from_slice(&r.comp.to_le_bytes());
                    out.extend_from_slice(&r.flags.to_le_bytes());
                    out.extend_from_slice(&r.dep_len.to_le_bytes());
                    out.extend_from_slice(as_bytes(&next.deps[r.dep_off as usize..(r.dep_off + r.dep_len) as usize]));
                    count += 1;
                    let h = paths.hashes[i];
                    i += 1;
                    let bytes = out.len() - start;
                    if (bytes >= PAGE_MIN && (h >> 32) & PAGE_CUT_MASK == 0) || bytes >= PAGE_MAX {
                        break;
                    }
                }
                out[start..start + 4].copy_from_slice(&count.to_le_bytes());
                add(&mut out, &mut self.parts, 2, start);
            }
            let nch: Vec<u8> = self.parts.iter().filter(|p| p.kind == 1).flat_map(|p| p.name).collect();
            let pch: Vec<u8> = self.parts.iter().filter(|p| p.kind == 2).flat_map(|p| p.name).collect();
            let counts = [n as u64, rows.len() as u64, nodes.live_count as u64];
            let start = out.len();
            image(
                KIND_HEAD,
                generation,
                &self.schema,
                &[(S_META, &meta), (S_TYPES, &types), (S_NCH, &nch), (S_PCH, &pch), (S_COUNTS, as_bytes(&counts))],
                &mut out,
            );
            self.parts.push(Part { kind: 3, off: start as u32, len: (out.len() - start) as u32, reused: 0, name: [0; 32] });
        }
        self.out = out;
        self.parts.len() as u32
    }

    /// Loads a single image as the previous state (false: damaged or another version: no state).
    pub fn load(&mut self, b: &[u8]) -> bool {
        match load_single(b) {
            Some((types, nodes, t, meta)) => {
                self.types = types;
                self.nodes = nodes;
                self.prev = Some(Prev { t, meta, chunk_names: Vec::new() });
                true
            }
            None => false,
        }
    }

    /// Partitioned load, step 1: the head. Returns the chunk names (nodes, pages).
    pub fn load_head(&mut self, b: &[u8]) -> Option<(Vec<[u8; 32]>, Vec<[u8; 32]>)> {
        let secs = parse_image(b, KIND_HEAD)?;
        let meta = meta_from(sec(&secs, S_META)?)?;
        let types = types_from(sec(&secs, S_TYPES)?)?;
        let names = |b: &[u8]| -> Option<Vec<[u8; 32]>> {
            if b.len() % 32 != 0 {
                return None;
            }
            Some(b.chunks(32).map(|c| c.try_into().unwrap()).collect())
        };
        let nch = names(sec(&secs, S_NCH)?)?;
        let pch = names(sec(&secs, S_PCH)?)?;
        let counts: Vec<u64> = vec_from(sec(&secs, S_COUNTS)?)?;
        if counts.len() < 3 {
            return None;
        }
        self.loading = Some(Loading {
            meta,
            types,
            nch: nch.clone(),
            pch: pch.clone(),
            counts: [counts[0], counts[1], counts[2]],
            nodes: Nodes::default(),
            t: Table::default(),
            next: 0,
            ok: true,
        });
        Some((nch, pch))
    }

    /// Partitioned load, step 2: chunk `idx` (node chunks first, then page chunks, in order).
    pub fn load_chunk(&mut self, idx: u32, b: &[u8]) -> bool {
        let Some(l) = self.loading.as_mut() else { return false };
        let i = idx as usize;
        let ok = l.ok && i == l.next && {
            let name = if i < l.nch.len() { l.nch.get(i) } else { l.pch.get(i - l.nch.len()) };
            name.is_some_and(|n| *n == hex128(hash128(b)))
                && if i < l.nch.len() { read_node_chunk(&mut l.nodes, b) } else { read_page_chunk(&mut l.t, b) }
        };
        l.ok = ok;
        l.next += 1;
        ok
    }

    /// Partitioned load, step 3: installs the state when every chunk was read and is consistent.
    pub fn load_finish(&mut self) -> bool {
        let Some(mut l) = self.loading.take() else { return false };
        let n = l.nodes.ids.len();
        if !l.ok
            || l.next != l.nch.len() + l.pch.len()
            || n as u64 != l.counts[0]
            || l.t.rows.len() as u64 != l.counts[1]
            || l.t.deps.iter().any(|&d| d as usize >= n)
        {
            return false;
        }
        l.nodes.ids.reindex();
        l.t.paths.reindex();
        l.nodes.live_count = l.nodes.live.iter().filter(|&&x| x == 1).count() as u32;
        self.types = l.types;
        self.nodes = l.nodes;
        let mut chunk_names = l.nch;
        chunk_names.extend(l.pch);
        self.prev = Some(Prev { t: l.t, meta: l.meta, chunk_names });
        true
    }
}

pub struct Loading {
    meta: Meta,
    types: Interner,
    nch: Vec<[u8; 32]>,
    pch: Vec<[u8; 32]>,
    counts: [u64; 3],
    nodes: Nodes,
    t: Table,
    next: usize,
    ok: bool,
}

fn read_node_chunk(nodes: &mut Nodes, b: &[u8]) -> bool {
    let mut r = Rd::new(b);
    let count = r.u32();
    for _ in 0..count {
        let kl = r.u16() as usize;
        let key = r.bytes(kl);
        nodes.ids.push_unindexed(key);
        nodes.digest.push(r.u64());
        nodes.ty.push(r.u16());
        nodes.live.push(r.u8());
    }
    !r.bad && r.i == b.len()
}

fn read_page_chunk(t: &mut Table, b: &[u8]) -> bool {
    let mut r = Rd::new(b);
    let count = r.u32();
    for _ in 0..count {
        let path = r.str32();
        t.paths.push_unindexed(path);
        let mut row = Row { q: r.u64(), r: r.u64(), html: r.u64(), hm: r.u64(), mask: r.u64(), ..Row::default() };
        row.comp = r.u16();
        row.flags = r.u16();
        row.dep_len = r.u32();
        row.dep_off = t.deps.len() as u32;
        let d = r.bytes((row.dep_len as usize).saturating_mul(4));
        t.deps.extend(d.chunks(4).map(|c| u32::from_le_bytes(c.try_into().unwrap())));
        t.rows.push(row);
    }
    !r.bad && r.i == b.len()
}

fn load_single(b: &[u8]) -> Option<(Interner, Nodes, Table, Meta)> {
    let secs = parse_image(b, KIND_SINGLE)?;
    let s = |k| sec(&secs, k);
    let meta = meta_from(s(S_META)?)?;
    let types = types_from(s(S_TYPES)?)?;
    let ids = interner_from(s(S_N_ARENA)?, s(S_N_OFFS)?, s(S_N_HASH)?, s(S_N_SLOTS)?)?;
    let n = ids.len();
    let digest: Vec<u64> = vec_from(s(S_N_DIGEST)?)?;
    let ty: Vec<u16> = vec_from(s(S_N_TYPE)?)?;
    let live: Vec<u8> = s(S_N_LIVE)?.to_vec();
    if digest.len() != n || ty.len() != n || live.len() != n {
        return None;
    }
    let live_count = live.iter().filter(|&&x| x == 1).count() as u32;
    let nodes = Nodes { ids, digest, ty, live, live_count };
    let paths = interner_from(s(S_P_ARENA)?, s(S_P_OFFS)?, s(S_P_HASH)?, s(S_P_SLOTS)?)?;
    let rows: Vec<Row> = vec_from(s(S_ROWS)?)?;
    let deps: Vec<u32> = vec_from(s(S_DEPS)?)?;
    if rows.len() != paths.len()
        || rows.iter().any(|r| r.dep_off as usize + r.dep_len as usize > deps.len())
        || deps.iter().any(|&d| d as usize >= n)
    {
        return None;
    }
    Some((types, nodes, Table { paths, rows, deps }, meta))
}
