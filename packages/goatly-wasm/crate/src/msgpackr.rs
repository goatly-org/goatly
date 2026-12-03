//! A reader of goatly's node encoding (msgpackr with `NODE_CODEC`: `structuredClone: true`,
//! `maxSharedStructures: 8160`, shared record structures stored with the nodes), decoding a node
//! record straight into engine values: the logfile store hands the engine its records' bytes, and
//! nothing is decoded in JS.
//!
//! As msgpackr's `unpack.js` reads it:
//! - records: `40`-`7f` refer to a structure by its low 6 bits; a structure at index 32..63 (and
//!   any record definition with a high byte) is a two-byte reference: the next byte is the high
//!   byte, `id = low + (high << 5)` (negative for `low < 32`). `d4 72 <id>` / `d5 72 <id> <high>`
//!   define a structure inline (scoped to one node record) and read one record of it. Objects get
//!   JS key order (array-index keys first, ascending; a repeated key keeps its first position and
//!   its last value); `__proto__` becomes `__proto_`.
//! - positive fixint `00`-`3f`, nil, bools, ints (64-bit ones are BigInts), `ca`/`cb` floats, the
//!   str widths (invalid UTF-8 read as U+FFFD), arrays, `d4 00 00` undefined, the Date ext `ff`.
//! - a structured-clone id (`69`) is its target's value; a pointer (`70`) to an earlier target is
//!   that value again.
//! - what only JS holds – Maps, Sets, Errors, RegExps, typed arrays, bin, big BigInts, invalid
//!   Dates, cyclic references – is `Unsupported`: that node is loaded through JS instead.

use crate::fx::Map;
use crate::gv::intern;
use crate::val::{Obj, Str, Val};
use std::rc::Rc;

#[derive(Debug)]
pub enum Error {
    /// a value only JS can hold: load the node through JS
    Unsupported,
    /// bytes msgpackr would not read either
    Bad,
}

type R<T> = Result<T, Error>;

/// (`_why` documents the call site; the reason is never read)
fn bad<T>(_why: &str) -> R<T> {
    Err(Error::Bad)
}

/// The deepest nesting of values a node may have (the stack has no guard page): deeper is
/// `Unsupported`, and JS loads the node.
pub const MAX_DEPTH: u32 = 1000;

/// a record structure: its keys, and its high byte (None: a one-byte reference)
#[derive(Clone, Debug)]
pub struct Struct {
    keys: Vec<Str>,
    high: Option<u8>,
    /// a hole of the shared list (no structure there)
    hole: bool,
}

/// how a structure's values make an object: its keys in JS order, and the slot of each value
#[derive(Debug)]
struct Layout {
    keys: Vec<Str>,
    /// None: the values in order (no array-index key, no key twice)
    slots: Option<Vec<usize>>,
}

/// the shared structures of a store, and the layouts computed of them
#[derive(Default)]
pub struct Structures {
    shared: Vec<Struct>,
    layouts: Vec<Option<Rc<Layout>>>,
}

fn proto_safe(k: &[u8]) -> Str {
    if k == b"__proto__" {
        intern(b"__proto_")
    } else {
        intern(k)
    }
}

