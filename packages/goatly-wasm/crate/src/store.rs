//! The node store: built by the main thread (`Builder`: config, structures, ingest of each type),
//! then sealed and only read.
//!
//! - every persisted node has an ordinal (types in ingest order, list order within a type) and its
//!   id in the id table – also nodes of types no plan reads (ids only, for dependencies);
//! - a type with a projection has a row per node: an array of its projected fields' values in the
//!   store encoding (`val.rs`), in chunked arenas; a *cold* field (long strings, e.g. `body`) is
//!   only a marker there and is read again from the segment files per page.

use crate::ids::Ids;
use crate::msgpackr::{DecodeError, Decoder, ShapeSink, Shapes, Structures, Top};
use crate::{io, val};
use std::collections::HashMap;

pub const HEADER_BYTES: usize = 20;
/// arena chunk size (rows never span chunks: a larger row gets a chunk of its own)
const CHUNK: usize = 4 << 20;

#[derive(Debug)]
pub struct TypeData {
    pub name: String,
    /// the store's type index (records' typeIndex)
    pub index: u32,
    /// the first ordinal
    pub base: u32,
    pub count: u32,
    /// the projected fields (None: ids only)
    pub fields: Option<Vec<Box<[u8]>>>,
    pub field_ix: HashMap<Box<[u8]>, u16>,
    pub cold: Vec<bool>,
    pub unrend: Vec<bool>,
    /// a record failed to decode: no plan may read this type's fields
    pub error: Option<String>,
    /// (chunk, offset) of each row, by position
    pub rows: Vec<(u32, u32)>,
    /// (file offset, record size) by position (types with cold fields only)
    pub recs: Vec<(u64, u32)>,
    pub ingested: bool,
}

#[derive(Default)]
pub struct Store {
    pub types: Vec<TypeData>,
    pub ids: Ids,
    pub chunks: Vec<Vec<u8>>,
    pub structures: Structures,
    pub shapes: Shapes,
    pub cold_min_bytes: usize,
    pub cold_sample: usize,
    pub window_bytes: usize,
    /// (first ordinal, type position) in ingest order (bases ascending)
    pub by_base: Vec<(u32, usize)>,
    pub plans: Vec<Option<crate::plan::Plan>>,
    pub plan_errors: Vec<Option<String>>,
    pub index: crate::index::Indexes,
    pub stats: Stats,
}

#[derive(Default, Debug, Clone)]
pub struct Stats {
    pub read_bytes: u64,
    pub read_ms: f64,
    pub decode_ms: f64,
    pub index_ms: f64,
    pub order_ms: f64,
    pub postings_ms: f64,
    pub refs_ms: f64,
    pub records: u64,
}

impl Store {
    pub fn type_by_name(&self, name: &str) -> Option<usize> {
        self.types.iter().position(|t| t.name == name)
    }

    /// the type (position in `types`) of an ordinal
    #[inline]
    pub fn type_of(&self, ord: u32) -> usize {
        // (few types: a linear scan from the end beats a binary search for the common 2-6)
        let mut i = self.by_base.len();
        while i > 0 {
            i -= 1;
            let (base, ty) = self.by_base[i];
            if ord >= base {
                return ty;
            }
        }
        0
    }

    #[inline]
    pub fn shape_len(&self, s: u32) -> usize {
        self.shapes.len_of(s)
    }

    /// the row of a node (ty, position): its bytes from the first value on
    #[inline]
    pub fn row(&self, ty: usize, pos: u32) -> &[u8] {
        let (c, o) = self.types[ty].rows[pos as usize];
        &self.chunks[c as usize][o as usize..]
    }

    /// where field `k`'s value starts in a row
    pub fn field_at(&self, row: &[u8], k: u16) -> usize {
        let mut p = 0;
        match val::read(row, &mut p) {
            val::V::Arr(_) => {}
            _ => unreachable!("a row is an array"),
        }
        let sl = |s: u32| self.shapes.len_of(s);
        for _ in 0..k {
            val::skip(row, &mut p, &sl);
        }
        p
    }

