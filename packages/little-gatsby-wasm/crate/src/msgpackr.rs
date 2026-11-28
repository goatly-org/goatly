//! A reader of the logfile datastore's node encoding: msgpackr with `NODE_CODEC`
//! (`structuredClone: true, maxSharedStructures: 8160`, shared record structures stored with the
//! index) – the subset msgpackr 2.x writes for node values – re-encoding every value into the
//! store's own encoding (`val.rs`).
//!
//! Exactly as msgpackr's `unpack.js` reads it:
//! - records: `40`-`7f` refer to a structure by its low 6 bits; a structure at index 32..63 (and
//!   any record definition with a high byte) is a two-byte reference: the next byte is the high
//!   byte, `id = low + (high << 5)` (negative for `low < 32`). `d4 72 <id>` / `d5 72 <id> <high>`
//!   define a structure inline (scoped to one node record) and read one record of it.
//! - positive fixint is `00`-`3f`; nil, bools, every int width (64-bit ones are BigInts), `ca`/`cb`
//!   floats, the str widths (big-endian lengths, invalid UTF-8 read as U+FFFD), arrays;
//! - `d4 00 00` undefined; Date ext `ff` in its 4/8/12-byte forms (any other length: an invalid
//!   Date);
//! - maps decode to `Map`s (NODE_CODEC leaves `mapsAsObjects` off), Sets, Errors, RegExps, typed
//!   arrays, BigInts, bin and cyclic structured-clone references are *unrenderable*: the value
//!   becomes `val::UNREND` and the decoder's `unrend` flag is set. A non-cyclic reference (`69`
//!   id + target, `70` pointer: one object twice in a node) is the target's value again. The bundled-strings ext
//!   `62` and unknown ext types are decode errors (msgpackr throws too).
//! - record keys: `__proto__` becomes `__proto_`; objects get JS key order (array-index keys
//!   first, ascending; a repeated key keeps its first position and its last value).

use crate::val;
use std::collections::HashMap;

#[derive(Debug)]
pub struct DecodeError(pub String);

type R<T> = Result<T, DecodeError>;

fn err<T>(m: impl Into<String>) -> R<T> {
    Err(DecodeError(m.into()))
}

/// a msgpackr record structure: its keys, and its high byte (None: a one-byte reference)
#[derive(Clone, Debug)]
pub struct Struct {
    pub keys: Vec<Box<[u8]>>,
    pub high: Option<u8>,
    /// a hole of the shared list (no structure there)
    pub hole: bool,
}

/// The shared structures (index.structures of the store).
#[derive(Default, Debug)]
pub struct Structures {
    pub shared: Vec<Struct>,
}

impl Structures {
    /// from the JSON of `index.structures` (an array of arrays of keys)
    pub fn from_json(bytes: &[u8]) -> R<Structures> {
        let v: serde_json::Value =
            serde_json::from_slice(bytes).map_err(|e| DecodeError(format!("structures: {e}")))?;
        let arr = v
            .as_array()
            .ok_or_else(|| DecodeError("structures: not an array".into()))?;
        let mut shared = Vec::with_capacity(arr.len());
        for (i, s) in arr.iter().enumerate() {
            // (a hole: msgpackr would find no structure there)
            let hole = !s.is_array();
            let keys = match s.as_array() {
                Some(keys) => keys
                    .iter()
                    .map(|k| match k {
                        serde_json::Value::String(s) => Ok(proto_safe(s.as_bytes())),
                        serde_json::Value::Number(n) => {
                            let mut out = Vec::new();
                            crate::json::number_to_string(n.as_f64().unwrap_or(f64::NAN), &mut out);
                            Ok(out.into_boxed_slice())
                        }
                        _ => err("structures: a key is not a string"),
                    })
                    .collect::<R<Vec<_>>>()?,
                None => Vec::new(),
            };
            shared.push(Struct {
                keys,
                high: if i >= 32 {
                    Some(((i - 32) >> 5) as u8)
                } else {
                    None
                },
                hole,
            });
        }
        Ok(Structures { shared })
    }
}

fn proto_safe(k: &[u8]) -> Box<[u8]> {
    if k == b"__proto__" {
        b"__proto_".to_vec().into_boxed_slice()
    } else {
        k.to_vec().into_boxed_slice()
    }
}