/// a canonical array index ("0", "17", up to 2^32 - 2): JS objects order these keys first
fn array_index(k: &[u8]) -> Option<u64> {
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

fn layout(keys: &[Str]) -> Layout {
    let plain = keys.iter().all(|k| array_index(k).is_none())
        && keys.iter().enumerate().all(|(i, k)| !keys[..i].contains(k));
    if plain {
        return Layout {
            keys: keys.to_vec(),
            slots: None,
        };
    }
    // (JS order: array indexes ascending, then the other keys by their first assignment)
    let mut unique: Vec<Str> = Vec::new();
    for k in keys {
        if !unique.contains(k) {
            unique.push(k.clone());
        }
    }
    let mut ordered: Vec<Str> = unique
        .iter()
        .filter(|k| array_index(k).is_some())
        .cloned()
        .collect();
    ordered.sort_by_key(|k| array_index(k).unwrap());
    ordered.extend(unique.iter().filter(|k| array_index(k).is_none()).cloned());
    let slots = keys
        .iter()
        .map(|k| ordered.iter().position(|o| o == k).unwrap())
        .collect();
    Layout {
        keys: ordered,
        slots: Some(slots),
    }
}

impl Structures {
    /// from the store's structures (a list of key lists; anything else is a hole)
    pub fn set(&mut self, list: &Val) {
        self.shared.clear();
        self.layouts.clear();
        let items = match list {
            Val::List(l) => l.clone(),
            _ => return,
        };
        for (i, s) in items.iter().enumerate() {
            let (keys, hole) = match s {
                Val::List(keys) => (
                    keys.iter()
                        .map(|k| match k {
                            Val::Str(s) => proto_safe(s),
                            v => {
                                let mut out = Vec::new();
                                crate::jsv::to_string(v, &mut out);
                                proto_safe(&out)
                            }
                        })
                        .collect(),
                    false,
                ),
                _ => (Vec::new(), true),
            };
            self.shared.push(Struct {
                keys,
                high: if i >= 32 {
                    Some(((i - 32) >> 5) as u8)
                } else {
                    None
                },
                hole,
            });
        }
        self.layouts = vec![None; self.shared.len()];
    }

    fn shared_layout(&mut self, i: usize) -> Rc<Layout> {
        if let Some(Some(l)) = self.layouts.get(i) {
            return l.clone();
        }
        let l = Rc::new(layout(&self.shared[i].keys));
        if i < self.layouts.len() {
            self.layouts[i] = Some(l.clone());
        }
        l
    }
}

thread_local! {
    /// the structures of the datastore's encoded nodes (sent by JS with the first raw node after
    /// they changed)
    static SHARED: crate::NoDrop<std::cell::RefCell<Structures>> =
        crate::NoDrop::new(std::cell::RefCell::new(Structures::default()));
}

pub fn set_structures(list: &Val) {
    SHARED.with(|s| s.borrow_mut().set(list));
}

pub fn clear_structures() {
    SHARED.with(|s| *s.borrow_mut() = Structures::default());
    LAST.with(|l| l.borrow_mut().clear());
}

thread_local! {
    /// the structures of shared nodes, by the address of their encoding (`shared.rs`)
    static BLOBS: crate::NoDrop<std::cell::RefCell<crate::fx::Map<usize, Structures>>> =
        crate::NoDrop::new(std::cell::RefCell::new(crate::fx::Map::default()));
    /// the encoding (GV) of the structures last set, for a shared type loaded with them
    static LAST: crate::NoDrop<std::cell::RefCell<Vec<u8>>> =
        const { crate::NoDrop::new(std::cell::RefCell::new(Vec::new())) };
}

/// sets the structures from their encoding (GV) as JS sent them
pub fn set_structures_encoded(gv: &[u8]) -> Result<(), crate::gv::Bad> {
    let v = crate::gv::Reader::new(gv).val()?;
    set_structures(&v);
    LAST.with(|l| *l.borrow_mut() = gv.to_vec());
    Ok(())
}

/// the encoding of the structures last set (empty: none)
pub fn structures_encoded() -> Vec<u8> {
    LAST.with(|l| l.borrow().clone())
}

/// Forgets the structures of a shared table this thread let go of (its pages are reused).
pub fn forget_structures(structures: &[u8]) {
    let _ = BLOBS.try_with(|b| b.borrow_mut().remove(&(structures.as_ptr() as usize)));
}

/// a shared node's record, decoded with the structures it was published with
pub fn decode_shared(bytes: &[u8], structures: &'static [u8]) -> R<Val> {
    BLOBS.with(|b| {
        let mut b = b.borrow_mut();
        let st = b.entry(structures.as_ptr() as usize).or_insert_with(|| {
            let mut st = Structures::default();
            if let Ok(v) = crate::gv::Reader::new(structures).val() {
                st.set(&v);
            }
            st
        });
        Decoder::new(bytes, st).node(false)
    })
}

/// a node record (`slim`: top-level values over 1 KB left out)
pub fn decode_node(bytes: &[u8], slim: bool) -> R<Val> {
    SHARED.with(|s| Decoder::new(bytes, &mut s.borrow_mut()).node(slim))
}

#[inline]
fn be(b: &[u8], p: usize, n: usize) -> R<u64> {
    let s = match b.get(p..p + n) {
        Some(s) => s,
        None => return bad("unexpected end of the record"),
    };
    let mut v = 0u64;
    for &x in s {
        v = (v << 8) | x as u64;
    }
    Ok(v)
}

/// the id of a structured-clone id/pointer ext (its last 4 bytes)
fn ref_id(payload: &[u8]) -> u32 {
    let n = payload.len();
    if n < 4 {
        return u32::MAX;
    }
    u32::from_be_bytes([
        payload[n - 4],
        payload[n - 3],
        payload[n - 2],
        payload[n - 1],
    ])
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
    if !v.is_finite() || v.abs() > 8.64e15 {
        f64::NAN
    } else {
        v.trunc() + 0.0
    }
}

pub struct Decoder<'a> {
    b: &'a [u8],
    p: usize,
    st: &'a mut Structures,
    local: Map<i32, Struct>,
    /// layouts of the record's own structures (built once, on first use)
    local_layouts: Map<i32, Rc<Layout>>,
    refs: Map<u32, Option<Val>>,
    depth: u32,
}

