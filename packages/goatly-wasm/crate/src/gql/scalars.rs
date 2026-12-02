//! The leaf types' parseValue / parseLiteral: the built-in scalars in Rust (graphql-js'
//! `type/scalars.js`, same messages), enums in Rust (`GraphQLEnumType#parseValue` /
//! `#parseLiteral`, with their did-you-mean), goatly's `Date` and every other scalar a call into
//! JS (`host::Op::ParseValue` / `Op::ParseLiteral`).
use super::ast::Value;
use super::inspect::inspect;
use super::printer::print_value;
use super::util::{did_you_mean, suggestion_list};
use crate::gv::{Reader, Writer};
use crate::host::{self, Op};
use crate::json::number_to_string;
use crate::schema::{EnumValue, Ext, Kind, Scalar, Schema, Type};
use crate::val::{Obj, Val};

/// what a parseValue / parseLiteral threw
#[derive(Clone, Debug)]
pub struct Thrown {
    pub message: String,
    /// a GraphQLError (validation reports it as it is)
    pub graphql: bool,
    /// the thrown error itself, when JS threw it (a handle)
    pub error: Option<Val>,
}

impl Thrown {
    fn gql(message: String) -> Thrown {
        Thrown {
            message,
            graphql: true,
            error: None,
        }
    }
}

const MAX_INT: f64 = 2147483647.0;
const MIN_INT: f64 = -2147483648.0;

/// `type.parseLiteral(node, variables)` of a leaf type (a scalar or an enum; `ty`: its index):
/// Ok(Val::Undef) is graphql-js' undefined (invalid)
pub fn parse_literal(
    schema: &Schema,
    ty: u32,
    value: &Value,
    variables: Option<&Obj>,
) -> Result<Val, Thrown> {
    literal(schema, ty, value, variables, true)
}

/// parseLiteral; without `messages` the messages of the errors thrown in Rust are left empty
/// (valueFromAST only needs to know that it threw)
pub(crate) fn literal(
    schema: &Schema,
    ty: u32,
    value: &Value,
    variables: Option<&Obj>,
    messages: bool,
) -> Result<Val, Thrown> {
    let t = schema.ty(ty);
    let fail = |prefix: &str| -> Result<Val, Thrown> {
        Err(Thrown::gql(if messages {
            format!("{prefix}{}", print_value(value))
        } else {
            String::new()
        }))
    };
    if t.kind == Kind::Enum {
        return enum_literal(t, value, messages);
    }
    match t.scalar {
        Scalar::Int => match value {
            Value::Int(text, _) => {
                let n = parse_number(text);
                if !(MIN_INT..=MAX_INT).contains(&n) {
                    return Err(Thrown::gql(format!(
                        "Int cannot represent non 32-bit signed integer value: {}",
                        String::from_utf8_lossy(text)
                    )));
                }
                Ok(Val::Num(n))
            }
            _ => fail("Int cannot represent non-integer value: "),
        },
        Scalar::Float => match value {
            Value::Int(text, _) | Value::Float(text, _) => Ok(Val::Num(parse_number(text))),
            _ => fail("Float cannot represent non numeric value: "),
        },
        Scalar::String => match value {
            Value::String(s) => Ok(Val::Str(s.value.clone())),
            _ => fail("String cannot represent a non string value: "),
        },
        Scalar::Boolean => match value {
            Value::Boolean(b, _) => Ok(Val::Bool(*b)),
            _ => fail("Boolean cannot represent a non boolean value: "),
        },
        Scalar::Id => match value {
            Value::String(s) => Ok(Val::Str(s.value.clone())),
            Value::Int(text, _) => Ok(Val::Str(text.clone())),
            _ => fail("ID cannot represent a non-string and non-integer value: "),
        },
        Scalar::Date | Scalar::Custom => {
            let mut w = Writer::new();
            w.num(ty as f64);
            super::emit::write_value(&mut w, value);
            match variables {
                Some(v) => w.val(&Val::Obj(std::rc::Rc::new(Obj {
                    keys: v.keys.clone(),
                    vals: v.vals.clone(),
                }))),
                None => {
                    w.tag(crate::gv::UNDEF);
                }
            }
            answer(host::call_val(Op::ParseLiteral, &w))
        }
    }
}