    /// reads a cold field of a node again from its record: the value in the store encoding (the
    /// whole record is in one segment: a short read is an error)
    pub fn read_cold(&self, ty: usize, pos: u32, k: u16) -> Result<Vec<u8>, String> {
        let t = &self.types[ty];
        let (off, len) = t.recs[pos as usize];
        let mut buf = vec![0u8; len as usize];
        let n = io::pread(&mut buf, off).map_err(|_| "cold read failed".to_string())?;
        if n < len as usize {
            return Err("cold read: short record".into());
        }
        let (_, data) = record_parts(&buf).ok_or("cold read: bad record")?;
        let name = &t.fields.as_ref().unwrap()[k as usize];
        let mut dec = Decoder::new(data, &self.structures, ShapeSink::Lookup(&self.shapes));
        let (top, n) = dec.node().map_err(|e| e.0)?;
        let hits: Vec<bool> = dec.top_keys(&top).iter().map(|key| key == name).collect();
        // (the last of repeated keys wins)
        let mut out = val::UNDEF.to_vec();
        for &hit in hits.iter().take(n) {
            if hit {
                out.clear();
                dec.value(Some(&mut out)).map_err(|e| e.0)?;
            } else {
                dec.value(None).map_err(|e| e.0)?;
            }
        }
        Ok(out)
    }

    pub fn row_bytes(&self) -> usize {
        self.chunks.iter().map(|c| c.capacity()).sum::<usize>()
            + self
                .types
                .iter()
                .map(|t| t.rows.capacity() * 8 + t.recs.capacity() * 16)
                .sum::<usize>()
    }
}

/// (id, data) of a record (header included)
pub fn record_parts(r: &[u8]) -> Option<(&[u8], &[u8])> {
    if r.len() < HEADER_BYTES {
        return None;
    }
    let u = |i: usize| u32::from_le_bytes(r[i..i + 4].try_into().unwrap()) as usize;
    let (dl, il, pl, gl) = (u(0), u(8), u(12), u(16));
    let ds = HEADER_BYTES + il + pl + gl;
    if r.len() < ds + dl {
        return None;
    }
    Some((&r[HEADER_BYTES..HEADER_BYTES + il], &r[ds..ds + dl]))
}

fn record_size(h: &[u8]) -> usize {
    let u = |i: usize| u32::from_le_bytes(h[i..i + 4].try_into().unwrap()) as usize;
    HEADER_BYTES + u(8) + u(12) + u(16) + u(0)
}

fn record_type(h: &[u8]) -> u32 {
    u32::from_le_bytes(h[4..8].try_into().unwrap())
}

/// A read window over the data file (one reusable buffer). It holds bytes of one file: a fill is
/// short at the end of the segment that holds `off` (io.rs), and a record past it – in the next
/// segment – refills at its own offset (records never cross a segment).
struct Window {
    buf: Vec<u8>,
    start: u64,
    len: usize,
    size: usize,
    read_bytes: u64,
    read_ms: f64,
}

impl Window {
    fn new(size: usize) -> Window {
        Window {
            buf: Vec::new(),
            start: 0,
            len: 0,
            size,
            read_bytes: 0,
            read_ms: 0.0,
        }
    }
    /// reads `need.max(span)` bytes at `off` (span: what the next records of the run need), or
    /// what the segment has from `off` on
    fn fill(&mut self, off: u64, need: usize, span: usize) -> Result<(), String> {
        let n = need.max(span.min(self.size));
        if self.buf.len() < n {
            self.buf.resize(n, 0);
        }
        let t = now();
        let got = io::pread(&mut self.buf[..n], off)
            .map_err(|_| format!("read of the data file at {off} failed"))?;
        self.read_ms += now() - t;
        self.read_bytes += got as u64;
        self.start = off;
        self.len = got;
        Ok(())
    }
    /// the whole record at `off`; a refill reads `span` bytes (the records of this type that
    /// follow within a window: a sparse type reads only around its own records)
    fn record(&mut self, off: u64, span: usize) -> Result<&[u8], String> {
        let inside =
            |w: &Window, n: usize| off >= w.start && off + n as u64 <= w.start + w.len as u64;
        if !inside(self, HEADER_BYTES) {
            self.fill(off, HEADER_BYTES, span)?;
        }
        let at = (off - self.start) as usize;
        if self.len < at + HEADER_BYTES {
            return Err(format!("record at {off}: past the end of the data file"));
        }
        let size = record_size(&self.buf[at..at + HEADER_BYTES]);
        if !inside(self, size) {
            self.fill(off, size, span)?;
        }
        let at = (off - self.start) as usize;
        if self.len < at + size {
            return Err(format!("record at {off}: past the end of the data file"));
        }
        Ok(&self.buf[at..at + size])
    }
}

