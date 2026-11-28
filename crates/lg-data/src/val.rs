//! The store's own value encoding (rows, cold values): msgpack-like, written only by `msgpackr.rs`
//! and read only by this crate, so it carries exactly the JS values a node can hold:
//!
//! | bytes | value |
//! |---|---|
//! | `00`-`7f`, `e0`-`ff` | fixint |
//! | `d0`/`d1`/`d2`/`d3` + i8/i16/i32/i64 LE | integer |
//! | `cb` + f64 LE | number (non-integer, -0, or one msgpackr wrote as a float) |
//! | `a0`-`bf`, `d9` u8, `da` u16 LE, `db` u32 LE + UTF-8 | string (well-formed) |
//! | `90`-`9f`, `dc` u16 LE, `dd` u32 LE + items | array |
//! | `c0` / `c2` / `c3` | null / false / true |
//! | `d4 00 00` | undefined (also: a key the object lacks) |
//! | `d4 01 00` | a cold value (read again from the data file) |
//! | `d4 02 00` | an unrenderable value (Set, Map, RegExp, BigInt, …): plans reading it are rejected |
//! | `d7 ff` + f64 LE | a valid Date (its time value in ms) |
//! | `c1` + u32 LE shape + values | a plain object: the keys are `shapes[shape]` (JS key order) |

pub const UNDEF: [u8; 3] = [0xd4, 0, 0];
pub const COLD: [u8; 3] = [0xd4, 1, 0];
pub const UNREND: [u8; 3] = [0xd4, 2, 0];

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum V<'a> {
    Nil,
    Undef,
    Cold,
    Unrend,
    Bool(bool),
    Num(f64),
    Str(&'a [u8]),
    Date(f64),
    /// an array of n items (the cursor is at the first one)
    Arr(u32),
    /// an object of shape id (the cursor is at its first value)
    Obj(u32),
}

impl V<'_> {
    /// null or undefined
    #[inline]
    pub fn is_nil(&self) -> bool {
        matches!(self, V::Nil | V::Undef)
    }
}

#[inline]
fn le(b: &[u8], p: usize, n: usize) -> u64 {
    let mut v = 0u64;
    for i in (0..n).rev() {
        v = (v << 8) | b[p + i] as u64;
    }
    v
}

/// Reads the value at `*p` and moves the cursor past it (past the header for arrays/objects).
#[inline]
pub fn read<'a>(b: &'a [u8], p: &mut usize) -> V<'a> {
    let t = b[*p];
    *p += 1;
    match t {
        0x00..=0x7f => V::Num(t as f64),
        0xe0..=0xff => V::Num((t as i8) as f64),
        0x90..=0x9f => V::Arr((t & 15) as u32),
        0xa0..=0xbf => str_at(b, p, (t & 31) as usize),
        0xc0 => V::Nil,
        0xc2 => V::Bool(false),
        0xc3 => V::Bool(true),
        0xcb => {
            let v = f64::from_bits(le(b, *p, 8));
            *p += 8;
            V::Num(v)
        }
        0xd0 => {
            let v = b[*p] as i8;
            *p += 1;
            V::Num(v as f64)
        }
        0xd1 => {
            let v = le(b, *p, 2) as u16 as i16;
            *p += 2;
            V::Num(v as f64)
        }
        0xd2 => {
            let v = le(b, *p, 4) as u32 as i32;
            *p += 4;
            V::Num(v as f64)
        }
        0xd3 => {
            let v = le(b, *p, 8) as i64;
            *p += 8;
            V::Num(v as f64)
        }
        0xd9 => {
            let n = b[*p] as usize;
            *p += 1;
            str_at(b, p, n)
        }
        0xda => {
            let n = le(b, *p, 2) as usize;
            *p += 2;
            str_at(b, p, n)
        }
        0xdb => {
            let n = le(b, *p, 4) as usize;
            *p += 4;
            str_at(b, p, n)
        }
        0xdc => {
            let n = le(b, *p, 2) as u32;
            *p += 2;
            V::Arr(n)
        }
        0xdd => {
            let n = le(b, *p, 4) as u32;
            *p += 4;
            V::Arr(n)
        }
        0xd4 => {
            let k = b[*p];
            *p += 2;
            match k {
                0 => V::Undef,
                1 => V::Cold,
                _ => V::Unrend,
            }
        }
        0xd7 => {
            // (d7 ff: a Date)
            let v = f64::from_bits(le(b, *p + 1, 8));
            *p += 9;
            V::Date(v)
        }
        0xc1 => {
            let s = le(b, *p, 4) as u32;
            *p += 4;
            V::Obj(s)
        }
        _ => V::Unrend,
    }
}

#[inline]
fn str_at<'a>(b: &'a [u8], p: &mut usize, n: usize) -> V<'a> {
    let s = &b[*p..*p + n];
    *p += n;
    V::Str(s)
}