impl<'a> Decoder<'a> {
    pub fn new(b: &'a [u8], st: &'a mut Structures) -> Self {
        Decoder {
            b,
            p: 0,
            st,
            local: Map::default(),
            local_layouts: Map::default(),
            refs: Map::default(),
            depth: 0,
        }
    }

    #[inline]
    fn byte(&mut self) -> R<u8> {
        match self.b.get(self.p) {
            Some(&x) => {
                self.p += 1;
                Ok(x)
            }
            None => bad("unexpected end of the record"),
        }
    }

    fn take(&mut self, n: usize) -> R<&'a [u8]> {
        match self.b.get(self.p..self.p + n) {
            Some(s) => {
                self.p += n;
                Ok(s)
            }
            None => bad("unexpected end of the record"),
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

    fn struct_ref(&mut self, t: u8) -> R<i32> {
        let low = (t & 0x3f) as i32;
        let high = match self.get_struct(low) {
            Some(s) => s.high,
            None => return bad("record id is not defined"),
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
                return bad("record id is not defined");
            }
            return Ok(id);
        }
        Ok(low)
    }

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
        let keys = match self.value()? {
            Val::List(l) => l
                .iter()
                .map(|k| match k {
                    Val::Str(s) => Ok(proto_safe(s)),
                    Val::Num(_) | Val::Bool(_) => {
                        let mut o = Vec::new();
                        crate::jsv::to_string(k, &mut o);
                        Ok(proto_safe(&o))
                    }
                    _ => bad("a record key that is not a string"),
                })
                .collect::<R<Vec<_>>>()?,
            _ => return bad("a record definition without a key array"),
        };
        self.local_layouts.remove(&id);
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

    /// the layout of a structure (shared ones are cached on the store's structures)
    fn layout_of(&mut self, id: i32) -> Rc<Layout> {
        if let Some(s) = self.local.get(&id) {
            return self
                .local_layouts
                .entry(id)
                .or_insert_with(|| Rc::new(layout(&s.keys)))
                .clone();
        }
        self.st.shared_layout(id as usize)
    }

    /// one record of structure `id`; `cold`: values larger than this many bytes become `Cold`
    /// (a node's top level, slim)
    fn record(&mut self, id: i32, cold: Option<usize>) -> R<Val> {
        let l = self.layout_of(id);
        let n = self.get_struct(id).map(|s| s.keys.len()).unwrap_or(0);
        let mut vals: Vec<Val> = match &l.slots {
            None => Vec::with_capacity(n),
            Some(_) => vec![Val::Undef; l.keys.len()],
        };
        for i in 0..n {
            let start = self.p;
            // (a long string of a slim node: skipped, not read)
            if let Some(limit) = cold {
                if let Some(len) = self.string_len() {
                    if len > limit {
                        let k = &l.keys[match &l.slots {
                            Some(s) => s[i],
                            None => i,
                        }];
                        if &k[..] != b"id" && &k[..] != b"internal" {
                            self.skip_string()?;
                            match &l.slots {
                                None => vals.push(Val::Cold),
                                Some(s) => vals[s[i]] = Val::Cold,
                            }
                            continue;
                        }
                    }
                }
            }
            let mut v = self.value()?;
            if let Some(limit) = cold {
                let k = &l.keys[match &l.slots {
                    Some(s) => s[i],
                    None => i,
                }];
                if self.p - start > limit && &k[..] != b"id" && &k[..] != b"internal" {
                    v = Val::Cold;
                }
            }
            match &l.slots {
                None => vals.push(v),
                Some(s) => vals[s[i]] = v,
            }
        }
        Ok(Val::Obj(Rc::new(Obj {
            keys: l.keys.clone(),
            vals,
        })))
    }

