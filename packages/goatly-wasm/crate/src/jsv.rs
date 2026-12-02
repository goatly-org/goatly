//! JS semantics on engine values, as the query engine's filters and sorts use them: `===`,
//! SameValueZero (`Set#has`), `ToNumber`, `String()` and the relational operators (`<`, `>`).
//! Objects compare by identity in JS: two values of different nodes never are the same object,
//! so `===` is false for objects unless they are the same Rust allocation.

use crate::json::{cmp_utf16, number_to_string};
use crate::val::Val;
use std::cmp::Ordering;
use std::rc::Rc;

/// `a === b`
pub fn strict_eq(a: &Val, b: &Val) -> bool {
    match (a, b) {
        (Val::Undef, Val::Undef) | (Val::Null, Val::Null) => true,
        (Val::Bool(x), Val::Bool(y)) => x == y,
        (Val::Num(x), Val::Num(y)) => x == y,
        (Val::Str(x), Val::Str(y)) => x == y,
        (Val::BigInt(x), Val::BigInt(y)) => x == y,
        _ => same_object(a, b),
    }
}

/// `Set#has` / `Array#includes`: `===`, except that NaN equals NaN
pub fn same_value_zero(a: &Val, b: &Val) -> bool {
    match (a, b) {
        (Val::Num(x), Val::Num(y)) => x == y || (x.is_nan() && y.is_nan()),
        _ => strict_eq(a, b),
    }
}

/// the same JS object (the same allocation here)
pub fn same_object(a: &Val, b: &Val) -> bool {
    match (a, b) {
        (Val::List(x), Val::List(y)) => Rc::ptr_eq(x, y),
        (Val::Obj(x), Val::Obj(y)) => Rc::ptr_eq(x, y),
        (Val::Node(x), Val::Node(y)) => Rc::ptr_eq(x, y),
        (Val::Js(x), Val::Js(y)) => x.0 == y.0,
        _ => false,
    }
}

