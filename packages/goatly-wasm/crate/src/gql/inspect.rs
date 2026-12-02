//! graphql-js' `inspect(value)` (`jsutils/inspect.js`): how values appear in messages.
//!
//! - strings: `JSON.stringify`; numbers: `String(x)` (`-0` is `0`); BigInts: their digits;
//!   undefined / null / booleans: their names
//! - a Date: its `toJSON()` unquoted (the ISO string, `null` for an invalid date)
//! - arrays: `[1, 2]`, `[]`, at most 10 items then `... N more item(s)`; objects: `{ a: 1 }`,
//!   `{}`; below two levels of nesting `[Array]` / `[Object]`
//! - a value only JS has (`Val::Js`, an Error): JS answers (`host::Op::Inspect`)
use crate::gv::Writer;
use crate::host::{self, Op};
use crate::json::{escape_str, number_to_string};
use crate::val::Val;

const MAX_ARRAY_LENGTH: usize = 10;
const MAX_RECURSIVE_DEPTH: usize = 2;

pub fn inspect(v: &Val) -> String {
    let mut out = Vec::new();
    format_value(v, 0, &mut out);
    String::from_utf8_lossy(&out).into_owned()
}

/// graphql-js' `formatValue(value, seenValues)`, `depth` being `seenValues.length`
pub fn format_value(v: &Val, depth: usize, out: &mut Vec<u8>) {
    match v {
        Val::Undef | Val::Cold => out.extend_from_slice(b"undefined"),
        Val::Null => out.extend_from_slice(b"null"),
        Val::Bool(b) => out.extend_from_slice(if *b { b"true" } else { b"false" }),
        Val::Num(x) => number_to_string(*x, out),
        Val::Str(s) => escape_str(s, out),
        Val::BigInt(d) => out.extend_from_slice(d),
        // (toJSON: the ISO string, written as it is; null for an invalid date)
        Val::Date(t) => iso(*t, out),
        Val::List(items) => format_array(items, depth + 1, out),
        Val::Obj(o) => format_entries(
            o.keys.iter().map(|k| &k[..]).zip(o.vals.iter().cloned()),
            o.keys.is_empty(),
            depth + 1,
            out,
        ),
        Val::Node(n) => {
            let keys: Vec<&[u8]> = n.obj.keys.iter().map(|k| &k[..]).collect();
            let vals = keys
                .iter()
                .map(|k| crate::val::node_get(n, k))
                .collect::<Vec<_>>();
            format_entries(
                keys.iter().copied().zip(vals),
                keys.is_empty(),
                depth + 1,
                out,
            )
        }
        Val::Conn(c) => {
            let mut keys: Vec<&[u8]> = vec![b"totalCount", b"edges", b"nodes", b"pageInfo"];
            if c.group.is_some() {
                keys.push(b"field");
                keys.push(b"fieldValue");
            }
            let vals = keys
                .iter()
                .map(|k| crate::val::conn_get(c, k))
                .collect::<Vec<_>>();
            format_entries(keys.iter().copied().zip(vals), false, depth + 1, out)
        }
        // (a promise has no own enumerable properties)
        Val::Promise(_) => out.extend_from_slice(b"{}"),
        Val::Js(_) | Val::Error(_) => {
            let mut w = Writer::new();
            w.val(v);
            w.num(depth as f64);
            match host::call_val(Op::Inspect, &w) {
                Val::Str(s) => out.extend_from_slice(&s),
                _ => out.extend_from_slice(b"{}"),
            }
        }
    }
}

/// `Date#toJSON()`: the ISO string (years outside 0-9999 as ±YYYYYY), null for an invalid date
fn iso(t: f64, out: &mut Vec<u8>) {
    if crate::date::iso_string(t, out) {
        return;
    }
    if !t.is_finite() || t.abs() > 8.64e15 {
        out.extend_from_slice(b"null");
        return;
    }
    const DAY: i64 = 86_400_000;
    let t = t as i64;
    let (y, m, d) = crate::date::civil_from_days(t.div_euclid(DAY));
    let r = t.rem_euclid(DAY);
    let s = format!(
        "{}{:06}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        if y < 0 { '-' } else { '+' },
        y.abs(),
        m,
        d,
        r / 3_600_000,
        r / 60_000 % 60,
        r / 1000 % 60,
        r % 1000
    );
    out.extend_from_slice(s.as_bytes());
}

/// `depth`: seenValues.length with the array in it
fn format_array(items: &[Val], depth: usize, out: &mut Vec<u8>) {
    if items.is_empty() {
        out.extend_from_slice(b"[]");
        return;
    }
    if depth > MAX_RECURSIVE_DEPTH {
        out.extend_from_slice(b"[Array]");
        return;
    }
    let len = items.len().min(MAX_ARRAY_LENGTH);
    let remaining = items.len() - len;
    out.push(b'[');
    for (i, x) in items[..len].iter().enumerate() {
        if i > 0 {
            out.extend_from_slice(b", ");
        }
        format_value(x, depth, out);
    }
    if remaining == 1 {
        out.extend_from_slice(b", ... 1 more item");
    } else if remaining > 1 {
        out.extend_from_slice(format!(", ... {remaining} more items").as_bytes());
    }
    out.push(b']');
}

