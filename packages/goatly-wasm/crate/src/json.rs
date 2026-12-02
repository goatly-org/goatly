//! JSON output with `JSON.stringify`'s exact bytes, and the JS value semantics the executor needs:
//! - `escape_str`: a string as `JSON.stringify` writes it (well-formed UTF-8 in, so no lone
//!   surrogates: those became U+FFFD when msgpackr encoded the node);
//! - `number_to_string`: `String(x)` / `Number#toString()` (copied from goatly-columns `js.rs`);
//! - `cmp_utf16`: JS string order (UTF-16 code units) on UTF-8 bytes (copied from goatly-columns).

use core::cmp::Ordering;

const HEX: &[u8; 16] = b"0123456789abcdef";

/// bytes that need an escape (or are the quote / backslash)
static NEEDS: [bool; 256] = {
    let mut t = [false; 256];
    let mut i = 0;
    while i < 0x20 {
        t[i] = true;
        i += 1;
    }
    t[b'"' as usize] = true;
    t[b'\\' as usize] = true;
    t
};

/// Appends `"s"` with JSON.stringify's escaping: `\"`, `\\`, `\b \f \n \r \t`, other controls as
/// `\u00xx` (lowercase hex), lone surrogates (WTF-8 `ED A0..BF xx`) as `\udxxx`; everything else
/// (also `/`, U+2028/9 and non-ASCII) raw.
pub fn escape_str(s: &[u8], out: &mut Vec<u8>) {
    out.reserve(s.len() + 2);
    out.push(b'"');
    let mut start = 0;
    let mut i = 0;
    while i < s.len() {
        // (8 bytes at a time while none needs an escape: no control, '"', '\\' or 0xED)
        while i + 8 <= s.len() {
            let w = u64::from_le_bytes([
                s[i],
                s[i + 1],
                s[i + 2],
                s[i + 3],
                s[i + 4],
                s[i + 5],
                s[i + 6],
                s[i + 7],
            ]);
            const ONES: u64 = 0x0101_0101_0101_0101;
            const HIGH: u64 = 0x8080_8080_8080_8080;
            let has_zero = |x: u64| x.wrapping_sub(ONES) & !x & HIGH;
            let control = w.wrapping_sub(ONES * 0x20) & !w & HIGH;
            let special = has_zero(w ^ (ONES * b'"' as u64))
                | has_zero(w ^ (ONES * b'\\' as u64))
                | has_zero(w ^ (ONES * 0xed));
            if control | special != 0 {
                break;
            }
            i += 8;
        }
        if i >= s.len() {
            break;
        }
        let b = s[i];
        if b == 0xed && i + 2 < s.len() && (0xa0..=0xbf).contains(&s[i + 1]) {
            out.extend_from_slice(&s[start..i]);
            let u = 0xd000u32 | ((s[i + 1] as u32 & 0x3f) << 6) | (s[i + 2] as u32 & 0x3f);
            out.extend_from_slice(b"\\u");
            for sh in [12, 8, 4, 0] {
                out.push(HEX[((u >> sh) & 15) as usize]);
            }
            i += 3;
            start = i;
            continue;
        }
        if !NEEDS[b as usize] {
            i += 1;
            continue;
        }
        out.extend_from_slice(&s[start..i]);
        match b {
            b'"' => out.extend_from_slice(b"\\\""),
            b'\\' => out.extend_from_slice(b"\\\\"),
            0x08 => out.extend_from_slice(b"\\b"),
            0x0c => out.extend_from_slice(b"\\f"),
            b'\n' => out.extend_from_slice(b"\\n"),
            b'\r' => out.extend_from_slice(b"\\r"),
            b'\t' => out.extend_from_slice(b"\\t"),
            _ => {
                out.extend_from_slice(b"\\u00");
                out.push(HEX[(b >> 4) as usize]);
                out.push(HEX[(b & 15) as usize]);
            }
        }
        i += 1;
        start = i;
    }
    out.extend_from_slice(&s[start..]);
    out.push(b'"');
}

/// Compares UTF-8 strings in UTF-16 code-unit order (JS `<`, `Array.prototype.sort()`). UTF-8
/// byte order is code point order, which differs from UTF-16 order only between a code point in
/// U+E000..=U+FFFF (lead byte 0xEE/0xEF) and a supplementary one (lead byte 0xF0..=0xF4).
#[inline]
pub fn cmp_utf16(a: &[u8], b: &[u8]) -> Ordering {
    let n = a.len().min(b.len());
    let mut i = 0;
    while i + 8 <= n {
        let x = u64::from_ne_bytes(a[i..i + 8].try_into().unwrap());
        let y = u64::from_ne_bytes(b[i..i + 8].try_into().unwrap());
        if x != y {
            break;
        }
        i += 8;
    }
    while i < n && a[i] == b[i] {
        i += 1;
    }
    if i == n {
        return a.len().cmp(&b.len());
    }
    let (x, y) = (a[i], b[i]);
    if (0xee..=0xef).contains(&x) && y >= 0xf0 {
        return Ordering::Greater;
    }
    if (0xee..=0xef).contains(&y) && x >= 0xf0 {
        return Ordering::Less;
    }
    x.cmp(&y)
}

/// Appends a non-negative or negative integer (|x| < 2^63) in decimal.
pub fn push_int(x: i64, out: &mut Vec<u8>) {
    let mut buf = [0u8; 20];
    let mut i = buf.len();
    let neg = x < 0;
    let mut u = x.unsigned_abs();
    loop {
        i -= 1;
        buf[i] = b'0' + (u % 10) as u8;
        u /= 10;
        if u == 0 {
            break;
        }
    }
    if neg {
        out.push(b'-');
    }
    out.extend_from_slice(&buf[i..]);
}

