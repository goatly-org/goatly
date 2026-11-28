//! A minimal reader of plain msgpack (the msgpack spec only, no msgpackr records/structures):
//! the slim rows are packed by `new Packr({ useRecords: false, structuredClone: false,
//! moreTypes: false })` in the JS shim (packages/little-gatsby-wasm/src/columns.mjs).
//!
//! Everything that is not a JSON value is `Opaque`: ext types (msgpackr's Date = timestamp ext,
//! `undefined` = fixext1 type 0, Set/Map/typed-array extensions), bin (Buffers, Uint8Arrays) and
//! 64-bit integers (msgpackr writes BigInts as int64/uint64; plain numbers beyond 32 bits become
//! float64). Malformed input is `Opaque` too, never a panic.

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Val<'a> {
    Nil,
    Bool(bool),
    Num(f64),
    Str(&'a [u8]),
    /// `n` elements starting at byte `body` of the buffer
    Arr { n: u32, body: usize },
    /// `n` key/value pairs starting at byte `body`
    Map { n: u32, body: usize },
    Opaque,
}

#[inline]
fn be(b: &[u8], p: usize, n: usize) -> Option<u64> {
    let s = b.get(p..p + n)?;
    let mut v = 0u64;
    for &x in s {
        v = (v << 8) | x as u64;
    }
    Some(v)
}

/// Reads the value header at `p`: the value and the position after its header (for strings and
/// scalars: after the value; for arrays/maps: the first element).
pub fn head(b: &[u8], p: usize) -> Option<(Val<'_>, usize)> {
    let t = *b.get(p)?;
    let p1 = p + 1;
    let str_at = |len: usize, at: usize| -> Option<(Val<'_>, usize)> {
        Some((Val::Str(b.get(at..at + len)?), at + len))
    };
    Some(match t {
        0x00..=0x7f => (Val::Num(t as f64), p1),
        0x80..=0x8f => (Val::Map { n: (t & 0x0f) as u32, body: p1 }, p1),
        0x90..=0x9f => (Val::Arr { n: (t & 0x0f) as u32, body: p1 }, p1),
        0xa0..=0xbf => return str_at((t & 0x1f) as usize, p1),
        0xc0 => (Val::Nil, p1),
        0xc2 => (Val::Bool(false), p1),
        0xc3 => (Val::Bool(true), p1),
        0xca => (Val::Num(f32::from_bits(be(b, p1, 4)? as u32) as f64), p1 + 4),
        0xcb => (Val::Num(f64::from_bits(be(b, p1, 8)?)), p1 + 8),
        0xcc => (Val::Num(be(b, p1, 1)? as f64), p1 + 1),
        0xcd => (Val::Num(be(b, p1, 2)? as f64), p1 + 2),
        0xce => (Val::Num(be(b, p1, 4)? as f64), p1 + 4),
        0xd0 => (Val::Num(be(b, p1, 1)? as u8 as i8 as f64), p1 + 1),
        0xd1 => (Val::Num(be(b, p1, 2)? as u16 as i16 as f64), p1 + 2),
        0xd2 => (Val::Num(be(b, p1, 4)? as u32 as i32 as f64), p1 + 4),
        // (64-bit integers: BigInt in msgpackr)
        0xcf | 0xd3 => {
            be(b, p1, 8)?;
            (Val::Opaque, p1 + 8)
        }
        0xd9 => return str_at(be(b, p1, 1)? as usize, p1 + 1),
        0xda => return str_at(be(b, p1, 2)? as usize, p1 + 2),
        0xdb => return str_at(be(b, p1, 4)? as usize, p1 + 4),
        0xdc => (Val::Arr { n: be(b, p1, 2)? as u32, body: p1 + 2 }, p1 + 2),
        0xdd => (Val::Arr { n: be(b, p1, 4)? as u32, body: p1 + 4 }, p1 + 4),
        0xde => (Val::Map { n: be(b, p1, 2)? as u32, body: p1 + 2 }, p1 + 2),
        0xdf => (Val::Map { n: be(b, p1, 4)? as u32, body: p1 + 4 }, p1 + 4),
        // bin 8/16/32
        0xc4 => (Val::Opaque, p1 + 1 + be(b, p1, 1)? as usize),
        0xc5 => (Val::Opaque, p1 + 2 + be(b, p1, 2)? as usize),
        0xc6 => (Val::Opaque, p1 + 4 + be(b, p1, 4)? as usize),
        // ext 8/16/32 (len, type, data)
        0xc7 => (Val::Opaque, p1 + 2 + be(b, p1, 1)? as usize),
        0xc8 => (Val::Opaque, p1 + 3 + be(b, p1, 2)? as usize),
        0xc9 => (Val::Opaque, p1 + 5 + be(b, p1, 4)? as usize),
        // fixext 1/2/4/8/16 (type, data)
        0xd4 => (Val::Opaque, p1 + 2),
        0xd5 => (Val::Opaque, p1 + 3),
        0xd6 => (Val::Opaque, p1 + 5),
        0xd7 => (Val::Opaque, p1 + 9),
        0xd8 => (Val::Opaque, p1 + 17),
        0xe0..=0xff => (Val::Num(t as i8 as f64), p1),
        // 0xc1 (never used)
        _ => return None,
    })
}

/// The position after the whole value at `p` (containers included).
pub fn skip(b: &[u8], p: usize) -> Option<usize> {
    let (v, mut q) = head(b, p)?;
    match v {
        Val::Arr { n, .. } => {
            for _ in 0..n {
                q = skip(b, q)?;
            }
        }
        Val::Map { n, .. } => {
            for _ in 0..(n as usize) * 2 {
                q = skip(b, q)?;
            }
        }
        _ => {}
    }
    if q > b.len() {
        return None;
    }
    Some(q)
}

/// The value of `key` in the map whose entries start at `body` (none: missing).
pub fn map_get<'a>(b: &'a [u8], n: u32, body: usize, key: &[u8]) -> Option<Option<(Val<'a>, usize)>> {
    let mut p = body;
    for _ in 0..n {
        let (k, q) = head(b, p)?;
        let (v, vq) = head(b, q)?;
        if let Val::Str(s) = k {
            if s == key {
                return Some(Some((v, vq)));
            }
        }
        let _ = (v, vq);
        p = skip(b, q)?;
    }
    Some(None)
}