fn format_entries<'a>(
    entries: impl Iterator<Item = (&'a [u8], Val)>,
    empty: bool,
    depth: usize,
    out: &mut Vec<u8>,
) {
    if empty {
        out.extend_from_slice(b"{}");
        return;
    }
    if depth > MAX_RECURSIVE_DEPTH {
        out.extend_from_slice(b"[Object]");
        return;
    }
    out.extend_from_slice(b"{ ");
    for (i, (k, v)) in entries.enumerate() {
        if i > 0 {
            out.extend_from_slice(b", ");
        }
        out.extend_from_slice(k);
        out.extend_from_slice(b": ");
        format_value(&v, depth, out);
    }
    out.extend_from_slice(b" }");
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::gql::testutil::json;
    use crate::val::{Handle, Obj};
    use std::rc::Rc;

    /// a fixture value (`scripts/gql-fixtures/values.mjs`' `enc`): the tagged objects decoded
    pub fn dec(v: &Val) -> Val {
        match v {
            Val::Obj(o) => {
                if o.keys.first().map(|k| &k[..]) == Some(b"$") {
                    let tag = o.vals[0].as_str().unwrap();
                    let arg = o.get(b"v").cloned().unwrap_or(Val::Undef);
                    return match tag {
                        b"undef" => Val::Undef,
                        b"num" => Val::Num(match arg.as_str().unwrap() {
                            b"NaN" => f64::NAN,
                            b"Infinity" => f64::INFINITY,
                            b"-Infinity" => f64::NEG_INFINITY,
                            b"-0" => -0.0,
                            _ => unreachable!(),
                        }),
                        b"bigint" => Val::BigInt(Rc::from(arg.as_str().unwrap())),
                        b"date" => Val::Date(match arg {
                            Val::Num(t) => t,
                            _ => f64::NAN,
                        }),
                        b"js" => match arg {
                            Val::Num(i) => Val::Js(Rc::new(Handle(i as u32))),
                            _ => unreachable!(),
                        },
                        _ => unreachable!("tag"),
                    };
                }
                let mut out = Obj::default();
                for (k, v) in o.keys.iter().zip(o.vals.iter()) {
                    out.push(k, dec(v));
                }
                Val::Obj(Rc::new(out))
            }
            Val::List(l) => Val::List(l.iter().map(dec).collect()),
            v => v.clone(),
        }
    }

    /// values equal as the fixtures mean it (numbers by Object.is, objects with their key order)
    pub fn same(a: &Val, b: &Val) -> bool {
        match (a, b) {
            (Val::Num(x), Val::Num(y)) => {
                (x.is_nan() && y.is_nan())
                    || (x == y && x.is_sign_negative() == y.is_sign_negative())
            }
            (Val::List(x), Val::List(y)) => {
                x.len() == y.len() && x.iter().zip(y.iter()).all(|(a, b)| same(a, b))
            }
            (Val::Obj(x), Val::Obj(y)) => {
                x.keys == y.keys && x.vals.iter().zip(y.vals.iter()).all(|(a, b)| same(a, b))
            }
            (Val::Js(x), Val::Js(y)) => x.0 == y.0,
            (Val::Date(x), Val::Date(y)) => x == y || (x.is_nan() && y.is_nan()),
            _ => crate::jsv::strict_eq(a, b),
        }
    }

    /// a native host answering `Inspect` from a fixture's `jsInspect` (by handle) and `JsValue`
    /// with the handle of that index
    pub fn inspect_answer(js_inspect: &Val, req: &[u8]) -> Vec<u8> {
        let mut r = crate::gv::Reader::new(req);
        let v = r.val().unwrap();
        let mut w = Writer::new();
        match (v, js_inspect) {
            (Val::Js(h), Val::List(l)) => {
                w.val(&l[h.0 as usize]);
            }
            _ => panic!("inspect of a plain value"),
        }
        w.b
    }

    #[test]
    fn fixtures() {
        let f = json(include_str!("fixtures/values/inspect.json"));
        let Val::Obj(f) = f else { panic!() };
        let js = f.get(b"jsInspect").unwrap().clone();
        host::set_native_host(move |op, req| match op {
            Op::Inspect => inspect_answer(&js, req),
            _ => panic!("unexpected op {op:?}"),
        });
        let Some(Val::List(cases)) = f.get(b"cases") else {
            panic!()
        };
        for c in cases.iter() {
            let Val::Obj(c) = c else { panic!() };
            let v = dec(c.get(b"value").unwrap());
            let want = String::from_utf8_lossy(c.get(b"inspect").unwrap().as_str().unwrap());
            assert_eq!(inspect(&v), want, "{v:?}");
        }
    }
}
