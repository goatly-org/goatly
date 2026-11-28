//! JavaScript value semantics the kernels need, on UTF-8 bytes:
//! - `cmp_utf16`: the order of JS string comparison (`<`, `>`, `Array.prototype.sort()`), i.e.
//!   UTF-16 code units;
//! - `number_to_string`: `String(x)` of a number (Number::toString, radix 10);
//! - `string_to_number`: `Number(s)` of a string (StringToNumber).

use core::cmp::Ordering;

/// Compares UTF-8 strings in UTF-16 code-unit order. UTF-8 byte order is code point order, which
/// differs from UTF-16 order only between a code point in U+E000..=U+FFFF (lead byte 0xEE/0xEF)
/// and a supplementary one (lead byte 0xF0..=0xF4, a surrogate pair 0xD800.. in UTF-16). The first
/// differing byte decides: when it is a continuation byte, both code points share their lead byte
/// (same class), so byte order holds.
#[inline]
pub fn cmp_utf16(a: &[u8], b: &[u8]) -> Ordering {
    let n = a.len().min(b.len());
    let mut i = 0;
    // (8 bytes at a time to the first difference)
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

/// StrWhiteSpaceChar: WhiteSpace and LineTerminator code points.
fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\u{9}' | '\u{a}' | '\u{b}' | '\u{c}' | '\u{d}' | ' ' | '\u{a0}' | '\u{1680}'
            | '\u{2000}'..='\u{200a}'
            | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'
    )
}

/// `Number(s)` for a string (ECMA-262 StringToNumber).
pub fn string_to_number(bytes: &[u8]) -> f64 {
    let Ok(s) = core::str::from_utf8(bytes) else { return f64::NAN };
    let s = s.trim_matches(is_js_space);
    if s.is_empty() {
        return 0.0;
    }
    let b = s.as_bytes();
    // NonDecimalIntegerLiteral (no sign)
    if b.len() > 2 && b[0] == b'0' {
        let radix = match b[1] {
            b'x' | b'X' => 16,
            b'o' | b'O' => 8,
            b'b' | b'B' => 2,
            _ => 0,
        };
        if radix != 0 {
            let mut v = 0f64;
            let mut exact: u128 = 0;
            let mut fits = true;
            for &c in &b[2..] {
                let d = match (c as char).to_digit(radix) {
                    Some(d) => d,
                    None => return f64::NAN,
                };
                if fits {
                    match exact.checked_mul(radix as u128).and_then(|x| x.checked_add(d as u128)) {
                        Some(x) => exact = x,
                        None => fits = false,
                    }
                }
                v = v * radix as f64 + d as f64;
            }
            // (u128 -> f64 rounds to nearest; longer literals are approximated)
            return if fits { exact as f64 } else { v };
        }
    }
    // StrDecimalLiteral: [+-] (Infinity | digits [. digits] [e[+-]digits] | . digits [exp])
    let (sign, body) = match b[0] {
        b'+' => (1.0, &s[1..]),
        b'-' => (-1.0, &s[1..]),
        _ => (1.0, s),
    };
    if body == "Infinity" {
        return sign * f64::INFINITY;
    }
    let bb = body.as_bytes();
    let mut i = 0;
    let int_start = i;
    while i < bb.len() && bb[i].is_ascii_digit() {
        i += 1;
    }
    let int_digits = i - int_start;
    let mut frac_digits = 0;
    if i < bb.len() && bb[i] == b'.' {
        i += 1;
        let f = i;
        while i < bb.len() && bb[i].is_ascii_digit() {
            i += 1;
        }
        frac_digits = i - f;
    }
    if int_digits == 0 && frac_digits == 0 {
        return f64::NAN;
    }
    if i < bb.len() && (bb[i] == b'e' || bb[i] == b'E') {
        i += 1;
        if i < bb.len() && (bb[i] == b'+' || bb[i] == b'-') {
            i += 1;
        }
        let e = i;
        while i < bb.len() && bb[i].is_ascii_digit() {
            i += 1;
        }
        if i == e {
            return f64::NAN;
        }
    }
    if i != bb.len() {
        return f64::NAN;
    }
    // (validated: Rust's parser agrees on this grammar and rounds correctly; "1." / ".5" are
    // normalised for it)
    let mut text = String::with_capacity(bb.len() + 2);
    if int_digits == 0 {
        text.push('0');
    }
    for (j, &c) in bb.iter().enumerate() {
        text.push(c as char);
        if c == b'.' && (j + 1 == bb.len() || !bb[j + 1].is_ascii_digit()) {
            text.push('0');
        }
    }
    sign * text.parse::<f64>().unwrap_or(f64::NAN)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(x: f64) -> String {
        let mut v = Vec::new();
        number_to_string(x, &mut v);
        String::from_utf8(v).unwrap()
    }

    #[test]
    fn number_strings() {
        assert_eq!(s(0.0), "0");
        assert_eq!(s(-0.0), "0");
        assert_eq!(s(1.0), "1");
        assert_eq!(s(-1.5), "-1.5");
        assert_eq!(s(123456789.0), "123456789");
        assert_eq!(s(1e21), "1e+21");
        assert_eq!(s(1e20), "100000000000000000000");
        assert_eq!(s(1.5e-7), "1.5e-7");
        assert_eq!(s(0.000001), "0.000001");
        assert_eq!(s(0.1 + 0.2), "0.30000000000000004");
        assert_eq!(s(f64::NAN), "NaN");
        assert_eq!(s(f64::NEG_INFINITY), "-Infinity");
        assert_eq!(s(2.5e300), "2.5e+300");
    }

    #[test]
    fn string_numbers() {
        let n = |x: &str| string_to_number(x.as_bytes());
        assert_eq!(n(""), 0.0);
        assert_eq!(n("  \n"), 0.0);
        assert_eq!(n(" 12 "), 12.0);
        assert_eq!(n("1."), 1.0);
        assert_eq!(n(".5"), 0.5);
        assert_eq!(n("-.5e1"), -5.0);
        assert_eq!(n("0x1F"), 31.0);
        assert!(n("-0x1F").is_nan());
        assert!(n("inf").is_nan());
        assert!(n("nan").is_nan());
        assert!(n("1e").is_nan());
        assert!(n(".").is_nan());
        assert!(n("1_000").is_nan());
        assert_eq!(n("-Infinity"), f64::NEG_INFINITY);
        assert!(n("infinity").is_nan());
        assert!(n("2020-01-01").is_nan());
    }

    #[test]
    fn utf16_order() {
        let e000 = "\u{e000}".as_bytes();
        let astral = "\u{1f600}".as_bytes();
        assert_eq!(cmp_utf16(e000, astral), Ordering::Greater);
        assert_eq!(cmp_utf16(astral, e000), Ordering::Less);
        assert_eq!(cmp_utf16(b"abc", b"abd"), Ordering::Less);
        assert_eq!(cmp_utf16(b"ab", b"abc"), Ordering::Less);
        assert_eq!(cmp_utf16("\u{ffff}".as_bytes(), "\u{10000}".as_bytes()), Ordering::Greater);
        assert_eq!(cmp_utf16("\u{d7ff}".as_bytes(), "\u{10000}".as_bytes()), Ordering::Less);
    }
}
