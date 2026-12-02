//! The lexer, parser, printer and emit against graphql-js' results (fixtures written by
//! `scripts/gql-fixtures/parser.mjs`): errors (message and position), printed documents, the
//! emitted AST (loc ids aside) and token counts.
use super::super::emit::write_document;
use super::super::lexer::{push_cp, wtf8_lossy};
use super::super::printer::*;
use super::super::testutil::json;
use super::parse;
use crate::gv::{Reader, Writer};
use crate::val::Val;
use std::collections::HashSet;

fn fixture(name: &str) -> Val {
    let path = format!(
        "{}/src/gql/fixtures/parser/{name}",
        env!("CARGO_MANIFEST_DIR")
    );
    json(&std::fs::read_to_string(path).expect("fixture"))
}

fn get<'a>(v: &'a Val, k: &str) -> Option<&'a Val> {
    match v {
        Val::Obj(o) => o.get(k.as_bytes()).filter(|v| !matches!(v, Val::Undef)),
        _ => None,
    }
}

fn bytes(v: &Val) -> &[u8] {
    match v {
        Val::Str(s) => s,
        _ => panic!("not a string: {v:?}"),
    }
}

fn num(v: &Val) -> f64 {
    match v {
        Val::Num(n) => *n,
        _ => panic!("not a number: {v:?}"),
    }
}

fn items(v: &Val) -> &[Val] {
    match v {
        Val::List(l) => l,
        _ => panic!("not a list: {v:?}"),
    }
}

/// the emitted AST (GV) as a Val
fn emitted(doc: &super::super::ast::Document) -> Val {
    let mut w = Writer::new();
    write_document(&mut w, doc);
    let mut r = Reader::new(&w.b);
    let v = r.val().expect("GV");
    assert!(r.done());
    v
}

/// compares the emitted AST with graphql-js' (loc [start, end], undefined as null); collects
/// the loc ids
fn same_ast(ours: &Val, theirs: &Val, ids: &mut Vec<u32>, path: &str) -> Result<(), String> {
    match (ours, theirs) {
        (Val::Undef, Val::Null) => Ok(()),
        (Val::Bool(a), Val::Bool(b)) if a == b => Ok(()),
        (Val::Num(a), Val::Num(b)) if a == b => Ok(()),
        (Val::Str(a), Val::Str(b)) if a == b => Ok(()),
        (Val::List(a), Val::List(b)) if a.len() == b.len() => {
            for (i, (x, y)) in a.iter().zip(b.iter()).enumerate() {
                same_ast(x, y, ids, &format!("{path}[{i}]"))?;
            }
            Ok(())
        }
        (Val::Obj(a), Val::Obj(b)) => {
            if a.keys != b.keys {
                return Err(format!(
                    "{path}: keys {:?} vs {:?}",
                    a.keys.iter().map(|k| wtf8_lossy(k)).collect::<Vec<_>>(),
                    b.keys.iter().map(|k| wtf8_lossy(k)).collect::<Vec<_>>()
                ));
            }
            for (k, (x, y)) in a.keys.iter().zip(a.vals.iter().zip(b.vals.iter())) {
                let p = format!("{path}.{}", wtf8_lossy(k));
                if &k[..] == b"loc" {
                    let (x, y) = (items(x), items(y));
                    if x.len() != 3 || num(&x[1]) != num(&y[0]) || num(&x[2]) != num(&y[1]) {
                        return Err(format!("{p}: {x:?} vs {y:?}"));
                    }
                    ids.push(num(&x[0]) as u32);
                } else {
                    same_ast(x, y, ids, &p)?;
                }
            }
            Ok(())
        }
        _ => Err(format!("{path}: {ours:?} vs {theirs:?}")),
    }
}