/// bytes read past the start of the last record of a run (most records are smaller)
const SLACK: usize = 64 << 10;

/// `span` for record i (the sample pass)
fn span_at(order: &[(u64, u32)], i: usize, window: usize) -> usize {
    let off = order[i].0;
    let mut j = i;
    while j + 1 < order.len() && order[j + 1].0 < off + (window - SLACK) as u64 {
        j += 1;
    }
    (order[j].0 - off) as usize + SLACK
}

pub fn now() -> f64 {
    use std::sync::OnceLock;
    static T0: OnceLock<std::time::Instant> = OnceLock::new();
    T0.get_or_init(std::time::Instant::now)
        .elapsed()
        .as_secs_f64()
        * 1000.0
}

/// the type config of `goatly_init`
pub struct TypeConfig {
    pub name: String,
    pub index: u32,
    pub fields: Option<Vec<String>>,
}

pub fn parse_config(bytes: &[u8]) -> Result<(Vec<TypeConfig>, usize, usize, usize), String> {
    let v: serde_json::Value = serde_json::from_slice(bytes).map_err(|e| format!("config: {e}"))?;
    let types = v
        .get("types")
        .and_then(|t| t.as_array())
        .ok_or("config: no types")?;
    let mut out = Vec::new();
    for t in types {
        let name = t
            .get("name")
            .and_then(|n| n.as_str())
            .ok_or("config: a type without name")?;
        let index = t
            .get("index")
            .and_then(|n| n.as_u64())
            .ok_or("config: a type without index")? as u32;
        let fields = match t.get("fields") {
            Some(serde_json::Value::Array(a)) => Some(
                a.iter()
                    .map(|f| {
                        f.as_str()
                            .map(|s| s.to_string())
                            .ok_or("config: a field is not a string")
                    })
                    .collect::<Result<Vec<_>, _>>()?,
            ),
            _ => None,
        };
        out.push(TypeConfig {
            name: name.to_string(),
            index,
            fields,
        });
    }
    let num = |k: &str, d: usize| v.get(k).and_then(|x| x.as_u64()).map_or(d, |x| x as usize);
    Ok((
        out,
        num("coldMinBytes", 512),
        num("coldSample", 1024),
        num("windowBytes", 8 << 20),
    ))
}

impl Store {
    pub fn configure(
        &mut self,
        cfg: Vec<TypeConfig>,
        cold_min: usize,
        sample: usize,
        window: usize,
    ) {
        self.cold_min_bytes = cold_min;
        self.cold_sample = sample;
        self.window_bytes = window.max(1 << 16);
        for c in cfg {
            let fields: Option<Vec<Box<[u8]>>> = c.fields.map(|f| {
                let mut seen = Vec::new();
                for x in f {
                    // ("id" comes from the record header, not the row)
                    let b: Box<[u8]> = x.into_bytes().into_boxed_slice();
                    if &*b != b"id" && !seen.contains(&b) {
                        seen.push(b);
                    }
                }
                seen
            });
            let n = fields.as_ref().map_or(0, |f| f.len());
            let field_ix = fields
                .as_ref()
                .map(|f| {
                    f.iter()
                        .enumerate()
                        .map(|(i, k)| (k.clone(), i as u16))
                        .collect()
                })
                .unwrap_or_default();
            self.types.push(TypeData {
                name: c.name,
                index: c.index,
                base: 0,
                count: 0,
                fields,
                field_ix,
                cold: vec![false; n],
                unrend: vec![false; n],
                error: None,
                rows: Vec::new(),
                recs: Vec::new(),
                ingested: false,
            });
        }
    }