/// `String(x)` for a number (ECMA-262 Number::toString(x, 10)).
pub fn number_to_string(x: f64, out: &mut Vec<u8>) {
    if x.is_nan() {
        out.extend_from_slice(b"NaN");
        return;
    }
    if x == 0.0 {
        out.push(b'0');
        return;
    }
    if x.is_infinite() {
        if x < 0.0 {
            out.push(b'-');
        }
        out.extend_from_slice(b"Infinity");
        return;
    }
    // (integers below 2^53 print as integers: the common case, without the formatter)
    if x.fract() == 0.0 && x.abs() < 9007199254740992.0 {
        push_int(x as i64, out);
        return;
    }
    if x < 0.0 {
        out.push(b'-');
    }
    // the shortest round-trip digits: "d.ddde±x"
    let e = format!("{:e}", x.abs());
    let (mant, exp) = e.split_once('e').unwrap();
    let exp: i32 = exp.parse().unwrap();
    let digits: Vec<u8> = mant.bytes().filter(|c| c.is_ascii_digit()).collect();
    let k = digits.len() as i32;
    let n = exp + 1;
    if k <= n && n <= 21 {
        out.extend_from_slice(&digits);
        out.extend(core::iter::repeat(b'0').take((n - k) as usize));
    } else if 0 < n && n <= 21 {
        out.extend_from_slice(&digits[..n as usize]);
        out.push(b'.');
        out.extend_from_slice(&digits[n as usize..]);
    } else if -6 < n && n <= 0 {
        out.extend_from_slice(b"0.");
        out.extend(core::iter::repeat(b'0').take((-n) as usize));
        out.extend_from_slice(&digits);
    } else {
        out.push(digits[0]);
        if k > 1 {
            out.push(b'.');
            out.extend_from_slice(&digits[1..]);
        }
        out.push(b'e');
        out.push(if n - 1 >= 0 { b'+' } else { b'-' });
        out.extend_from_slice((n - 1).abs().to_string().as_bytes());
    }
}

/// `String(x)` as a JSON string (`"…"`): number strings need no escaping
pub fn number_string(x: f64, out: &mut Vec<u8>) {
    out.push(b'"');
    number_to_string(x, out);
    out.push(b'"');
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(x: f64) -> String {
        let mut v = Vec::new();
        number_to_string(x, &mut v);
        String::from_utf8(v).unwrap()
    }
    fn e(x: &str) -> String {
        let mut v = Vec::new();
        escape_str(x.as_bytes(), &mut v);
        String::from_utf8(v).unwrap()
    }

    #[test]
    fn number_strings() {
        assert_eq!(s(0.0), "0");
        assert_eq!(s(-0.0), "0");
        assert_eq!(s(1.0), "1");
        assert_eq!(s(-1.5), "-1.5");
        assert_eq!(s(-17.0), "-17");
        assert_eq!(s(123456789.0), "123456789");
        assert_eq!(s(1e21), "1e+21");
        assert_eq!(s(1e20), "100000000000000000000");
        assert_eq!(s(9007199254740992.0), "9007199254740992");
        assert_eq!(s(1.5e-7), "1.5e-7");
        assert_eq!(s(0.000001), "0.000001");
        assert_eq!(s(0.1 + 0.2), "0.30000000000000004");
        assert_eq!(s(f64::NAN), "NaN");
        assert_eq!(s(f64::NEG_INFINITY), "-Infinity");
        assert_eq!(s(2.5e300), "2.5e+300");
    }

    #[test]
    fn escaping() {
        assert_eq!(e("a\"b\\c"), r#""a\"b\\c""#);
        assert_eq!(e("\u{8}\u{c}\n\r\t"), r#""\b\f\n\r\t""#);
        assert_eq!(e("\u{1}\u{1f}"), r#""\u0001\u001f""#);
        assert_eq!(
            e("/\u{2028}\u{2029}é😀\u{7f}"),
            "\"/\u{2028}\u{2029}é😀\u{7f}\""
        );
    }

    #[test]
    fn long_strings() {
        let s = "abcdefghijklmnopqrstuvwxyz \"quoted\" tab\t é 😀 back\\slash \u{1}end";
        let mut expected = String::from("\"");
        for c in s.chars() {
            match c {
                '"' => expected.push_str("\\\""),
                '\\' => expected.push_str("\\\\"),
                '\t' => expected.push_str("\\t"),
                '\u{1}' => expected.push_str("\\u0001"),
                c => expected.push(c),
            }
        }
        expected.push('"');
        assert_eq!(e(s), expected);
        assert_eq!(e(&"x".repeat(100)), format!("\"{}\"", "x".repeat(100)));
    }

    #[test]
    fn lone_surrogates() {
        let mut v = Vec::new();
        escape_str(&[b'a', 0xed, 0xa0, 0x80, b'b'], &mut v);
        assert_eq!(v, br#""a\ud800b""#);
    }

    #[test]
    fn utf16_order() {
        let e000 = "\u{e000}".as_bytes();
        let astral = "\u{1f600}".as_bytes();
        assert_eq!(cmp_utf16(e000, astral), Ordering::Greater);
        assert_eq!(cmp_utf16(b"abc", b"abd"), Ordering::Less);
        assert_eq!(cmp_utf16(b"ab", b"abc"), Ordering::Less);
    }
}