/// a canonical array index ("0", "17", up to 2^32 - 2): JS objects order these keys first
pub fn array_index(k: &[u8]) -> Option<u64> {
    if k.is_empty() || k.len() > 10 || (k[0] == b'0' && k.len() > 1) {
        return None;
    }
    let mut v = 0u64;
    for &c in k {
        if !c.is_ascii_digit() {
            return None;
        }
        v = v * 10 + (c - b'0') as u64;
    }
    (v < 4294967295).then_some(v)
}

/// An object shape (keys in JS order) and how a structure's values map onto it.
#[derive(Clone, Debug)]
pub struct Layout {
    pub shape: u32,
    /// slot of each structure value (None: the identity, no key repeated)
    pub slots: Option<Box<[u32]>>,
    pub len: usize,
}

/// The object shapes of the store (interned key lists).
#[derive(Default, Debug)]
pub struct Shapes {
    pub list: Vec<Box<[Box<[u8]>]>>,
    ids: HashMap<Box<[Box<[u8]>]>, u32>,
    /// the layout of each shared structure, once computed
    shared: Vec<Option<Layout>>,
}

impl Shapes {
    pub fn len_of(&self, shape: u32) -> usize {
        self.list[shape as usize].len()
    }
    pub fn bytes(&self) -> usize {
        self.list
            .iter()
            .map(|k| 16 + k.iter().map(|k| k.len() + 16).sum::<usize>())
            .sum::<usize>()
            * 2
    }
    /// the shape keys and slots of a structure's keys, in JS key order
    fn order(keys: &[Box<[u8]>]) -> (Vec<Box<[u8]>>, Option<Vec<u32>>) {
        let simple = keys.iter().all(|k| array_index(k).is_none()) && {
            let mut seen: Vec<&[u8]> = keys.iter().map(|k| &**k).collect();
            seen.sort_unstable();
            seen.windows(2).all(|w| w[0] != w[1])
        };
        if simple {
            return (keys.to_vec(), None);
        }
        // insertion order of distinct keys
        let mut distinct: Vec<Box<[u8]>> = Vec::new();
        for k in keys {
            if !distinct.iter().any(|d| d == k) {
                distinct.push(k.clone());
            }
        }
        let mut idx: Vec<(u64, Box<[u8]>)> = Vec::new();
        let mut rest: Vec<Box<[u8]>> = Vec::new();
        for k in distinct {
            match array_index(&k) {
                Some(n) => idx.push((n, k)),
                None => rest.push(k),
            }
        }
        idx.sort_by_key(|e| e.0);
        let ordered: Vec<Box<[u8]>> = idx.into_iter().map(|e| e.1).chain(rest).collect();
        let slots = keys
            .iter()
            .map(|k| ordered.iter().position(|o| o == k).unwrap() as u32)
            .collect();
        (ordered, Some(slots))
    }
    fn intern(&mut self, keys: Vec<Box<[u8]>>) -> u32 {
        let keys = keys.into_boxed_slice();
        if let Some(&id) = self.ids.get(&keys) {
            return id;
        }
        let id = self.list.len() as u32;
        self.list.push(keys.clone());
        self.ids.insert(keys, id);
        id
    }
    fn lookup(&self, keys: Vec<Box<[u8]>>) -> Option<u32> {
        self.ids.get(&keys.into_boxed_slice()).copied()
    }
}

/// where the decoder takes object shapes from: interned while ingesting, looked up (sealed) at
/// query time (a shape not seen at ingest is an error there)
pub enum ShapeSink<'a> {
    Intern(&'a mut Shapes),
    Lookup(&'a Shapes),
}

impl ShapeSink<'_> {
    fn cached(&self, i: usize) -> Option<Layout> {
        let s = match self {
            ShapeSink::Intern(s) => &**s,
            ShapeSink::Lookup(s) => s,
        };
        s.shared.get(i).and_then(|l| l.clone())
    }
    fn layout(&mut self, keys: &[Box<[u8]>], shared: Option<usize>) -> R<Layout> {
        let (ordered, slots) = Shapes::order(keys);
        let len = ordered.len();
        let shape = match self {
            ShapeSink::Intern(s) => s.intern(ordered),
            ShapeSink::Lookup(s) => match s.lookup(ordered) {
                Some(id) => id,
                None => return err("an object shape the store does not have"),
            },
        };
        let l = Layout {
            shape,
            slots: slots.map(|s| s.into_boxed_slice()),
            len,
        };
        if let (Some(i), ShapeSink::Intern(s)) = (shared, self) {
            if s.shared.len() <= i {
                s.shared.resize(i + 1, None);
            }
            s.shared[i] = Some(l.clone());
        }
        Ok(l)
    }
}