    fn append_row(&mut self, row: &[u8]) -> (u32, u32) {
        let need_new = match self.chunks.last() {
            Some(c) => c.capacity() - c.len() < row.len(),
            None => true,
        };
        if need_new {
            self.chunks.push(Vec::with_capacity(CHUNK.max(row.len())));
        }
        let ci = self.chunks.len() - 1;
        let c = &mut self.chunks[ci];
        let off = c.len();
        c.extend_from_slice(row);
        (ci as u32, off as u32)
    }

    /// Ingests the nodes of one type: `addresses` in list order (address = offset × 65536 + type
    /// index, as the logfile store keeps them).
    pub fn ingest_type(&mut self, type_index: u32, addresses: &[f64]) -> Result<(), String> {
        let ty = self
            .types
            .iter()
            .position(|t| t.index == type_index)
            .ok_or_else(|| format!("ingest: type index {type_index} is not configured"))?;
        if self.types[ty].ingested {
            return Err(format!("ingest: type {} twice", self.types[ty].name));
        }
        let base = self.ids.len() as u32;
        let n = addresses.len();
        let mut order: Vec<(u64, u32)> = addresses
            .iter()
            .enumerate()
            .map(|(i, &a)| ((a / 65536.0).floor() as u64, i as u32))
            .collect();
        order.sort_unstable();
        let projected = self.types[ty].fields.is_some();
        let nf = self.types[ty].fields.as_ref().map_or(0, |f| f.len());
        let mut w = Window::new(self.window_bytes);
        // ids, in list order: a pass of their own (the records are read in file order)
        let mut ids: Vec<Option<Box<[u8]>>> = vec![None; n];
        let mut recs: Vec<(u64, u32)> = if projected {
            vec![(0, 0); n]
        } else {
            Vec::new()
        };
        let mut rows: Vec<(u32, u32)> = if projected {
            vec![(0, 0); n]
        } else {
            Vec::new()
        };

        // (cold detection: the mean size of each field's string values over a sample)
        let mut cold = vec![false; nf];
        if projected && nf > 0 {
            let mut sums = vec![(0usize, 0usize); nf];
            let mut tmp = Vec::new();
            for (i, &(off, _)) in order.iter().enumerate().take(self.cold_sample) {
                let rec = w.record(off, span_at(&order, i, w.size))?.to_vec();
                let (_, data) = record_parts(&rec).ok_or("bad record")?;
                let structures = &self.structures;
                let mut dec = Decoder::new(data, structures, ShapeSink::Intern(&mut self.shapes));
                let Ok((top, kn)) = dec.node() else { continue };
                let map = field_map(&self.types[ty].field_ix, dec.top_keys(&top));
                for &f in map.iter().take(kn) {
                    tmp.clear();
                    if f == u16::MAX {
                        if dec.value(None).is_err() {
                            break;
                        }
                        continue;
                    }
                    if dec.value(Some(&mut tmp)).is_err() {
                        break;
                    }
                    let mut p = 0;
                    if let val::V::Str(s) = val::read(&tmp, &mut p) {
                        sums[f as usize].0 += s.len();
                        sums[f as usize].1 += 1;
                    }
                }
            }
            for (f, &(bytes, count)) in sums.iter().enumerate() {
                cold[f] = count > 0 && bytes / count >= self.cold_min_bytes;
            }
        }
        let any_cold = cold.iter().any(|&c| c);
        if !any_cold {
            recs = Vec::new();
        }

        let mut unrend = vec![false; nf];
        let mut error: Option<String> = None;
        let mut row = Vec::new();
        let mut slots: Vec<(usize, usize)> = vec![(0, 0); nf];
        let mut vals = Vec::new();
        let mut struct_maps: HashMap<usize, Box<[u16]>> = HashMap::new();
        let mut decode_ms = 0.0;
        let mut run_end = 0usize;
        for (i, &(off, pos)) in order.iter().enumerate() {
            // (the last record of this type that starts within a window from here)
            if run_end < i {
                run_end = i;
            }
            while run_end + 1 < order.len() && order[run_end + 1].0 < off + (w.size - SLACK) as u64
            {
                run_end += 1;
            }
            let span = (order[run_end].0 - off) as usize + SLACK;
            let rec = w.record(off, span)?;
            if record_type(rec) != type_index {
                return Err(format!(
                    "ingest: the record at {off} is not of type {}",
                    self.types[ty].name
                ));
            }
            let size = rec.len();
            let (id, data) = record_parts(rec).ok_or("bad record")?;
            ids[pos as usize] = Some(id.into());
            if !projected {
                continue;
            }
            if any_cold {
                recs[pos as usize] = (off, size as u32);
            }
            let t = now();
            row.clear();
            if error.is_none() {
                match decode_row(
                    data,
                    &self.structures,
                    &mut self.shapes,
                    &self.types[ty].field_ix,
                    &mut struct_maps,
                    &mut vals,
                    &mut slots,
                    &mut unrend,
                ) {
                    Ok(()) => {
                        val::write_arr(nf, &mut row);
                        for f in 0..nf {
                            let (a, b) = slots[f];
                            if a == b {
                                row.extend_from_slice(&val::UNDEF);
                            } else if cold[f] {
                                row.extend_from_slice(&val::COLD);
                            } else {
                                row.extend_from_slice(&vals[a..b]);
                            }
                        }
                    }
                    Err(DecodeError(e)) => error = Some(format!("record at {off}: {e}")),
                }
            }
            if error.is_some() {
                row.clear();
                val::write_arr(0, &mut row);
            }
            decode_ms += now() - t;
            rows[pos as usize] = self.append_row(&row);
        }
        for id in ids {
            self.ids.push(&id.unwrap());
        }
        let t = &mut self.types[ty];
        t.base = base;
        t.count = n as u32;
        t.cold = cold;
        t.unrend = unrend;
        t.error = error;
        t.rows = rows;
        t.recs = recs;
        t.ingested = true;
        self.by_base.push((base, ty));
        self.stats.read_bytes += w.read_bytes;
        self.stats.read_ms += w.read_ms;
        self.stats.decode_ms += decode_ms;
        self.stats.records += n as u64;
        Ok(())
    }
}

