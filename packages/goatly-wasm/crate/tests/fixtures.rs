//! Parity tests against fixtures written by JS (`GOATLY_DATA_WRITE_FIXTURES=1 pnpm vitest run
//! packages/goatly/test/wasm-data-parity.test.ts`):
//! - values.json: msgpackr-encoded node values and what msgpackr decodes them to;
//! - site/: a small store with the plan IRs and every page's expected result from goatly's
//!   own runGraphQL + serializeDependencies.

use goatly_data::msgpackr::{Decoder, ShapeSink, Shapes, Structures};
use goatly_data::val::{self, V};
use goatly_data::{abi, io, json};
use serde_json::Value;
use std::path::PathBuf;

fn fixtures() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures")
}

fn hex(s: &str) -> Vec<u8> {
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
        .collect()
}

/// the canonical JSON of the fixture writer's `canonical()` for a value in the store encoding
fn canon(b: &[u8], p: &mut usize, shapes: &Shapes, out: &mut Vec<u8>) {
    match val::read(b, p) {
        V::Nil => out.extend_from_slice(b"null"),
        V::Undef => out.extend_from_slice(br#"{"$undef":true}"#),
        V::Cold => out.extend_from_slice(br#"{"$cold":true}"#),
        V::Unrend => out.extend_from_slice(br#"{"$unrend":true}"#),
        V::Bool(x) => out.extend_from_slice(if x { b"true" } else { b"false" }),
        V::Num(x) => {
            if x.is_nan() {
                out.extend_from_slice(br#"{"$num":"NaN"}"#)
            } else if x.is_infinite() {
                out.extend_from_slice(if x > 0.0 {
                    br#"{"$num":"Infinity"}"#
                } else {
                    br#"{"$num":"-Infinity"}"#
                })
            } else if x == 0.0 && x.is_sign_negative() {
                out.extend_from_slice(br#"{"$num":"-0"}"#)
            } else {
                json::number_to_string(x, out)
            }
        }
        V::Str(s) => json::escape_str(s, out),
        V::Date(ms) => {
            out.extend_from_slice(br#"{"$date":"#);
            json::number_to_string(ms, out);
            out.push(b'}');
        }
        V::Arr(n) => {
            out.push(b'[');
            for i in 0..n {
                if i > 0 {
                    out.push(b',');
                }
                canon(b, p, shapes, out);
            }
            out.push(b']');
        }
        V::Obj(s) => {
            out.push(b'{');
            for (i, k) in shapes.list[s as usize].iter().enumerate() {
                if i > 0 {
                    out.push(b',');
                }
                json::escape_str(k, out);
                out.push(b':');
                canon(b, p, shapes, out);
            }
            out.push(b'}');
        }
    }
}

#[test]
fn msgpackr_values() {
    let f: Value =
        serde_json::from_slice(&std::fs::read(fixtures().join("values.json")).unwrap()).unwrap();
    let st = Structures::from_json(&serde_json::to_vec(&f["structures"]).unwrap()).unwrap();
    assert!(
        st.shared.len() > 32,
        "the fixture should have two-byte record ids"
    );
    let mut shapes = Shapes::default();
    let mut failures = Vec::new();
    for case in f["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let bytes = hex(case["hex"].as_str().unwrap());
        let mut dec = Decoder::new(&bytes, &st, ShapeSink::Intern(&mut shapes));
        let got: Option<(Vec<u8>, bool)> = (|| {
            let (top, n) = dec.node().ok()?;
            let keys: Vec<Box<[u8]>> = dec.top_keys(&top).to_vec();
            let mut value = None;
            let mut unrend = false;
            for k in keys.iter().take(n) {
                dec.unrend = false;
                let mut v = Vec::new();
                dec.value(Some(&mut v)).ok()?;
                if &**k == b"v" {
                    unrend = dec.unrend;
                    value = Some(v);
                }
            }
            (dec.p == bytes.len()).then_some(())?;
            value.map(|v| (v, unrend))
        })();
        match (got, case["expect"].as_str()) {
            (None, None) => {}
            (Some((v, unrend)), Some(expect)) => {
                let mut out = Vec::new();
                let mut p = 0;
                canon(&v, &mut p, &shapes, &mut out);
                let out = String::from_utf8(out).unwrap();
                if out != expect {
                    failures.push(format!("{name}: got {out}, want {expect}"));
                }
                if unrend != expect.contains("$unrend") {
                    failures.push(format!("{name}: unrenderable flag {unrend}"));
                }
            }
            (got, want) => failures.push(format!(
                "{name}: decoded {} but expected {want:?}",
                got.is_some()
            )),
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

#[test]
fn long_strings() {
    // str16 / str32 (the fixture keeps them small)
    for n in [65535usize, 65536, 70000] {
        let mut rec = vec![0xd4, 0x72, 0x40, 0x91, 0xa1, b'v'];
        if n < 65536 {
            rec.push(0xda);
            rec.extend_from_slice(&(n as u16).to_be_bytes());
        } else {
            rec.push(0xdb);
            rec.extend_from_slice(&(n as u32).to_be_bytes());
        }
        rec.extend(std::iter::repeat(b'z').take(n));
        let st = Structures::default();
        let mut shapes = Shapes::default();
        let mut dec = Decoder::new(&rec, &st, ShapeSink::Intern(&mut shapes));
        let (_, k) = dec.node().unwrap();
        assert_eq!(k, 1);
        let mut v = Vec::new();
        dec.value(Some(&mut v)).unwrap();
        let mut p = 0;
        assert_eq!(val::read(&v, &mut p), V::Str(&rec[rec.len() - n..]));
    }
}

#[test]
fn site_parity() {
    let dir = fixtures().join("site");
    let store: Value =
        serde_json::from_slice(&std::fs::read(dir.join("store.json")).unwrap()).unwrap();
    let plans: Value =
        serde_json::from_slice(&std::fs::read(dir.join("plans.json")).unwrap()).unwrap();
    let pages: Value =
        serde_json::from_slice(&std::fs::read(dir.join("pages.json")).unwrap()).unwrap();
    io::set_native_file(&dir.join("data.bin")).unwrap();
    abi::init(&serde_json::to_vec(&store["config"]).unwrap()).unwrap();
    abi::set_structures(&serde_json::to_vec(&store["structures"]).unwrap()).unwrap();
    for t in store["types"].as_array().unwrap() {
        let addrs: Vec<f64> = t["addresses"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| a.as_f64().unwrap())
            .collect();
        abi::ingest_type(t["index"].as_u64().unwrap() as u32, &addrs).unwrap();
    }
    for (i, p) in plans.as_array().unwrap().iter().enumerate() {
        let _ = abi::register_plan(i as u32, &serde_json::to_vec(&p["ir"]).unwrap());
    }
    let stats: Value = serde_json::from_slice(&abi::finish().unwrap()).unwrap();
    for (i, p) in plans.as_array().unwrap().iter().enumerate() {
        assert_eq!(
            stats["plans"][i]["ok"].as_bool(),
            p["ok"].as_bool(),
            "plan {}: {}",
            p["name"],
            stats["plans"][i]["reason"]
        );
    }
    abi::seal().unwrap();
    let st = abi::sealed().unwrap();

    let pages = pages.as_array().unwrap();
    let mut input = Vec::new();
    input.extend_from_slice(&(pages.len() as u32).to_le_bytes());
    for p in pages {
        let vars = p["vars"].as_str().unwrap().as_bytes();
        input.extend_from_slice(&(p["plan"].as_u64().unwrap() as u32).to_le_bytes());
        input.extend_from_slice(&(vars.len() as u32).to_le_bytes());
        input.extend_from_slice(vars);
    }
    let mut out = Vec::new();
    abi::run_batch(Some(st), &input, &mut out);
    let rd = |p: usize| u32::from_le_bytes(out[p..p + 4].try_into().unwrap()) as usize;
    assert_eq!(rd(0), pages.len());
    let mut at = 4;
    let mut failures = Vec::new();
    let (mut ok, mut fallbacks) = (0, 0);
    for p in pages {
        let status = out[at];
        let (dl, nl, cl) = (rd(at + 4), rd(at + 8), rd(at + 12));
        at += 16;
        let data = std::str::from_utf8(&out[at..at + dl]).unwrap();
        let n = std::str::from_utf8(&out[at + dl..at + dl + nl]).unwrap();
        let c = std::str::from_utf8(&out[at + dl + nl..at + dl + nl + cl]).unwrap();
        at += dl + nl + cl;
        let path = p["path"].as_str().unwrap();
        match (&p["expect"], status) {
            (Value::Null, 1) => fallbacks += 1,
            (Value::Null, _) => failures.push(format!("{path}: ok in WASM, errors in JS")),
            (_, 1) if p["mayFallback"].as_bool() == Some(true) => fallbacks += 1,
            (_, 1) => failures.push(format!(
                "{path}: unexpected fallback (reason {})",
                out[at - dl - nl - cl - 15]
            )),
            (e, _) => {
                if e["data"].as_str() != Some(data) {
                    failures.push(format!("{path}: data\n  got  {data}\n  want {}", e["data"]));
                } else if e["n"].as_str() != Some(n) || e["c"].as_str() != Some(c) {
                    failures.push(format!(
                        "{path}: deps\n  got  {n:?} {c:?}\n  want {} {}",
                        e["n"], e["c"]
                    ));
                } else {
                    ok += 1;
                }
            }
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
    assert!(ok > 90, "{ok} identical, {fallbacks} fallbacks");
}
