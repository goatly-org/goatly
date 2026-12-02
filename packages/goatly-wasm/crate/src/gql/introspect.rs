//! The introspection fields (`__schema`, `__type`, and the fields of `__Schema`, `__Type`,
//! `__Field`, `__InputValue`, `__EnumValue`, `__Directive`), as graphql-js' `type/introspection.js`
//! resolves them: the same values, in the same order (types in the type map's order, fields,
//! arguments, enum values in definition order, deprecated ones left out unless
//! `includeDeprecated`).
//!
//! ## The values
//!
//! The objects these fields return (graphql-js returns the schema, a type, a field…) are plain
//! objects with one key, [`KEY`] (`"\0intro"`, which no GraphQL name can be), whose value is a
//! list of numbers saying what they are; `resolve` reads them back as the source of the next
//! level:
//!
//! | value | what |
//! |---|---|
//! | `[0]` | the schema |
//! | `[1, type, w…]` | a type reference: the named type's index, then its wrappers from the outside in (0: non-null, 1: list): `[Foo!]` is `[1, foo, 1, 0]` |
//! | `[2, type, field]` | a field (its index in `Type.fields`) |
//! | `[3, type, field, arg]` | an argument of a field |
//! | `[4, type, field]` | an input object type's field (its index in `Type.input_fields`) |
//! | `[5, directive, arg]` | an argument of a directive (its index in `Schema.directives`) |
//! | `[6, type, value]` | an enum value |
//! | `[7, directive]` | a directive |
//!
//! Leaves are what graphql-js' resolvers return: strings, booleans, null (where they return
//! undefined too); `__Type.kind` is the `__TypeKind` value's name (its internal value is its
//! name), `__Directive.locations` the `__DirectiveLocation` names.
use crate::schema::{Field, InputValue, Kind, Schema, TypeRef};
use crate::val::{Obj, Str, Val};
use std::rc::Rc;

/// the key of an introspection value
pub const KEY: &[u8] = b"\0intro";

const SCHEMA: u32 = 0;
const TYPE: u32 = 1;
const FIELD: u32 = 2;
const ARG: u32 = 3;
const INPUT_FIELD: u32 = 4;
const DIRECTIVE_ARG: u32 = 5;
const ENUM_VALUE: u32 = 6;
const DIRECTIVE: u32 = 7;

fn value(parts: &[u32]) -> Val {
    let mut o = Obj::default();
    o.push(
        KEY,
        Val::List(parts.iter().map(|&x| Val::Num(x as f64)).collect()),
    );
    Val::Obj(Rc::new(o))
}

/// the schema as introspection's value (what `__schema` returns)
pub fn schema_value() -> Val {
    value(&[SCHEMA])
}

/// a type reference as introspection's value
pub fn type_value(ty: &TypeRef) -> Val {
    let mut wrappers = Vec::new();
    let mut t = ty;
    let named = loop {
        match t {
            TypeRef::Named(n) => break *n,
            TypeRef::NonNull(i) => {
                wrappers.push(0);
                t = i;
            }
            TypeRef::List(i) => {
                wrappers.push(1);
                t = i;
            }
        }
    };
    let mut parts = vec![TYPE, named];
    parts.extend(wrappers);
    value(&parts)
}

/// what an introspection value is (None: it isn't one)
pub fn decode(v: &Val) -> Option<Vec<u32>> {
    let Val::Obj(o) = v else { return None };
    if o.keys.len() != 1 || &o.keys[0][..] != KEY {
        return None;
    }
    match &o.vals[0] {
        Val::List(l) => l
            .iter()
            .map(|x| match x {
                Val::Num(n) => Some(*n as u32),
                _ => None,
            })
            .collect(),
        _ => None,
    }
}

fn opt(s: &Option<Str>) -> Val {
    match s {
        Some(s) => Val::Str(s.clone()),
        None => Val::Null,
    }
}

fn list(items: impl Iterator<Item = Val>) -> Val {
    Val::List(items.collect())
}

fn include_deprecated(args: &Obj) -> bool {
    args.get(b"includeDeprecated")
        .is_some_and(crate::jsv::truthy)
}

