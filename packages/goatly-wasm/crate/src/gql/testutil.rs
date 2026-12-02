//! Test helpers: JSON → `Val` (fixtures written by `scripts/gql-fixtures/`), and the schema of a
//! fixture.
#![cfg(test)]

use crate::val::{Obj, Val};
use std::rc::Rc;

/// parses JSON text into a Val (objects keep their key order)
pub fn json(text: &str) -> Val {
    let b = text.as_bytes();
    let mut p = 0;
    let v = value(b, &mut p);
    ws(b, &mut p);
    assert_eq!(p, b.len(), "trailing JSON");
    v
}

fn ws(b: &[u8], p: &mut usize) {
    while *p < b.len() && matches!(b[*p], b' ' | b'\n' | b'\r' | b'\t') {
        *p += 1;
    }
}

fn value(b: &[u8], p: &mut usize) -> Val {
    ws(b, p);
    match b[*p] {
        b'n' => {
            *p += 4;
            Val::Null
        }
        b't' => {
            *p += 4;
            Val::Bool(true)
        }
        b'f' => {
            *p += 5;
            Val::Bool(false)
        }
        b'"' => Val::Str(string(b, p).into()),
        b'[' => {
            *p += 1;
            let mut items = Vec::new();
            ws(b, p);
            if b[*p] == b']' {
                *p += 1;
                return Val::List(items.into());
            }
            loop {
                items.push(value(b, p));
                ws(b, p);
                let c = b[*p];
                *p += 1;
                if c == b']' {
                    break;
                }
            }
            Val::List(items.into())
        }
        b'{' => {
            *p += 1;
            let mut o = Obj::default();
            ws(b, p);
            if b[*p] == b'}' {
                *p += 1;
                return Val::Obj(Rc::new(o));
            }
            loop {
                ws(b, p);
                let k = string(b, p);
                ws(b, p);
                *p += 1; // ':'
                let v = value(b, p);
                o.push(&k, v);
                ws(b, p);
                let c = b[*p];
                *p += 1;
                if c == b'}' {
                    break;
                }
            }
            Val::Obj(Rc::new(o))
        }
        _ => {
            let start = *p;
            while *p < b.len() && matches!(b[*p], b'-' | b'+' | b'.' | b'e' | b'E' | b'0'..=b'9')
            {
                *p += 1;
            }
            Val::Num(std::str::from_utf8(&b[start..*p]).unwrap().parse().unwrap())
        }
    }
}

/// a JSON string as WTF-8 (lone surrogate escapes kept as WTF-8)
fn string(b: &[u8], p: &mut usize) -> Vec<u8> {
    *p += 1;
    let mut units: Vec<u16> = Vec::new();
    let mut out = Vec::new();
    let flush = |units: &mut Vec<u16>, out: &mut Vec<u8>| {
        let mut i = 0;
        while i < units.len() {
            let u = units[i] as u32;
            let cp = if (0xD800..0xDC00).contains(&u)
                && i + 1 < units.len()
                && (0xDC00..0xE000).contains(&(units[i + 1] as u32))
            {
                i += 1;
                0x10000 + ((u - 0xD800) << 10) + (units[i] as u32 - 0xDC00)
            } else {
                u
            };
            push_wtf8(cp, out);
            i += 1;
        }
        units.clear();
    };
    loop {
        let c = b[*p];
        if c == b'"' {
            *p += 1;
            break;
        }
        if c == b'\\' {
            let e = b[*p + 1];
            *p += 2;
            match e {
                b'u' => {
                    let h = std::str::from_utf8(&b[*p..*p + 4]).unwrap();
                    units.push(u16::from_str_radix(h, 16).unwrap());
                    *p += 4;
                    continue;
                }
                _ => {
                    flush(&mut units, &mut out);
                    out.push(match e {
                        b'n' => b'\n',
                        b't' => b'\t',
                        b'r' => b'\r',
                        b'b' => 8,
                        b'f' => 12,
                        x => x,
                    });
                }
            }
        } else {
            flush(&mut units, &mut out);
            out.push(c);
            *p += 1;
        }
    }
    flush(&mut units, &mut out);
    out
}

fn push_wtf8(cp: u32, out: &mut Vec<u8>) {
    if cp < 0x80 {
        out.push(cp as u8);
    } else if cp < 0x800 {
        out.push(0xC0 | (cp >> 6) as u8);
        out.push(0x80 | (cp & 0x3F) as u8);
    } else if cp < 0x10000 {
        out.push(0xE0 | (cp >> 12) as u8);
        out.push(0x80 | ((cp >> 6) & 0x3F) as u8);
        out.push(0x80 | (cp & 0x3F) as u8);
    } else {
        out.push(0xF0 | (cp >> 18) as u8);
        out.push(0x80 | ((cp >> 12) & 0x3F) as u8);
        out.push(0x80 | ((cp >> 6) & 0x3F) as u8);
        out.push(0x80 | (cp & 0x3F) as u8);
    }
}

/// the schema of a fixture's IR (JSON, as `scripts/gql-fixtures/ir.mjs` writes it)
pub fn schema(ir_json: &str) -> crate::schema::Schema {
    crate::schema::decode(&json(ir_json)).expect("fixture schema")
}