    /// a node record (`slim`: top-level values over 1 KB are left out, `Cold`)
    pub fn node(&mut self, slim: bool) -> R<Val> {
        let cold = slim.then_some(1024);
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
            _ => {
                // (not a record: a plain value, read whole)
                self.p -= 1;
                return self.value();
            }
        };
        self.depth = 1;
        self.record(id, cold)
    }

    /// the byte length of the string at the cursor, if there is one
    fn string_len(&self) -> Option<usize> {
        let t = *self.b.get(self.p)?;
        let at = self.p + 1;
        Some(match t {
            0xa0..=0xbf => (t & 31) as usize,
            0xd9 => *self.b.get(at)? as usize,
            0xda => be(self.b, at, 2).ok()? as usize,
            0xdb => be(self.b, at, 4).ok()? as usize,
            _ => return None,
        })
    }

    fn skip_string(&mut self) -> R<()> {
        let t = self.byte()?;
        let n = match t {
            0xa0..=0xbf => (t & 31) as usize,
            0xd9 => self.byte()? as usize,
            0xda | 0xdb => {
                let w = if t == 0xda { 2 } else { 4 };
                let n = be(self.b, self.p, w)? as usize;
                self.p += w;
                n
            }
            _ => return bad("not a string"),
        };
        self.take(n)?;
        Ok(())
    }

    fn items(&mut self, n: usize) -> R<Val> {
        if n > self.b.len() - self.p {
            return bad("an array longer than the record");
        }
        let mut v = Vec::with_capacity(n);
        for _ in 0..n {
            v.push(self.value()?);
        }
        Ok(Val::List(v.into()))
    }

    fn string(&mut self, n: usize) -> R<Val> {
        let s = self.take(n)?;
        Ok(match std::str::from_utf8(s) {
            Ok(_) => Val::Str(Rc::from(s)),
            Err(_) => Val::Str(Rc::from(String::from_utf8_lossy(s).as_bytes())),
        })
    }

    fn ext(&mut self, ty: u8, payload: &'a [u8]) -> R<Val> {
        match ty {
            0xff => {
                let ms = date_ms(payload);
                if ms.is_nan() {
                    Err(Error::Unsupported)
                } else {
                    Ok(Val::Date(ms))
                }
            }
            0x00 => Ok(Val::Undef),
            0x69 => {
                let id = ref_id(payload);
                self.refs.insert(id, None);
                let v = self.value()?;
                self.refs.insert(id, Some(v.clone()));
                Ok(v)
            }
            0x70 => match self.refs.get(&ref_id(payload)) {
                Some(Some(v)) => Ok(v.clone()),
                _ => Err(Error::Unsupported),
            },
            _ => Err(Error::Unsupported),
        }
    }

    fn bigint(&self, v: i128) -> Val {
        Val::BigInt(Rc::from(v.to_string().as_bytes()))
    }

    pub fn value(&mut self) -> R<Val> {
        if self.depth >= MAX_DEPTH {
            return Err(Error::Unsupported);
        }
        self.depth += 1;
        let r = self.value_at();
        self.depth -= 1;
        r
    }

    fn value_at(&mut self) -> R<Val> {
        let t = self.byte()?;
        Ok(match t {
            0x00..=0x3f => Val::Num(t as f64),
            0x40..=0x7f => {
                let id = self.struct_ref(t)?;
                self.record(id, None)?
            }
            0x80..=0x8f | 0xde | 0xdf => return Err(Error::Unsupported),
            0x90..=0x9f => self.items((t & 15) as usize)?,
            0xa0..=0xbf => self.string((t & 31) as usize)?,
            0xc0 => Val::Null,
            0xc2 => Val::Bool(false),
            0xc3 => Val::Bool(true),
            0xc1 | 0xc4..=0xc6 => return Err(Error::Unsupported),
            0xc7..=0xc9 => {
                let w = [1, 2, 4][(t - 0xc7) as usize];
                let n = be(self.b, self.p, w)? as usize;
                self.p += w;
                let ty = self.byte()?;
                let payload = self.take(n)?;
                self.ext(ty, payload)?
            }
            0xca => {
                let v = f32::from_bits(be(self.b, self.p, 4)? as u32) as f64;
                self.p += 4;
                Val::Num(v)
            }
            0xcb => {
                let v = f64::from_bits(be(self.b, self.p, 8)?);
                self.p += 8;
                Val::Num(v)
            }
            0xcc..=0xce => {
                let w = [1, 2, 4][(t - 0xcc) as usize];
                let v = be(self.b, self.p, w)?;
                self.p += w;
                Val::Num(v as f64)
            }
            0xcf => {
                let v = be(self.b, self.p, 8)?;
                self.p += 8;
                self.bigint(v as i128)
            }
            0xd0..=0xd2 => {
                let w = [1, 2, 4][(t - 0xd0) as usize];
                let v = be(self.b, self.p, w)?;
                self.p += w;
                Val::Num(match w {
                    1 => v as u8 as i8 as f64,
                    2 => v as u16 as i16 as f64,
                    _ => v as u32 as i32 as f64,
                })
            }
            0xd3 => {
                let v = be(self.b, self.p, 8)?;
                self.p += 8;
                self.bigint(v as i64 as i128)
            }
            0xd4 => {
                let ty = self.byte()?;
                if ty == 0x72 {
                    let id = self.define(false)?;
                    return self.record(id, None);
                }
                let payload = self.take(1)?;
                self.ext(ty, payload)?
            }
            0xd5 => {
                if self.b.get(self.p) == Some(&0x72) {
                    self.p += 1;
                    let id = self.define(true)?;
                    return self.record(id, None);
                }
                let ty = self.byte()?;
                let payload = self.take(2)?;
                self.ext(ty, payload)?
            }
            0xd6..=0xd8 => {
                let n = [4, 8, 16][(t - 0xd6) as usize];
                let ty = self.byte()?;
                let payload = self.take(n)?;
                self.ext(ty, payload)?
            }
            0xd9 => {
                let n = self.byte()? as usize;
                self.string(n)?
            }
            0xda | 0xdb => {
                let w = if t == 0xda { 2 } else { 4 };
                let n = be(self.b, self.p, w)? as usize;
                self.p += w;
                self.string(n)?
            }
            0xdc | 0xdd => {
                let w = if t == 0xdc { 2 } else { 4 };
                let n = be(self.b, self.p, w)? as usize;
                self.p += w;
                self.items(n)?
            }
            0xe0..=0xff => Val::Num((t as i8) as f64),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dates() {
        assert_eq!(date_ms(&[0, 0, 0, 1]), 1000.0);
        assert!(date_ms(&[0xff]).is_nan());
    }

    #[test]
    fn index_keys_first() {
        let keys: Vec<Str> = ["b", "2", "a", "1", "b"]
            .iter()
            .map(|k| intern(k.as_bytes()))
            .collect();
        let l = layout(&keys);
        let o: Vec<&[u8]> = l.keys.iter().map(|k| &**k).collect();
        assert_eq!(o, vec![&b"1"[..], b"2", b"b", b"a"]);
        assert_eq!(l.slots.unwrap(), vec![2, 1, 3, 0, 2]);
    }

    #[test]
    fn records_and_values() {
        // structure 0: ["id", "n"]; the record [40, "x", 5]
        let mut st = Structures::default();
        let list = Val::List(vec![Val::List(vec![Val::str(b"id"), Val::str(b"n")].into())].into());
        st.set(&list);
        let bytes = [0x40u8, 0xa1, b'x', 0x05];
        let v = Decoder::new(&bytes, &mut st).node(false).unwrap();
        match v {
            Val::Obj(o) => {
                assert_eq!(&o.keys[0][..], b"id");
                assert!(matches!(&o.vals[1], Val::Num(x) if *x == 5.0));
            }
            _ => panic!("not an object"),
        }
        // a Map is JS-only
        let map = [0x81u8, 0xa1, b'k', 0x01];
        assert!(matches!(
            Decoder::new(&map, &mut st).value(),
            Err(Error::Unsupported)
        ));
    }
}