/// the value of introspection field `field` of type `parent` on `source` with `args` (the
/// coerced arguments)
pub fn resolve(
    schema: &Schema,
    parent: u32,
    field: &Field,
    source: &Val,
    args: &Obj,
) -> Result<Val, String> {
    let name = &field.name[..];
    if field.meta {
        match name {
            b"__schema" => return Ok(schema_value()),
            b"__type" => {
                return Ok(match args.get(b"name") {
                    Some(Val::Str(n)) => match schema.type_named(n) {
                        Some(t) => value(&[TYPE, t]),
                        None => Val::Null,
                    },
                    _ => Val::Null,
                })
            }
            _ => {}
        }
    }
    let unknown = || {
        format!(
            "goatly: no introspection field {}.{}",
            String::from_utf8_lossy(&schema.ty(parent).name),
            String::from_utf8_lossy(name)
        )
    };
    let parts = decode(source).ok_or_else(unknown)?;
    let dep = include_deprecated(args);
    let at = |i: usize| parts.get(i).copied().unwrap_or(0);
    Ok(match at(0) {
        SCHEMA => match name {
            b"description" => opt(&schema.description),
            b"types" => list((0..schema.types.len() as u32).map(|t| value(&[TYPE, t]))),
            b"queryType" => value(&[TYPE, schema.query]),
            b"mutationType" => schema.mutation.map_or(Val::Null, |t| value(&[TYPE, t])),
            b"subscriptionType" => schema.subscription.map_or(Val::Null, |t| value(&[TYPE, t])),
            b"directives" => list(
                schema
                    .directives
                    .iter()
                    .enumerate()
                    .filter(|(_, d)| dep || d.deprecation.is_none())
                    .map(|(i, _)| value(&[DIRECTIVE, i as u32])),
            ),
            _ => return Err(unknown()),
        },
        TYPE => type_field(schema, &parts[1..], name, dep).ok_or_else(unknown)?,
        FIELD => {
            let (t, f) = (at(1), at(2));
            let fd = &schema.ty(t).fields[f as usize];
            match name {
                b"name" => Val::Str(fd.name.clone()),
                b"description" => opt(&fd.description),
                b"args" => list(
                    fd.args
                        .iter()
                        .enumerate()
                        .filter(|(_, a)| dep || a.deprecation.is_none())
                        .map(|(i, _)| value(&[ARG, t, f, i as u32])),
                ),
                b"type" => type_value(&fd.ty),
                b"isDeprecated" => Val::Bool(fd.deprecation.is_some()),
                b"deprecationReason" => opt(&fd.deprecation),
                _ => return Err(unknown()),
            }
        }
        ARG | INPUT_FIELD | DIRECTIVE_ARG => {
            let iv: &InputValue = match at(0) {
                ARG => &schema.ty(at(1)).fields[at(2) as usize].args[at(3) as usize],
                INPUT_FIELD => &schema.ty(at(1)).input_fields[at(2) as usize],
                _ => &schema.directives[at(1) as usize].args[at(2) as usize],
            };
            match name {
                b"name" => Val::Str(iv.name.clone()),
                b"description" => opt(&iv.description),
                b"type" => type_value(&iv.ty),
                b"defaultValue" => opt(&iv.default_text),
                b"isDeprecated" => Val::Bool(iv.deprecation.is_some()),
                b"deprecationReason" => opt(&iv.deprecation),
                _ => return Err(unknown()),
            }
        }
        ENUM_VALUE => {
            let ev = &schema.ty(at(1)).values[at(2) as usize];
            match name {
                b"name" => Val::Str(ev.name.clone()),
                b"description" => opt(&ev.description),
                b"isDeprecated" => Val::Bool(ev.deprecation.is_some()),
                b"deprecationReason" => opt(&ev.deprecation),
                _ => return Err(unknown()),
            }
        }
        DIRECTIVE => {
            let d = at(1);
            let dd = &schema.directives[d as usize];
            match name {
                b"name" => Val::Str(dd.name.clone()),
                b"description" => opt(&dd.description),
                b"isRepeatable" => Val::Bool(dd.repeatable),
                b"locations" => list(dd.locations.iter().map(|l| Val::Str(l.clone()))),
                b"args" => list(
                    dd.args
                        .iter()
                        .enumerate()
                        .filter(|(_, a)| dep || a.deprecation.is_none())
                        .map(|(i, _)| value(&[DIRECTIVE_ARG, d, i as u32])),
                ),
                b"isDeprecated" => Val::Bool(dd.deprecation.is_some()),
                b"deprecationReason" => opt(&dd.deprecation),
                _ => return Err(unknown()),
            }
        }
        _ => return Err(unknown()),
    })
}