/// the field index of each key of a node structure (u16::MAX: not projected)
fn field_map(field_ix: &HashMap<Box<[u8]>, u16>, keys: &[Box<[u8]>]) -> Vec<u16> {
    keys.iter()
        .map(|k| field_ix.get(k).copied().unwrap_or(u16::MAX))
        .collect()
}

/// decodes a node's projected fields into `vals`; `slots[f]` = the byte range of field f's value
/// (empty: missing). The last of repeated keys wins, like an object literal.
#[allow(clippy::too_many_arguments)]
fn decode_row(
    data: &[u8],
    structures: &Structures,
    shapes: &mut Shapes,
    field_ix: &HashMap<Box<[u8]>, u16>,
    struct_maps: &mut HashMap<usize, Box<[u16]>>,
    vals: &mut Vec<u8>,
    slots: &mut [(usize, usize)],
    unrend: &mut [bool],
) -> Result<(), DecodeError> {
    vals.clear();
    for s in slots.iter_mut() {
        *s = (0, 0);
    }
    let mut dec = Decoder::new(data, structures, ShapeSink::Intern(shapes));
    let (top, n) = dec.node()?;
    let local_map;
    let map: &[u16] = match &top {
        Top::Shared(i) => struct_maps
            .entry(*i)
            .or_insert_with(|| field_map(field_ix, &structures.shared[*i].keys).into_boxed_slice()),
        Top::Local(k) => {
            local_map = field_map(field_ix, k);
            &local_map
        }
    };
    for &f in map.iter().take(n) {
        if f == u16::MAX {
            dec.value(None)?;
            continue;
        }
        dec.unrend = false;
        let a = vals.len();
        dec.value(Some(vals))?;
        if dec.unrend {
            unrend[f as usize] = true;
        }
        slots[f as usize] = (a, vals.len());
    }
    if dec.p != data.len() {
        return Err(DecodeError("bytes after the node".into()));
    }
    Ok(())
}