/// `parseInt(text, 10)` / `parseFloat(text)` of a GraphQL number literal
fn parse_number(text: &[u8]) -> f64 {
    std::str::from_utf8(text)
        .ok()
        .and_then(|s| s.parse::<f64>().ok())
        .unwrap_or(f64::NAN)
}

/// `type.parseValue(value)` of a leaf type (a scalar or an enum)
pub fn parse_value(schema: &Schema, ty: u32, value: &Val) -> Result<Val, Thrown> {
    let t = schema.ty(ty);
    if t.kind == Kind::Enum {
        return enum_value(t, value);
    }
    let integer = |v: &Val| matches!(v, Val::Num(x) if x.is_finite() && x.trunc() == *x);
    match t.scalar {
        Scalar::Int => {
            if !integer(value) {
                return Err(Thrown::gql(format!(
                    "Int cannot represent non-integer value: {}",
                    inspect(value)
                )));
            }
            let Val::Num(x) = value else { unreachable!() };
            if !(MIN_INT..=MAX_INT).contains(x) {
                let mut s = Vec::new();
                number_to_string(*x, &mut s);
                return Err(Thrown::gql(format!(
                    "Int cannot represent non 32-bit signed integer value: {}",
                    String::from_utf8_lossy(&s)
                )));
            }
            Ok(value.clone())
        }
        Scalar::Float => match value {
            Val::Num(x) if x.is_finite() => Ok(value.clone()),
            _ => Err(Thrown::gql(format!(
                "Float cannot represent non numeric value: {}",
                inspect(value)
            ))),
        },
        Scalar::String => match value {
            Val::Str(_) => Ok(value.clone()),
            _ => Err(Thrown::gql(format!(
                "String cannot represent a non string value: {}",
                inspect(value)
            ))),
        },
        Scalar::Boolean => match value {
            Val::Bool(_) => Ok(value.clone()),
            _ => Err(Thrown::gql(format!(
                "Boolean cannot represent a non boolean value: {}",
                inspect(value)
            ))),
        },
        Scalar::Id => match value {
            Val::Str(_) => Ok(value.clone()),
            Val::Num(x) if integer(value) => {
                let mut s = Vec::new();
                number_to_string(*x, &mut s);
                Ok(Val::Str(s.into()))
            }
            _ => Err(Thrown::gql(format!(
                "ID cannot represent value: {}",
                inspect(value)
            ))),
        },
        Scalar::Date | Scalar::Custom => {
            let mut w = Writer::new();
            w.num(ty as f64);
            w.val(value);
            answer(host::call_val(Op::ParseValue, &w))
        }
    }
}

/// the answer of `Op::ParseValue` / `Op::ParseLiteral` (see there)
fn answer(v: Val) -> Result<Val, Thrown> {
    if let Val::List(l) = &v {
        match &l[..] {
            [Val::Bool(true), value] => return Ok(value.clone()),
            [Val::Bool(false), message, graphql, error] => {
                return Err(Thrown {
                    message: String::from_utf8_lossy(message.as_str().unwrap_or(b"")).into_owned(),
                    graphql: matches!(graphql, Val::Bool(true)),
                    error: Some(error.clone()),
                })
            }
            _ => {}
        }
    }
    Err(Thrown {
        message: String::new(),
        graphql: false,
        error: Some(v),
    })
}

/// an enum value's internal value (`Ext::Js`: from JS, `Op::JsValue`)
pub fn enum_internal(v: &EnumValue) -> Val {
    match &v.value {
        // (graphql-js: a value without one is its name)
        Ext::Val(Val::Undef) => Val::Str(v.name.clone()),
        e => ext_value(e),
    }
}

/// a default value or an internal value (`Ext::Js`: from JS, `Op::JsValue`)
pub fn ext_value(e: &Ext) -> Val {
    match e {
        Ext::Val(v) => v.clone(),
        Ext::Js(i) => {
            let mut w = Writer::new();
            w.num(*i as f64);
            host::call_with(Op::JsValue, &w.b, |out| {
                Reader::new(out).val().unwrap_or(Val::Undef)
            })
        }
    }
}