/// Skips the value at `*p` (`shape_len(id)`: the number of values of an object shape).
pub fn skip(b: &[u8], p: &mut usize, shape_len: &dyn Fn(u32) -> usize) {
    let mut pending = 1usize;
    while pending > 0 {
        pending -= 1;
        match read(b, p) {
            V::Arr(n) => pending += n as usize,
            V::Obj(s) => pending += shape_len(s),
            _ => {}
        }
    }
}

// ---- writing ------------------------------------------------------------------------------------

pub fn write_num(x: f64, out: &mut Vec<u8>) {
    if x.fract() == 0.0 && x.abs() < 9.2e18 && !(x == 0.0 && x.is_sign_negative()) {
        write_int(x as i64, out)
    } else {
        out.push(0xcb);
        out.extend_from_slice(&x.to_bits().to_le_bytes());
    }
}

pub fn write_int(v: i64, out: &mut Vec<u8>) {
    if (0..=0x7f).contains(&v) {
        out.push(v as u8);
    } else if (-32..0).contains(&v) {
        out.push(v as i8 as u8);
    } else if (i8::MIN as i64..=i8::MAX as i64).contains(&v) {
        out.extend_from_slice(&[0xd0, v as i8 as u8]);
    } else if (i16::MIN as i64..=i16::MAX as i64).contains(&v) {
        out.push(0xd1);
        out.extend_from_slice(&(v as i16).to_le_bytes());
    } else if (i32::MIN as i64..=i32::MAX as i64).contains(&v) {
        out.push(0xd2);
        out.extend_from_slice(&(v as i32).to_le_bytes());
    } else {
        out.push(0xd3);
        out.extend_from_slice(&v.to_le_bytes());
    }
}

pub fn write_str(s: &[u8], out: &mut Vec<u8>) {
    let n = s.len();
    if n < 32 {
        out.push(0xa0 | n as u8);
    } else if n < 256 {
        out.extend_from_slice(&[0xd9, n as u8]);
    } else if n < 65536 {
        out.push(0xda);
        out.extend_from_slice(&(n as u16).to_le_bytes());
    } else {
        out.push(0xdb);
        out.extend_from_slice(&(n as u32).to_le_bytes());
    }
    out.extend_from_slice(s);
}

pub fn write_arr(n: usize, out: &mut Vec<u8>) {
    if n < 16 {
        out.push(0x90 | n as u8);
    } else if n < 65536 {
        out.push(0xdc);
        out.extend_from_slice(&(n as u16).to_le_bytes());
    } else {
        out.push(0xdd);
        out.extend_from_slice(&(n as u32).to_le_bytes());
    }
}

pub fn write_date(ms: f64, out: &mut Vec<u8>) {
    out.extend_from_slice(&[0xd7, 0xff]);
    out.extend_from_slice(&ms.to_bits().to_le_bytes());
}

pub fn write_obj(shape: u32, out: &mut Vec<u8>) {
    out.push(0xc1);
    out.extend_from_slice(&shape.to_le_bytes());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip() {
        let mut b = Vec::new();
        for x in [
            0.0,
            1.0,
            127.0,
            128.0,
            -1.0,
            -32.0,
            -33.0,
            -129.0,
            40000.0,
            -40000.0,
            3e9,
            1.5,
            -0.0,
            2f64.powi(60),
        ] {
            write_num(x, &mut b);
        }
        write_str(b"hi", &mut b);
        write_str(&[b'x'; 300], &mut b);
        write_arr(20, &mut b);
        write_date(1234.0, &mut b);
        write_obj(7, &mut b);
        b.extend_from_slice(&UNDEF);
        b.extend_from_slice(&COLD);
        let mut p = 0;
        for x in [
            0.0, 1.0, 127.0, 128.0, -1.0, -32.0, -33.0, -129.0, 40000.0, -40000.0, 3e9, 1.5,
        ] {
            assert_eq!(read(&b, &mut p), V::Num(x));
        }
        match read(&b, &mut p) {
            V::Num(z) => assert!(z == 0.0 && z.is_sign_negative()),
            v => panic!("{v:?}"),
        }
        assert_eq!(read(&b, &mut p), V::Num(2f64.powi(60)));
        assert_eq!(read(&b, &mut p), V::Str(b"hi"));
        assert_eq!(read(&b, &mut p), V::Str(&[b'x'; 300]));
        assert_eq!(read(&b, &mut p), V::Arr(20));
        assert_eq!(read(&b, &mut p), V::Date(1234.0));
        assert_eq!(read(&b, &mut p), V::Obj(7));
        assert_eq!(read(&b, &mut p), V::Undef);
        assert_eq!(read(&b, &mut p), V::Cold);
        assert_eq!(p, b.len());
    }
}
