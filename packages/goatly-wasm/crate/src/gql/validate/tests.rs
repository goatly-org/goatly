//! Tests against graphql-js' `validate` (fixtures written by
//! `scripts/gql-fixtures/validate.mjs`: `e` with goatly's rules, `a` with every specified rule
//! when it differs, `t` what validate threw).

use super::{try_validate, Options};
use crate::gql::testutil::json;
use crate::gql::{parser, Error};
use crate::gv::Writer;
use crate::host::{self, Op};
use crate::schema::Schema;
use crate::val::Val;

/// the fixture schemas' custom scalars, as `validate-schemas.mjs` defines them: `Strict`'s
/// parseLiteral throws a GraphQLError, `Odd`'s an Error, `Undef`'s returns undefined, the others
/// (buildSchema's) accept every literal
fn install_host(schema: &Schema) {
    let names: Vec<Vec<u8>> = schema.types.iter().map(|t| t.name.to_vec()).collect();
    host::set_native_host(move |op, req| {
        let mut w = Writer::new();
        match op {
            Op::ParseLiteral => {
                let mut r = crate::gv::Reader::new(req);
                let Ok(Val::Num(t)) = r.val() else {
                    panic!("type")
                };
                match &names[t as usize][..] {
                    b"Strict" => {
                        w.list(4)
                            .bool(false)
                            .str(b"Strict rejects literals")
                            .bool(true);
                        w.val(&Val::Null);
                    }
                    b"Odd" => {
                        w.list(4).bool(false).str(b"odd literal").bool(false);
                        w.val(&Val::Null);
                    }
                    b"Undef" => {
                        w.list(2).bool(true);
                        w.val(&Val::Undef);
                    }
                    _ => {
                        w.list(2).bool(true);
                        w.val(&Val::Bool(true));
                    }
                }
            }
            _ => panic!("unexpected host call {op:?}"),
        }
        w.b
    });
}

fn expected(v: &Val) -> Vec<(String, Vec<(u32, u32)>)> {
    let Val::List(l) = v else { panic!("errors") };
    l.iter().map(expected_error).collect()
}

fn expected_error(e: &Val) -> (String, Vec<(u32, u32)>) {
    let Val::List(e) = e else { panic!("error") };
    let message = String::from_utf8_lossy(e[0].as_str().unwrap()).into_owned();
    let Val::List(locs) = &e[1] else {
        panic!("locs")
    };
    let locs = locs
        .iter()
        .map(|l| match l {
            Val::List(p) => match (&p[0], &p[1]) {
                (Val::Num(a), Val::Num(b)) => (*a as u32, *b as u32),
                _ => panic!(),
            },
            _ => panic!(),
        })
        .collect();
    (message, locs)
}

fn actual(errors: &[Error]) -> Vec<(String, Vec<(u32, u32)>)> {
    errors
        .iter()
        .map(|e| {
            (
                e.message.clone(),
                e.locs.iter().map(|l| (l.start, l.end)).collect(),
            )
        })
        .collect()
}

fn get<'a>(o: &'a crate::val::Obj, k: &str) -> Option<&'a Val> {
    o.get(k.as_bytes())
}

#[test]
fn matches_graphql_js() {
    // (debug builds recurse with large frames)
    std::thread::Builder::new()
        .stack_size(256 << 20)
        .spawn(run_fixtures)
        .unwrap()
        .join()
        .unwrap();
}

fn run_fixtures() {
    let schemas_json = json(include_str!("../fixtures/validate/schemas.json"));
    let Val::Obj(schemas_obj) = &schemas_json else {
        panic!()
    };
    let mut schemas: Vec<(Vec<u8>, Schema)> = Vec::new();
    for (k, v) in schemas_obj.keys.iter().zip(schemas_obj.vals.iter()) {
        schemas.push((k.to_vec(), crate::schema::decode(v).expect("schema")));
    }
    let cases = json(include_str!("../fixtures/validate/cases.json"));
    let Val::List(cases) = cases else { panic!() };
    let mut failures = Vec::new();
    let mut compared = 0;
    for (i, c) in cases.iter().enumerate() {
        let Val::Obj(c) = c else { panic!() };
        let s = get(c, "s").unwrap().as_str().unwrap();
        let q = get(c, "q").unwrap().as_str().unwrap();
        let sch = &schemas.iter().find(|(k, _)| &k[..] == s).unwrap().1;
        let doc = parser::parse(q).unwrap_or_else(|e| panic!("case {i}: {}", e.message));
        install_host(sch);
        // goatly's rules
        let got = try_validate(sch, &doc, &Options::default());
        let (want, got) = match (get(c, "t"), got) {
            (Some(t), Err(e)) => (vec![expected_error(t)], actual(&[e])),
            (Some(t), Ok(errs)) => (vec![expected_error(t)], actual(&errs)),
            (None, Ok(errs)) => (expected(get(c, "e").unwrap()), actual(&errs)),
            (None, Err(e)) => (
                expected(get(c, "e").unwrap()),
                vec![("THROWN ".to_string() + &e.message, vec![])],
            ),
        };
        compared += want.len();
        if want != got {
            failures.push(format!(
                "case {i} ({}): {}\n  want {want:?}\n  got  {got:?}",
                String::from_utf8_lossy(s),
                String::from_utf8_lossy(q)
            ));
        }
        // every specified rule
        if get(c, "t").is_none() {
            let all = Options {
                no_unused_fragments: false,
                ..Options::default()
            };
            let want = match get(c, "a") {
                Some(Val::List(l)) if matches!(l.first(), Some(Val::List(e)) if e[0].as_str() == Some(b"THROWN")) => {
                    None
                }
                Some(a) => Some(expected(a)),
                None => Some(expected(get(c, "e").unwrap())),
            };
            if let (Some(want), Ok(errs)) = (want, try_validate(sch, &doc, &all)) {
                let got = actual(&errs);
                if want != got {
                    failures.push(format!(
                        "case {i} (all rules): {}\n  want {want:?}\n  got  {got:?}",
                        String::from_utf8_lossy(q)
                    ));
                }
            }
        }
    }
    eprintln!("{} cases, {compared} errors compared", cases.len());
    if !failures.is_empty() {
        let n = failures.len();
        failures.truncate(15);
        panic!(
            "{n} differences of {} cases:\n{}",
            cases.len(),
            failures.join("\n")
        );
    }
}