/// graphql-js' JSON.stringify of the AST as the fixture script reduces it (loc [start, end],
/// undefined as null)
fn stringify(v: &Val, out: &mut Vec<u8>) {
    match v {
        Val::Undef | Val::Null => out.extend_from_slice(b"null"),
        Val::Bool(b) => out.extend_from_slice(if *b { b"true" } else { b"false" }),
        Val::Num(n) => out.extend_from_slice(format!("{n}").as_bytes()),
        Val::Str(s) => {
            out.push(b'"');
            let mut p = 0;
            while p < s.len() {
                let (c, n, _) = super::super::lexer::cp_at(s, p);
                match c {
                    0x22 => out.extend_from_slice(b"\\\""),
                    0x5C => out.extend_from_slice(b"\\\\"),
                    0x08 => out.extend_from_slice(b"\\b"),
                    0x0C => out.extend_from_slice(b"\\f"),
                    0x0A => out.extend_from_slice(b"\\n"),
                    0x0D => out.extend_from_slice(b"\\r"),
                    0x09 => out.extend_from_slice(b"\\t"),
                    0..=0x1F | 0xD800..=0xDFFF => {
                        out.extend_from_slice(format!("\\u{c:04x}").as_bytes())
                    }
                    _ => push_cp(out, c),
                }
                p += n;
            }
            out.push(b'"');
        }
        Val::List(l) => {
            out.push(b'[');
            for (i, x) in l.iter().enumerate() {
                if i > 0 {
                    out.push(b',');
                }
                stringify(x, out);
            }
            out.push(b']');
        }
        Val::Obj(o) => {
            out.push(b'{');
            for (i, (k, x)) in o.keys.iter().zip(o.vals.iter()).enumerate() {
                if i > 0 {
                    out.push(b',');
                }
                stringify(&Val::Str(k.clone()), out);
                out.push(b':');
                if &k[..] == b"loc" {
                    let l = items(x);
                    out.extend_from_slice(format!("[{},{}]", num(&l[1]), num(&l[2])).as_bytes());
                } else {
                    stringify(x, out);
                }
            }
            out.push(b'}');
        }
        _ => panic!("unexpected {v:?}"),
    }
}

fn fnv(b: &[u8]) -> u32 {
    let mut h: u32 = 0x811c9dc5;
    for &c in b {
        h = (h ^ c as u32).wrapping_mul(0x01000193);
    }
    h
}

/// checks one case; Err: what differs
fn check(src: &[u8], case: &Val) -> Result<(), String> {
    let result = parse(src);
    if let Some(e) = get(case, "e") {
        let expected = wtf8_lossy(bytes(e));
        let at = num(get(case, "at").unwrap()) as u32;
        return match result {
            Ok(_) => Err(format!("parsed, expected {expected:?} at {at}")),
            Err(err) => {
                if err.message != expected || err.locs.len() != 1 || err.locs[0].start != at {
                    Err(format!(
                        "error {:?} at {:?}, expected {expected:?} at {at}",
                        err.message,
                        err.locs.first().map(|l| l.start)
                    ))
                } else if !err.locs[0].is_position() {
                    Err("error loc not a position".into())
                } else {
                    Ok(())
                }
            }
        };
    }
    let doc = match result {
        Ok(d) => d,
        Err(e) => return Err(format!("error {:?} at {:?}", e.message, e.locs[0].start)),
    };
    let printed = print_document_wtf8(&doc);
    if let Some(p) = get(case, "p") {
        if printed != bytes(p) {
            return Err(format!(
                "printed:\n{}\nexpected:\n{}",
                wtf8_lossy(&printed),
                wtf8_lossy(bytes(p))
            ));
        }
        if print_document(&doc).as_bytes() != bytes(p) {
            return Err("print_document differs from print_document_wtf8".into());
        }
    }
    if let Some(ph) = get(case, "ph") {
        if fnv(&printed) != num(ph) as u32 {
            return Err(format!("printed (hash differs):\n{}", wtf8_lossy(&printed)));
        }
    }
    let t = num(get(case, "t").unwrap()) as u32;
    if doc.token_count != t {
        return Err(format!("token count {} vs {t}", doc.token_count));
    }
    let ours = emitted(&doc);
    let mut ids = Vec::new();
    if let Some(a) = get(case, "a") {
        same_ast(&ours, a, &mut ids, "doc")?;
    }
    if let Some(ah) = get(case, "ah") {
        let mut j = Vec::new();
        stringify(&ours, &mut j);
        if fnv(&j) != num(ah) as u32 {
            return Err(format!("AST (hash differs): {}", wtf8_lossy(&j)));
        }
        collect_ids(&ours, &mut ids);
    }
    let set: HashSet<u32> = ids.iter().copied().collect();
    if set.len() != ids.len() || ids.len() != doc.node_count as usize {
        return Err(format!(
            "ids: {} nodes, {} distinct ids, node_count {}",
            ids.len(),
            set.len(),
            doc.node_count
        ));
    }
    if ids.iter().any(|&i| i >= doc.node_count) || doc.loc.id != doc.node_count - 1 {
        return Err("ids out of range".into());
    }
    Ok(())
}