fn is_ws(c: char) -> bool {
    matches!(
        c,
        '\u{9}' | '\u{a}' | '\u{b}' | '\u{c}' | '\u{d}' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}

/// `Number(string)` (StringToNumber)
pub fn string_to_number(b: &[u8]) -> f64 {
    let s = match std::str::from_utf8(b) {
        Ok(s) => s,
        Err(_) => return f64::NAN,
    };
    let s = s.trim_matches(is_ws);
    if s.is_empty() {
        return 0.0;
    }
    let radix = |p: &str, r: u32| -> f64 {
        if p.is_empty() {
            return f64::NAN;
        }
        let mut v = 0f64;
        for c in p.chars() {
            match c.to_digit(r) {
                Some(d) => v = v * r as f64 + d as f64,
                None => return f64::NAN,
            }
        }
        v
    };
    let lower = s.as_bytes();
    if lower.len() > 2 && lower[0] == b'0' {
        match lower[1] {
            b'x' | b'X' => return radix(&s[2..], 16),
            b'o' | b'O' => return radix(&s[2..], 8),
            b'b' | b'B' => return radix(&s[2..], 2),
            _ => {}
        }
    }
    let (sign, body) = match lower[0] {
        b'+' => (1.0, &s[1..]),
        b'-' => (-1.0, &s[1..]),
        _ => (1.0, s),
    };
    if body == "Infinity" {
        return sign * f64::INFINITY;
    }
    // StrUnsignedDecimalLiteral: digits [. digits] [exponent] | . digits [exponent]
    let bb = body.as_bytes();
    let mut i = 0;
    let mut digits = 0;
    while i < bb.len() && bb[i].is_ascii_digit() {
        i += 1;
        digits += 1;
    }
    if i < bb.len() && bb[i] == b'.' {
        i += 1;
        while i < bb.len() && bb[i].is_ascii_digit() {
            i += 1;
            digits += 1;
        }
    }
    if digits == 0 {
        return f64::NAN;
    }
    if i < bb.len() && (bb[i] == b'e' || bb[i] == b'E') {
        i += 1;
        if i < bb.len() && (bb[i] == b'+' || bb[i] == b'-') {
            i += 1;
        }
        let start = i;
        while i < bb.len() && bb[i].is_ascii_digit() {
            i += 1;
        }
        if i == start {
            return f64::NAN;
        }
    }
    if i != bb.len() {
        return f64::NAN;
    }
    body.parse::<f64>().map(|v| sign * v).unwrap_or(f64::NAN)
}

/// a primitive of `ToPrimitive(v, number)`
pub enum Prim {
    Undef,
    Null,
    Bool(bool),
    Num(f64),
    Str(Vec<u8>),
}

/// `String(v)` of a value (Dates: their ISO string, where JS would write a local time string)
pub fn to_string(v: &Val, out: &mut Vec<u8>) {
    match v {
        Val::Undef => out.extend_from_slice(b"undefined"),
        Val::Null => out.extend_from_slice(b"null"),
        Val::Bool(b) => out.extend_from_slice(if *b { b"true" } else { b"false" }),
        Val::Num(x) => number_to_string(*x, out),
        Val::Str(s) | Val::BigInt(s) => out.extend_from_slice(s),
        Val::Date(t) => iso(*t, out),
        Val::List(items) => join(items, out),
        Val::Node(n) => {
            let _ = n;
            out.extend_from_slice(b"[object Object]")
        }
        _ => out.extend_from_slice(b"[object Object]"),
    }
}

/// `Date#toISOString()` without the quotes ("Invalid Date" for an invalid one)
pub fn iso(t: f64, out: &mut Vec<u8>) {
    let mut q = Vec::new();
    if crate::date::iso_string(t, &mut q) {
        out.extend_from_slice(&q[1..q.len() - 1]);
    } else {
        out.extend_from_slice(b"Invalid Date");
    }
}

/// `Array#join(",")`: null and undefined items are empty
pub fn join(items: &[Val], out: &mut Vec<u8>) {
    for (i, x) in items.iter().enumerate() {
        if i > 0 {
            out.push(b',');
        }
        if !x.is_nil() {
            to_string(x, out);
        }
    }
}

pub fn to_primitive(v: &Val) -> Prim {
    match v {
        Val::Undef => Prim::Undef,
        Val::Null => Prim::Null,
        Val::Bool(b) => Prim::Bool(*b),
        Val::Num(x) => Prim::Num(*x),
        Val::Str(s) => Prim::Str(s.to_vec()),
        // (valueOf: the time value)
        Val::Date(t) => Prim::Num(*t),
        // (compared by value: as a number, exact below 2^53)
        Val::BigInt(d) => Prim::Num(string_to_number(d)),
        // (a JS value: not known here)
        Val::Js(_) | Val::Promise(_) | Val::Error(_) => Prim::Num(f64::NAN),
        _ => {
            let mut s = Vec::new();
            to_string(v, &mut s);
            Prim::Str(s)
        }
    }
}

pub fn prim_number(p: &Prim) -> f64 {
    match p {
        Prim::Undef => f64::NAN,
        Prim::Null => 0.0,
        Prim::Bool(b) => *b as u8 as f64,
        Prim::Num(x) => *x,
        Prim::Str(s) => string_to_number(s),
    }
}

/// `Number(v)`
pub fn to_number(v: &Val) -> f64 {
    prim_number(&to_primitive(v))
}

/// The order of `a < b` / `a > b` (IsLessThan): None when they don't compare (NaN).
pub fn rel(a: &Val, b: &Val) -> Option<Ordering> {
    let (pa, pb) = (to_primitive(a), to_primitive(b));
    if let (Prim::Str(x), Prim::Str(y)) = (&pa, &pb) {
        return Some(cmp_utf16(x, y));
    }
    let (x, y) = (prim_number(&pa), prim_number(&pb));
    x.partial_cmp(&y)
}

pub fn gt(a: &Val, b: &Val) -> bool {
    rel(a, b) == Some(Ordering::Greater)
}
pub fn lt(a: &Val, b: &Val) -> bool {
    rel(a, b) == Some(Ordering::Less)
}
pub fn gte(a: &Val, b: &Val) -> bool {
    matches!(rel(a, b), Some(Ordering::Greater | Ordering::Equal))
}
pub fn lte(a: &Val, b: &Val) -> bool {
    matches!(rel(a, b), Some(Ordering::Less | Ordering::Equal))
}

/// the query engine's `compareAscending` (null, undefined and NaN last)
pub fn compare_ascending(a: &Val, b: &Val) -> i32 {
    if strict_eq(a, b) {
        return 0;
    }
    let nil =
        |v: &Val| matches!(v, Val::Null | Val::Undef) || matches!(v, Val::Num(x) if x.is_nan());
    let (an, bn) = (nil(a), nil(b));
    if an && bn {
        return 0;
    }
    if an {
        return 1;
    }
    if bn {
        return -1;
    }
    let norm = |v: &Val| -> Val {
        let v = match v {
            Val::Date(t) => Val::Num(*t),
            _ => v.clone(),
        };
        let v = match &v {
            Val::List(l) => l.first().cloned().unwrap_or(Val::Undef),
            _ => v,
        };
        match v {
            Val::Bool(b) => Val::Num(b as u8 as f64),
            v => v,
        }
    };
    let (x, y) = (norm(a), norm(b));
    if gt(&x, &y) {
        1
    } else if lt(&x, &y) {
        -1
    } else {
        0
    }
}

/// JS truthiness
pub fn truthy(v: &Val) -> bool {
    match v {
        Val::Undef | Val::Null => false,
        Val::Bool(b) => *b,
        Val::Num(x) => *x != 0.0 && !x.is_nan(),
        Val::Str(s) => !s.is_empty(),
        Val::BigInt(d) => &d[..] != b"0",
        _ => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_from_strings() {
        assert_eq!(string_to_number(b" 12 "), 12.0);
        assert_eq!(string_to_number(b""), 0.0);
        assert_eq!(string_to_number(b"0x1f"), 31.0);
        assert_eq!(string_to_number(b"-Infinity"), f64::NEG_INFINITY);
        assert!(string_to_number(b"inf").is_nan());
        assert!(string_to_number(b"1e").is_nan());
        assert_eq!(string_to_number(b".5"), 0.5);
        assert_eq!(string_to_number(b"5."), 5.0);
        assert!(string_to_number(b"-0x1").is_nan());
        assert!(string_to_number(b"12px").is_nan());
    }

    #[test]
    fn comparisons() {
        assert!(gt(&Val::str(b"b"), &Val::str(b"a")));
        assert!(gt(&Val::str(b"10"), &Val::Num(9.0)));
        assert!(!gt(&Val::str(b"x"), &Val::Num(9.0)));
        assert!(!lt(&Val::str(b"x"), &Val::Num(9.0)));
        assert!(gte(&Val::Null, &Val::Num(0.0)));
        assert_eq!(compare_ascending(&Val::Null, &Val::Num(1.0)), 1);
        assert_eq!(compare_ascending(&Val::Num(2.0), &Val::Num(1.0)), 1);
        assert_eq!(compare_ascending(&Val::Bool(true), &Val::Num(0.0)), 1);
    }
}