/// the structure a node record uses: a shared one (by index) or one it defines itself
pub enum Top {
    Shared(usize),
    Local(Vec<Box<[u8]>>),
}

pub struct Decoder<'a, 's> {
    b: &'a [u8],
    pub p: usize,
    st: &'a Structures,
    local: HashMap<i32, Struct>,
    shapes: ShapeSink<'s>,
    /// an unrenderable value was read since the last reset
    pub unrend: bool,
    /// structured-clone references of this record: id → the target's encoding (None: still being
    /// read – a pointer to it is a cycle)
    refs: HashMap<u32, Option<Vec<u8>>>,
    /// how deep `value` is nested now (see MAX_DEPTH)
    depth: u32,
}

/// The deepest nesting of values a node may have. The shadow stack in linear memory has no guard
/// page: unbounded recursion (here, and in rendering the stored value) would write past it into
/// the shared heap instead of trapping. A deeper node is a decode error (the store is not built,
/// the page queries run in JS). A level takes under 100 bytes of a thread's 1 MiB stack, in decoding
/// and in rendering (frames of the release build): 1000 levels stay far below it.
pub const MAX_DEPTH: u32 = 1000;

#[inline]
fn be(b: &[u8], p: usize, n: usize) -> R<u64> {
    let s = match b.get(p..p + n) {
        Some(s) => s,
        None => return err("unexpected end of the record"),
    };
    let mut v = 0u64;
    for &x in s {
        v = (v << 8) | x as u64;
    }
    Ok(v)
}

/// the id of a structured-clone id/pointer ext (`getUint32(position - 4)`: its last 4 bytes)
fn ref_id(payload: &[u8]) -> u32 {
    let n = payload.len();
    if n < 4 {
        return u32::MAX;
    }
    u32::from_be_bytes(payload[n - 4..].try_into().unwrap())
}

/// the time value of msgpackr's Date ext (`new Date(x)`: NaN when invalid)
pub fn date_ms(d: &[u8]) -> f64 {
    let b = |i: usize| d[i] as f64;
    let i = |i: usize| d[i] as i32;
    let v = match d.len() {
        4 => (b(0) * 16777216.0 + ((i(1) << 16) + (i(2) << 8) + i(3)) as f64) * 1000.0,
        8 => {
            (((i(0) << 22) + (i(1) << 14) + (i(2) << 6) + (i(3) >> 2)) as f64) / 1000000.0
                + (((i(3) & 3) as f64) * 4294967296.0
                    + b(4) * 16777216.0
                    + ((i(5) << 16) + (i(6) << 8) + i(7)) as f64)
                    * 1000.0
        }
        12 => {
            // ((data[0] << 24) is an int32 in JS: it wraps)
            let nanos = (i(0).wrapping_shl(24) as f64) + ((i(1) << 16) + (i(2) << 8) + i(3)) as f64;
            nanos / 1000000.0
                + ((if d[4] & 0x80 != 0 {
                    -281474976710656.0
                } else {
                    0.0
                }) + b(6) * 1099511627776.0
                    + b(7) * 4294967296.0
                    + b(8) * 16777216.0
                    + ((i(9) << 16) + (i(10) << 8) + i(11)) as f64)
                    * 1000.0
        }
        _ => f64::NAN,
    };
    // TimeClip
    if !v.is_finite() || v.abs() > 8.64e15 {
        f64::NAN
    } else {
        v.trunc() + 0.0
    }
}

impl<'a, 's> Decoder<'a, 's> {
    pub fn new(b: &'a [u8], st: &'a Structures, shapes: ShapeSink<'s>) -> Self {
        Decoder {
            b,
            p: 0,
            st,
            local: HashMap::new(),
            shapes,
            unrend: false,
            refs: HashMap::new(),
            depth: 0,
        }
    }