fn collect_ids(v: &Val, ids: &mut Vec<u32>) {
    match v {
        Val::List(l) => l.iter().for_each(|x| collect_ids(x, ids)),
        Val::Obj(o) => {
            for (k, x) in o.keys.iter().zip(o.vals.iter()) {
                if &k[..] == b"loc" {
                    ids.push(num(&items(x)[0]) as u32);
                } else {
                    collect_ids(x, ids);
                }
            }
        }
        _ => {}
    }
}

fn run_cases(cases: &[Val], source: impl Fn(&Val) -> Vec<u8>) -> (usize, Vec<String>) {
    let mut failures = Vec::new();
    for case in cases {
        let src = source(case);
        if let Err(e) = check(&src, case) {
            failures.push(format!("{:?}: {e}", wtf8_lossy(&src)));
        }
    }
    (cases.len(), failures)
}

fn report(name: &str, (n, failures): (usize, Vec<String>)) {
    for f in failures.iter().take(20) {
        eprintln!("{f}\n");
    }
    assert!(
        failures.is_empty(),
        "{name}: {} of {n} cases differ",
        failures.len()
    );
}

#[test]
fn valid_documents() {
    let f = fixture("valid.fixture");
    report(
        "valid",
        run_cases(items(&f), |c| bytes(get(c, "s").unwrap()).to_vec()),
    );
}

#[test]
fn invalid_documents() {
    let f = fixture("invalid.fixture");
    report(
        "invalid",
        run_cases(items(&f), |c| bytes(get(c, "s").unwrap()).to_vec()),
    );
}

/// WTF-8 → UTF-16 units
fn units(b: &[u8]) -> Vec<u16> {
    let mut out = Vec::new();
    let mut p = 0;
    while p < b.len() {
        let (c, n, _) = super::super::lexer::cp_at(b, p);
        if c >= 0x10000 {
            out.push((0xD800 + ((c - 0x10000) >> 10)) as u16);
            out.push((0xDC00 + ((c - 0x10000) & 0x3FF)) as u16);
        } else {
            out.push(c as u16);
        }
        p += n;
    }
    out
}

/// UTF-16 units → WTF-8
fn wtf8(u: &[u16]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < u.len() {
        let c = u[i] as u32;
        if (0xD800..0xDC00).contains(&c)
            && i + 1 < u.len()
            && (0xDC00..0xE000).contains(&(u[i + 1] as u32))
        {
            push_cp(
                &mut out,
                0x10000 + ((c - 0xD800) << 10) + (u[i + 1] as u32 - 0xDC00),
            );
            i += 2;
        } else {
            push_cp(&mut out, c);
            i += 1;
        }
    }
    out
}