/// a field of `__Type`: `r` is `[type, wrappers…]`
fn type_field(schema: &Schema, r: &[u32], name: &[u8], dep: bool) -> Option<Val> {
    let t = *r.first()?;
    if r.len() > 1 {
        // a list or non-null type
        return Some(match name {
            b"kind" => Val::str(if r[1] == 0 { b"NON_NULL" } else { b"LIST" }),
            b"ofType" => {
                let mut parts = vec![TYPE, t];
                parts.extend_from_slice(&r[2..]);
                value(&parts)
            }
            b"name" | b"description" | b"specifiedByURL" | b"fields" | b"interfaces"
            | b"possibleTypes" | b"enumValues" | b"inputFields" | b"isOneOf" => Val::Null,
            _ => return None,
        });
    }
    let td = schema.ty(t);
    let types = |l: &[u32]| list(l.iter().map(|&i| value(&[TYPE, i])));
    Some(match name {
        b"kind" => Val::str(match td.kind {
            Kind::Scalar => b"SCALAR" as &[u8],
            Kind::Object => b"OBJECT",
            Kind::Interface => b"INTERFACE",
            Kind::Union => b"UNION",
            Kind::Enum => b"ENUM",
            Kind::Input => b"INPUT_OBJECT",
        }),
        b"name" => Val::Str(td.name.clone()),
        b"description" => opt(&td.description),
        b"specifiedByURL" => match td.kind {
            Kind::Scalar => opt(&td.specified_by),
            _ => Val::Null,
        },
        b"fields" => match td.kind {
            Kind::Object | Kind::Interface => list(
                td.fields
                    .iter()
                    .enumerate()
                    .filter(|(_, f)| !f.meta && (dep || f.deprecation.is_none()))
                    .map(|(i, _)| value(&[FIELD, t, i as u32])),
            ),
            _ => Val::Null,
        },
        b"interfaces" => match td.kind {
            Kind::Object | Kind::Interface => types(&td.interfaces),
            _ => Val::Null,
        },
        b"possibleTypes" => match td.kind {
            Kind::Interface | Kind::Union => types(&td.possible),
            _ => Val::Null,
        },
        b"enumValues" => match td.kind {
            Kind::Enum => list(
                td.values
                    .iter()
                    .enumerate()
                    .filter(|(_, v)| dep || v.deprecation.is_none())
                    .map(|(i, _)| value(&[ENUM_VALUE, t, i as u32])),
            ),
            _ => Val::Null,
        },
        b"inputFields" => match td.kind {
            Kind::Input => list(
                td.input_fields
                    .iter()
                    .enumerate()
                    .filter(|(_, f)| dep || f.deprecation.is_none())
                    .map(|(i, _)| value(&[INPUT_FIELD, t, i as u32])),
            ),
            _ => Val::Null,
        },
        b"ofType" => Val::Null,
        b"isOneOf" => match td.kind {
            Kind::Input => Val::Bool(td.one_of),
            _ => Val::Null,
        },
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gql::testutil::json;

    fn g<'a>(v: &'a Val, k: &[u8]) -> &'a Val {
        match v {
            Val::Obj(o) => o.get(k).unwrap_or(&Val::Undef),
            _ => panic!("not an object"),
        }
    }

    /// the coerced arguments of an introspection field (includeDeprecated: `dep`)
    fn args_of(f: &Field, dep: bool, name: Option<&[u8]>) -> Obj {
        let mut o = Obj::default();
        for a in &f.args {
            match &a.name[..] {
                b"includeDeprecated" => o.push(&a.name, Val::Bool(dep)),
                b"name" => o.push(&a.name, Val::str(name.unwrap())),
                _ => {}
            }
        }
        o
    }

    /// completes `field` of `parent` on `source` like the executor, the selections being the
    /// keys of `want` (and compares)
    fn complete(
        schema: &Schema,
        ty: &TypeRef,
        v: Val,
        want: &Val,
        dep: &dyn Fn(&[u8]) -> bool,
        path: &str,
    ) {
        match (ty, &v) {
            (TypeRef::NonNull(i), _) => complete(schema, i, v, want, dep, path),
            (_, Val::Null) => assert!(matches!(want, Val::Null), "{path}: null vs {want:?}"),
            (TypeRef::List(i), Val::List(items)) => {
                let Val::List(w) = want else {
                    panic!("{path}: a list vs {want:?}")
                };
                assert_eq!(items.len(), w.len(), "{path}: list length");
                for (n, (x, y)) in items.iter().zip(w.iter()).enumerate() {
                    complete(schema, i, x.clone(), y, dep, &format!("{path}[{n}]"));
                }
            }
            (TypeRef::Named(t), _) if schema.ty(*t).kind == Kind::Object => {
                let Val::Obj(w) = want else {
                    panic!("{path}: an object vs {want:?}")
                };
                for (k, y) in w.keys.iter().zip(w.vals.iter()) {
                    let f = schema.ty(*t).field(k).unwrap();
                    let r = resolve(schema, *t, f, &v, &args_of(f, dep(k), None)).unwrap();
                    let p = format!("{path}.{}", String::from_utf8_lossy(k));
                    complete(schema, &f.ty, r, y, dep, &p);
                }
            }
            (TypeRef::Named(_), _) => {
                assert!(crate::jsv::strict_eq(&v, want), "{path}: {v:?} vs {want:?}")
            }
            _ => panic!("{path}: {v:?}"),
        }
    }

    #[test]
    fn fixtures() {
        let Val::List(cases) = json(include_str!("fixtures/values/introspection.json")) else {
            panic!()
        };
        for c in cases.iter() {
            let name = String::from_utf8_lossy(g(c, b"name").as_str().unwrap()).into_owned();
            let schema = crate::schema::decode(g(c, b"ir")).unwrap();
            let Val::List(results) = g(c, b"results") else {
                panic!()
            };
            let q = schema.query;
            for r in results.iter() {
                let query = String::from_utf8_lossy(g(r, b"query").as_str().unwrap()).into_owned();
                let data = g(r, b"data");
                let all = matches!(g(r, b"deprecated"), Val::Bool(true));
                let label = format!("{name} {query} {all}");
                if query == "types" {
                    // aliases: user, nope, query, root, str, ti
                    let Val::Obj(d) = data else { panic!() };
                    for (alias, want) in d.keys.iter().zip(d.vals.iter()) {
                        let tname: &[u8] = match &alias[..] {
                            b"user" => b"User",
                            b"nope" => b"Nope",
                            b"query" => b"Query",
                            b"root" => b"Root",
                            b"str" => b"String",
                            _ => b"__Type",
                        };
                        let f = schema.ty(q).field(b"__type").unwrap();
                        let v =
                            resolve(&schema, q, f, &Val::Undef, &args_of(f, false, Some(tname)))
                                .unwrap();
                        let dep = matches!(&alias[..], b"query" | b"root");
                        let p = format!("{label} {}", String::from_utf8_lossy(alias));
                        complete(&schema, &f.ty, v, want, &|_| dep, &p);
                    }
                    continue;
                }
                let f = schema.ty(q).field(b"__schema").unwrap();
                let v = resolve(&schema, q, f, &Val::Undef, &Obj::default()).unwrap();
                // (the introspection query: `directives` without includeDeprecated)
                let intro = query == "introspection";
                let dep = move |k: &[u8]| all && !(intro && k == b"directives");
                complete(&schema, &f.ty, v, g(data, b"__schema"), &dep, &label);
            }
        }
    }

    #[test]
    fn values_round_trip() {
        let t = TypeRef::NonNull(Rc::new(TypeRef::List(Rc::new(TypeRef::Named(3)))));
        assert_eq!(decode(&type_value(&t)), Some(vec![TYPE, 3, 0, 1]));
        assert_eq!(decode(&schema_value()), Some(vec![SCHEMA]));
        assert_eq!(decode(&Val::Null), None);
    }
}