    /// starts a node record at `p` (record definitions are scoped to one record)
    pub fn reset(&mut self, b: &'a [u8]) {
        self.b = b;
        self.p = 0;
        self.local.clear();
        self.unrend = false;
        self.refs.clear();
        self.depth = 0;
    }

    #[inline]
    fn byte(&mut self) -> R<u8> {
        match self.b.get(self.p) {
            Some(&x) => {
                self.p += 1;
                Ok(x)
            }
            None => err("unexpected end of the record"),
        }
    }

    fn take(&mut self, n: usize) -> R<&'a [u8]> {
        match self.b.get(self.p..self.p + n) {
            Some(s) => {
                self.p += n;
                Ok(s)
            }
            None => err("unexpected end of the record"),
        }
    }

    fn get_struct(&self, id: i32) -> Option<&Struct> {
        if let Some(s) = self.local.get(&id) {
            return Some(s);
        }
        if id >= 0 {
            return self.st.shared.get(id as usize).filter(|s| !s.hole);
        }
        None
    }

    /// resolves the record reference token `t` (0x40..0x7f): the structure id
    fn struct_ref(&mut self, t: u8) -> R<i32> {
        let low = (t & 0x3f) as i32;
        let high = match self.get_struct(low) {
            Some(s) => s.high,
            None => return err(format!("record id {low} is not defined")),
        };
        if high == Some(0) {
            let hb = self.byte()? as i32;
            if hb == 0 {
                return Ok(low);
            }
            let id = if low < 32 {
                -(low + (hb << 5))
            } else {
                low + (hb << 5)
            };
            if self.get_struct(id).is_none() {
                return err(format!("record id {id} is not defined"));
            }
            return Ok(id);
        }
        Ok(low)
    }

    /// reads the keys array of a record definition (`asSafeString` of each)
    fn def_keys(&mut self) -> R<Vec<Box<[u8]>>> {
        let t = self.byte()?;
        let n = match t {
            0x90..=0x9f => (t & 15) as usize,
            0xdc => {
                let n = be(self.b, self.p, 2)? as usize;
                self.p += 2;
                n
            }
            0xdd => {
                let n = be(self.b, self.p, 4)? as usize;
                self.p += 4;
                n
            }
            _ => return err("a record definition without a key array"),
        };
        let mut keys = Vec::with_capacity(n.min(1024));
        for _ in 0..n {
            let mut tmp = Vec::new();
            self.value(Some(&mut tmp))?;
            let mut q = 0;
            let k: Box<[u8]> = match val::read(&tmp, &mut q) {
                val::V::Str(s) => proto_safe(s),
                val::V::Num(x) => {
                    let mut o = Vec::new();
                    crate::json::number_to_string(x, &mut o);
                    o.into_boxed_slice()
                }
                val::V::Bool(b) => (if b { &b"true"[..] } else { &b"false"[..] }).into(),
                _ => return err("a record key that is not a string"),
            };
            keys.push(k);
        }
        Ok(keys)
    }

    /// defines a record structure inline (after `d4 72` / `d5 72`): its id
    fn define(&mut self, two_byte: bool) -> R<i32> {
        let low = (self.byte()? & 0x3f) as i32;
        let (id, high) = if two_byte {
            let hb = self.byte()?;
            let h = hb as i32;
            (
                if low < 32 {
                    -((h << 5) + low)
                } else {
                    (h << 5) + low
                },
                Some(hb),
            )
        } else {
            (low, None)
        };
        let keys = self.def_keys()?;
        self.local.insert(
            id,
            Struct {
                keys,
                high,
                hole: false,
            },
        );
        Ok(id)
    }

    /// The top-level node record: its structure (the caller reads its values with `value`).
    pub fn node(&mut self) -> R<(Top, usize)> {
        let t = self.byte()?;
        let id = match t {
            0x40..=0x7f => self.struct_ref(t)?,
            0xd4 if self.b.get(self.p) == Some(&0x72) => {
                self.p += 1;
                self.define(false)?
            }
            0xd5 if self.b.get(self.p) == Some(&0x72) => {
                self.p += 1;
                self.define(true)?
            }
            _ => return err("a node that is not a record"),
        };
        if let Some(s) = self.local.get(&id) {
            return Ok((Top::Local(s.keys.clone()), s.keys.len()));
        }
        let n = self.st.shared[id as usize].keys.len();
        Ok((Top::Shared(id as usize), n))
    }

    /// the keys of a node's structure
    pub fn top_keys<'k>(&'k self, top: &'k Top) -> &'k [Box<[u8]>] {
        match top {
            Top::Shared(i) => &self.st.shared[*i].keys,
            Top::Local(k) => k,
        }
    }

    fn mark_unrend(&mut self, out: Option<&mut Vec<u8>>) {
        self.unrend = true;
        if let Some(o) = out {
            o.extend_from_slice(&val::UNREND);
        }
    }

    /// reads one record of structure `id` (the values) as an object
    fn record(&mut self, id: i32, out: Option<&mut Vec<u8>>) -> R<()> {
        let local = self.local.contains_key(&id);
        let n = self.get_struct(id).unwrap().keys.len();
        let Some(out) = out else {
            for _ in 0..n {
                self.value(None)?;
            }
            return Ok(());
        };
        let cached = if local {
            None
        } else {
            self.shapes.cached(id as usize)
        };
        let l = match cached {
            Some(l) => l,
            None => {
                let keys = self.get_struct(id).unwrap().keys.clone();
                self.shapes.layout(&keys, (!local).then_some(id as usize))?
            }
        };
        val::write_obj(l.shape, out);
        match &l.slots {
            None => {
                for _ in 0..n {
                    self.value(Some(out))?;
                }
            }
            Some(slots) => {
                let mut vals: Vec<Option<Vec<u8>>> = vec![None; l.len];
                for &slot in slots.iter() {
                    let mut v = Vec::new();
                    self.value(Some(&mut v))?;
                    vals[slot as usize] = Some(v);
                }
                for v in vals {
                    out.extend_from_slice(&v.unwrap_or_else(|| val::UNDEF.to_vec()));
                }
            }
        }
        Ok(())
    }

    fn items(&mut self, n: usize, mut out: Option<&mut Vec<u8>>) -> R<()> {
        if n > self.b.len() - self.p {
            return err("an array longer than the record");
        }
        if let Some(o) = out.as_deref_mut() {
            val::write_arr(n, o);
        }
        for _ in 0..n {
            self.value(out.as_deref_mut())?;
        }
        Ok(())
    }

    fn string(&mut self, n: usize, out: Option<&mut Vec<u8>>) -> R<()> {
        let s = self.take(n)?;
        if let Some(o) = out {
            match core::str::from_utf8(s) {
                Ok(_) => val::write_str(s, o),
                Err(_) => val::write_str(String::from_utf8_lossy(s).as_bytes(), o),
            }
        }
        Ok(())
    }

    /// an ext value (`readExt` / fixext): `payload` read already
    fn ext(&mut self, ty: u8, payload: &'a [u8], mut out: Option<&mut Vec<u8>>) -> R<()> {
        match ty {
            0xff => {
                let ms = date_ms(payload);
                if ms.is_nan() {
                    self.mark_unrend(out);
                } else if let Some(o) = out {
                    val::write_date(ms, o);
                }
                Ok(())
            }
            0x00 => {
                if let Some(o) = out {
                    o.extend_from_slice(&val::UNDEF);
                }
                Ok(())
            }
            // a structured-clone id: the value that follows is its target (a plain value when no
            // pointer inside it refers back to it: msgpackr returns the value itself then)
            0x69 => {
                let id = ref_id(payload);
                self.refs.insert(id, None);
                let mut v = Vec::new();
                self.value(Some(&mut v))?;
                if let Some(o) = out {
                    o.extend_from_slice(&v);
                }
                self.refs.insert(id, Some(v));
                Ok(())
            }
            // a structured-clone pointer: the same value again (a cycle: unrenderable)
            0x70 => {
                match self.refs.get(&ref_id(payload)) {
                    Some(Some(v)) => {
                        let v = v.clone();
                        if let Some(o) = out {
                            o.extend_from_slice(&v);
                        }
                    }
                    _ => self.mark_unrend(out),
                }
                Ok(())
            }
            // Error, Set, RegExp: the value that follows is read too
            0x65 | 0x73 | 0x78 => {
                self.value(None)?;
                self.mark_unrend(out.as_deref_mut());
                Ok(())
            }
            // BigInt, typed arrays
            0x42 | 0x74 => {
                self.mark_unrend(out);
                Ok(())
            }
            _ => err(format!("unknown extension {ty}")),
        }
    }

    /// Reads one value, re-encoded into `out` (None: skipped – record definitions still count).
    pub fn value(&mut self, out: Option<&mut Vec<u8>>) -> R<()> {
        if self.depth >= MAX_DEPTH {
            return err(format!("a value nested deeper than {MAX_DEPTH} levels"));
        }
        self.depth += 1;
        let r = self.value_at(out);
        self.depth -= 1;
        r
    }

    fn value_at(&mut self, mut out: Option<&mut Vec<u8>>) -> R<()> {
        let t = self.byte()?;
        match t {
            0x00..=0x3f => {
                if let Some(o) = out {
                    val::write_int(t as i64, o);
                }
            }
            0x40..=0x7f => {
                let id = self.struct_ref(t)?;
                self.record(id, out)?;
            }
            0x80..=0x8f => self.map((t & 15) as usize, out)?,
            0x90..=0x9f => self.items((t & 15) as usize, out)?,
            0xa0..=0xbf => self.string((t & 31) as usize, out)?,
            0xc0 => {
                if let Some(o) = out {
                    o.push(0xc0);
                }
            }
            0xc1 => self.mark_unrend(out),
            0xc2 | 0xc3 => {
                if let Some(o) = out {
                    o.push(t);
                }
            }
            0xc4..=0xc6 => {
                let w = [1, 2, 4][(t - 0xc4) as usize];
                let n = be(self.b, self.p, w)? as usize;
                self.p += w;
                self.take(n)?;
                self.mark_unrend(out);
            }
            0xc7..=0xc9 => {
                let w = [1, 2, 4][(t - 0xc7) as usize];
                let n = be(self.b, self.p, w)? as usize;
                self.p += w;
                let ty = self.byte()?;
                let payload = self.take(n)?;
                self.ext(ty, payload, out)?;
            }
            0xca => {
                let v = f32::from_bits(be(self.b, self.p, 4)? as u32) as f64;
                self.p += 4;
                if let Some(o) = out {
                    val::write_num(v, o);
                }
            }
            0xcb => {
                let v = f64::from_bits(be(self.b, self.p, 8)?);
                self.p += 8;
                if let Some(o) = out {
                    val::write_num(v, o);
                }
            }
            0xcc..=0xce => {
                let w = [1, 2, 4][(t - 0xcc) as usize];
                let v = be(self.b, self.p, w)?;
                self.p += w;
                if let Some(o) = out {
                    val::write_int(v as i64, o);
                }
            }
            0xd0..=0xd2 => {
                let w = [1, 2, 4][(t - 0xd0) as usize];
                let v = be(self.b, self.p, w)?;
                self.p += w;
                let v = match w {
                    1 => v as u8 as i8 as i64,
                    2 => v as u16 as i16 as i64,
                    _ => v as u32 as i32 as i64,
                };
                if let Some(o) = out {
                    val::write_int(v, o);
                }
            }
            // 64-bit integers: BigInts
            0xcf | 0xd3 => {
                self.take(8)?;
                self.mark_unrend(out);
            }
            0xd4 => {
                let ty = self.byte()?;
                if ty == 0x72 {
                    let id = self.define(false)?;
                    return self.record_def_read(id, out);
                }
                let payload = self.take(1)?;
                self.ext(ty, payload, out)?;
            }
            0xd5 => {
                if self.b.get(self.p) == Some(&0x72) {
                    self.p += 1;
                    let id = self.define(true)?;
                    return self.record_def_read(id, out);
                }
                let ty = self.byte()?;
                let payload = self.take(2)?;
                self.ext(ty, payload, out)?;
            }
            0xd6..=0xd8 => {
                let n = [4, 8, 16][(t - 0xd6) as usize];
                let ty = self.byte()?;
                let payload = self.take(n)?;
                self.ext(ty, payload, out)?;
            }
            0xd9 => {
                let n = self.byte()? as usize;
                self.string(n, out)?;
            }
            0xda | 0xdb => {
                let w = if t == 0xda { 2 } else { 4 };
                let n = be(self.b, self.p, w)? as usize;
                self.p += w;
                self.string(n, out)?;
            }
            0xdc | 0xdd => {
                let w = if t == 0xdc { 2 } else { 4 };
                let n = be(self.b, self.p, w)? as usize;
                self.p += w;
                self.items(n, out.as_deref_mut())?;
            }
            0xde | 0xdf => {
                let w = if t == 0xde { 2 } else { 4 };
                let n = be(self.b, self.p, w)? as usize;
                self.p += w;
                self.map(n, out)?;
            }
            0xe0..=0xff => {
                if let Some(o) = out {
                    val::write_int((t as i8) as i64, o);
                }
            }
        }
        Ok(())
    }

    /// the record read right after its definition (no high byte)
    fn record_def_read(&mut self, id: i32, out: Option<&mut Vec<u8>>) -> R<()> {
        self.record(id, out)
    }

    /// a msgpack map: a JS `Map` (unrenderable)
    fn map(&mut self, n: usize, out: Option<&mut Vec<u8>>) -> R<()> {
        if n > (self.b.len() - self.p) / 2 {
            return err("a map longer than the record");
        }
        for _ in 0..2 * n {
            self.value(None)?;
        }
        self.mark_unrend(out);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dates() {
        // timestamp 32 (seconds)
        assert_eq!(date_ms(&[0, 0, 0, 1]), 1000.0);
        // invalid
        assert!(date_ms(&[0xff]).is_nan());
        // timestamp 64: 1 ms (4000000 << 2... the nanos are the top 30 bits)
        let nanos: u32 = 1_000_000;
        let w = nanos << 2;
        let d = [
            (w >> 24) as u8,
            (w >> 16) as u8,
            (w >> 8) as u8,
            w as u8,
            0,
            0,
            0,
            0,
        ];
        assert_eq!(date_ms(&d), 1.0);
    }

    #[test]
    fn depth_limit() {
        // (in a thread with a larger stack: the unoptimized test build's frames are much larger than
        // the release module's)
        std::thread::Builder::new()
            .stack_size(256 << 20)
            .spawn(|| {
                let st = Structures::default();
                let mut shapes = Shapes::default();
                // [[[…null…]]]: `n` nested one-element arrays
                let nested = |n: usize| {
                    let mut b = vec![0x91u8; n];
                    b.push(0xc0);
                    b
                };
                let ok = nested(MAX_DEPTH as usize - 1);
                let mut dec = Decoder::new(&ok, &st, ShapeSink::Intern(&mut shapes));
                let mut out = Vec::new();
                assert!(dec.value(Some(&mut out)).is_ok());
                assert_eq!(dec.p, ok.len());
                let deep = nested(MAX_DEPTH as usize);
                let mut dec = Decoder::new(&deep, &st, ShapeSink::Intern(&mut shapes));
                let e = dec.value(None).unwrap_err();
                assert!(e.0.contains("nested deeper"), "{}", e.0);
                // (the depth is per record)
                dec.reset(&ok);
                assert!(dec.value(None).is_ok());
            })
            .unwrap()
            .join()
            .unwrap();
    }

    #[test]
    fn index_keys() {
        assert_eq!(array_index(b"0"), Some(0));
        assert_eq!(array_index(b"01"), None);
        assert_eq!(array_index(b"4294967294"), Some(4294967294));
        assert_eq!(array_index(b"4294967295"), None);
        assert_eq!(array_index(b"a"), None);
        let keys: Vec<Box<[u8]>> = ["b", "2", "a", "1", "b"]
            .iter()
            .map(|k| k.as_bytes().into())
            .collect();
        let (o, s) = Shapes::order(&keys);
        let o: Vec<&[u8]> = o.iter().map(|k| &**k).collect();
        assert_eq!(o, vec![&b"1"[..], b"2", b"b", b"a"]);
        assert_eq!(s.unwrap(), vec![2, 1, 3, 0, 2]);
    }
}