#[test]
fn generated_documents() {
    let f = fixture("generated.fixture");
    let bases: Vec<Vec<u16>> = items(get(&f, "bases").unwrap())
        .iter()
        .map(|b| units(bytes(b)))
        .collect();
    let inserts: Vec<Vec<u16>> = items(get(&f, "inserts").unwrap())
        .iter()
        .map(|b| units(bytes(b)))
        .collect();
    let cases = items(get(&f, "cases").unwrap());
    report(
        "generated",
        run_cases(cases, |c| {
            if let Some(s) = get(c, "s") {
                return bytes(s).to_vec();
            }
            let g = items(get(c, "g").unwrap());
            let (b, op, i) = (num(&g[0]) as usize, num(&g[1]) as u32, num(&g[2]) as usize);
            let doc = &bases[b];
            let u: Vec<u16> = match op {
                0 => doc[..i].to_vec(),
                1 => [&doc[..i], &doc[i + 1..]].concat(),
                _ => [&doc[..i], &inserts[i % inserts.len()][..], &doc[i..]].concat(),
            };
            wtf8(&u)
        }),
    );
}

#[test]
fn print_strings() {
    let f = fixture("strings.fixture");
    let mut failures = Vec::new();
    for c in items(&f) {
        let s = bytes(get(c, "s").unwrap());
        let ps = print_string_wtf8(s);
        let pb = print_block_string_wtf8(s, false);
        let pbm = print_block_string_wtf8(s, true);
        let pab = is_printable_as_block_string(s);
        if ps != bytes(get(c, "ps").unwrap())
            || pb != bytes(get(c, "pb").unwrap())
            || pbm != bytes(get(c, "pbm").unwrap())
            || !matches!(get(c, "pab"), Some(Val::Bool(b)) if *b == pab)
        {
            failures.push(format!(
                "{:?}: {:?} {:?} {:?} {pab}",
                wtf8_lossy(s),
                wtf8_lossy(&ps),
                wtf8_lossy(&pb),
                wtf8_lossy(&pbm)
            ));
        }
    }
    report("strings", (items(&f).len(), failures));
}

#[test]
fn print_parts() {
    let doc = parse(b"query Q($a: [Int!] = [1]) { a(b: {c: \"d\"}) } type T { f: Int }").unwrap();
    let super::super::ast::Definition::Operation(op) = &doc.definitions[0] else {
        panic!()
    };
    assert_eq!(
        print_definition(&doc.definitions[1]),
        "type T {\n  f: Int\n}"
    );
    assert_eq!(print_type(&op.variable_definitions[0].ty), "[Int!]");
    assert_eq!(
        print_value(op.variable_definitions[0].default_value.as_ref().unwrap()),
        "[1]"
    );
    assert_eq!(print_string(b"a\"b"), "\"a\\\"b\"");
    assert_eq!(print_block_string(b"a", false), "\"\"\"a\"\"\"");
    assert_eq!(
        super::parse_value(b"[1, $a]")
            .map(|v| print_value(&v))
            .unwrap(),
        "[1, $a]"
    );
    assert_eq!(
        super::parse_const_value(b"[1, $a]").unwrap_err().message,
        "Syntax Error: Unexpected variable \"$a\" in constant value."
    );
    assert_eq!(
        super::parse_type(b"[A!]!").map(|t| print_type(&t)).unwrap(),
        "[A!]!"
    );
}

/// nesting beyond MAX_DEPTH is an error, not a stack overflow
#[test]
fn deep_nesting() {
    std::thread::Builder::new()
        .stack_size(64 << 20)
        .spawn(|| {
            let n = super::MAX_DEPTH as usize;
            let list = |n: usize| format!("{{ f(a: {}{}) }}", "[".repeat(n), "]".repeat(n));
            let sel = |n: usize| format!("{}{}", "{ a ".repeat(n), "}".repeat(n));
            assert!(parse(list(n - 1).as_bytes()).is_ok());
            assert!(parse(sel(n).as_bytes()).is_ok());
            let e = parse(list(n).as_bytes()).unwrap_err();
            assert_eq!(
                e.message,
                "Syntax Error: Document is nested too deeply. Parsing aborted."
            );
            assert_eq!(e.locs[0].start, 7 + n as u32 - 1);
            assert!(parse(sel(n + 1).as_bytes()).is_err());
            assert!(parse(list(100_000).as_bytes()).is_err());
        })
        .unwrap()
        .join()
        .unwrap();
}