fn did_you_mean_enum(t: &Type, input: &[u8]) -> String {
    let names: Vec<&[u8]> = t.values.iter().map(|v| &v.name[..]).collect();
    did_you_mean(Some("the enum value"), &suggestion_list(input, &names))
}

fn enum_value(t: &Type, value: &Val) -> Result<Val, Thrown> {
    let name = String::from_utf8_lossy(&t.name);
    let Val::Str(s) = value else {
        let shown = inspect(value);
        return Err(Thrown::gql(format!(
            "Enum \"{name}\" cannot represent non-string value: {shown}.{}",
            did_you_mean_enum(t, shown.as_bytes())
        )));
    };
    match t.enum_value(s) {
        Some(v) => Ok(enum_internal(v)),
        None => Err(Thrown::gql(format!(
            "Value \"{}\" does not exist in \"{name}\" enum.{}",
            String::from_utf8_lossy(s),
            did_you_mean_enum(t, s)
        ))),
    }
}

fn enum_literal(t: &Type, value: &Value, messages: bool) -> Result<Val, Thrown> {
    let name = String::from_utf8_lossy(&t.name);
    let msg = |f: &dyn Fn(String) -> String| -> Thrown {
        if !messages {
            return Thrown::gql(String::new());
        }
        let shown = print_value(value);
        let dym = did_you_mean_enum(t, shown.as_bytes());
        Thrown::gql(format!("{}{dym}", f(shown)))
    };
    let Value::Enum(s, _) = value else {
        return Err(msg(&|shown| {
            format!("Enum \"{name}\" cannot represent non-enum value: {shown}.")
        }));
    };
    match t.enum_value(s) {
        Some(v) => Ok(enum_internal(v)),
        None => Err(msg(&|shown| {
            format!("Value \"{shown}\" does not exist in \"{name}\" enum.")
        })),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gql::inspect::tests::{dec, same};
    use crate::gql::values::tests::{ast_value, fixture, fixture_schema, host_for};

    fn run(key: &[u8], literal: bool, with_errors: bool) {
        let f = fixture();
        let s = fixture_schema(&f);
        host_for(&s, &f);
        let Some(Val::List(cases)) = f.obj.get(key) else {
            panic!()
        };
        let mut n = 0;
        for c in cases.iter() {
            let Val::Obj(c) = c else { panic!() };
            let ty = s
                .type_named(c.get(b"type").unwrap().as_str().unwrap())
                .unwrap();
            let Some(Val::Obj(want)) = c.get(b"result") else {
                panic!()
            };
            let is_error = want.get(b"error").is_some();
            if is_error && literal && !with_errors {
                continue;
            }
            if literal && with_errors && !is_error {
                continue;
            }
            n += 1;
            let (got, label) = if literal {
                let v = ast_value(c.get(b"value").unwrap(), &mut 0);
                (
                    parse_literal(&s, ty, &v, None),
                    format!("{:?}", c.get(b"text")),
                )
            } else {
                let v = dec(c.get(b"input").unwrap());
                (parse_value(&s, ty, &v), format!("{v:?}"))
            };
            let tn = String::from_utf8_lossy(&s.ty(ty).name).into_owned();
            match (got, want.get(b"value"), want.get(b"error")) {
                (Ok(v), Some(w), _) => assert!(same(&v, &dec(w)), "{tn} {label}: {v:?} vs {w:?}"),
                (Err(t), _, Some(m)) => {
                    assert_eq!(t.message.as_bytes(), m.as_str().unwrap(), "{tn} {label}");
                    assert_eq!(
                        t.graphql,
                        matches!(want.get(b"graphql"), Some(Val::Bool(true)))
                    );
                }
                (got, _, _) => panic!("{tn} {label}: {got:?} vs {want:?}"),
            }
        }
        assert!(n > 20);
    }

    #[test]
    fn parse_values() {
        run(b"parseValue", false, false);
    }

    #[test]
    fn parse_literals() {
        run(b"parseLiteral", true, false);
    }

    #[test]
    #[ignore = "the messages print the literal: needs gql::printer::print_value"]
    fn parse_literal_errors() {
        run(b"parseLiteral", true, true);
    }
}
