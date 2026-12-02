//! graphql-js' ValuesOfCorrectTypeRule: literal values against the input type of their position
//! (a leaf type's literal by its `parseLiteral`: the enum's here, the scalars' in
//! `gql::scalars`).

use super::typeinfo::*;
use super::{s, Cx, Node, Res, Rule};
use crate::fx::Map as HashMap;
use crate::gql::ast::*;
use crate::gql::printer::print_value;
use crate::gql::util::{did_you_mean, suggestion_list};
use crate::schema::{Ext, Kind, TypeRef};
use crate::val::Val;

pub(crate) struct ValuesOfCorrectType;

impl<'a> Rule<'a> for ValuesOfCorrectType {
    fn enter(&mut self, cx: &mut Cx<'a>, n: Node<'a>, _: &[Node<'a>]) -> Res<bool> {
        let schema = cx.schema;
        let v = match n {
            Node::Value(v) => v,
            Node::ObjectField(f) => {
                let parent = named_of_kind_any(schema, cx.ti.parent_input_type(), Kind::Input);
                if let (None, Some(parent)) = (cx.ti.input_type(), parent) {
                    let pt = schema.ty(parent);
                    let names: Vec<&[u8]> = pt.input_fields.iter().map(|f| &f.name[..]).collect();
                    let suggestions = suggestion_list(&f.name.value, &names);
                    cx.report(
                        format!(
                            "Field \"{}\" is not defined by type \"{}\".{}",
                            s(&f.name.value),
                            s(&pt.name),
                            did_you_mean(None, &suggestions)
                        ),
                        vec![f.loc],
                    )?;
                }
                return Ok(true);
            }
            _ => return Ok(true),
        };
        match v {
            Value::List(..) => {
                let ty = cx.ti.parent_input_type().map(nullable);
                if !matches!(ty, Some(TypeRef::List(_))) {
                    is_valid_value_node(cx, v)?;
                    return Ok(false);
                }
            }
            Value::Object(fields, loc) => {
                let ty = named_of_kind_any(schema, cx.ti.input_type(), Kind::Input);
                let ty = match ty {
                    Some(t) => t,
                    None => {
                        is_valid_value_node(cx, v)?;
                        return Ok(false);
                    }
                };
                // graphql-js' keyMap: the last field of a name, at its first position
                let mut map: Vec<(&'a [u8], &'a ObjectField)> = Vec::new();
                let mut index: HashMap<&'a [u8], usize> = HashMap::default();
                for f in fields {
                    match index.get(&f.name.value[..]) {
                        Some(&i) => map[i].1 = f,
                        None => {
                            index.insert(&f.name.value, map.len());
                            map.push((&f.name.value, f));
                        }
                    }
                }
                let t = schema.ty(ty);
                for def in &t.input_fields {
                    if !index.contains_key(&def.name[..]) && def.is_required() {
                        cx.report(
                            format!(
                                "Field \"{}.{}\" of required type \"{}\" was not provided.",
                                s(&t.name),
                                s(&def.name),
                                type_str(schema, &def.ty)
                            ),
                            vec![*loc],
                        )?;
                    }
                }
                if t.one_of {
                    if map.len() != 1 {
                        cx.report(
                            format!(
                                "OneOf Input Object \"{}\" must specify exactly one key.",
                                s(&t.name)
                            ),
                            vec![*loc],
                        )?;
                    } else if matches!(map[0].1.value, Value::Null(_)) {
                        cx.report(
                            format!("Field \"{}.{}\" must be non-null.", s(&t.name), s(map[0].0)),
                            vec![*loc],
                        )?;
                    }
                }
            }
            Value::Null(loc) => {
                if let Some(t @ TypeRef::NonNull(_)) = cx.ti.input_type() {
                    cx.report(
                        format!(
                            "Expected value of type \"{}\", found null.",
                            type_str(schema, t)
                        ),
                        vec![*loc],
                    )?;
                }
            }
            Value::Enum(..)
            | Value::Int(..)
            | Value::Float(..)
            | Value::String(..)
            | Value::Boolean(..) => {
                is_valid_value_node(cx, v)?;
            }
            Value::Variable(_) => {}
        }
        Ok(true)
    }
}

/// `isInputObjectType(getNamedType(type))`
fn named_of_kind_any(
    schema: &crate::schema::Schema,
    t: Option<&TypeRef>,
    kind: Kind,
) -> Option<u32> {
    t.map(|t| t.named()).filter(|&i| schema.ty(i).kind == kind)
}

/// what a leaf type's `parseLiteral` did
enum Parsed {
    Valid,
    Invalid,
    /// threw a GraphQLError (its message)
    GraphQL(String),
    /// threw another error (its message)
    Other(String),
}

/// graphql-js' isValidValueNode
fn is_valid_value_node(cx: &mut Cx, node: &Value) -> Res<()> {
    let schema = cx.schema;
    let location = match cx.ti.input_type() {
        Some(t) => t.clone(),
        None => return Ok(()),
    };
    let named = location.named();
    let t = schema.ty(named);
    let type_str = || type_str(schema, &location);
    if !t.is_leaf() {
        return cx.report(
            format!(
                "Expected value of type \"{}\", found {}.",
                type_str(),
                print_value(node)
            ),
            vec![node.loc()],
        );
    }
    let parsed = if t.kind == Kind::Enum {
        // GraphQLEnumType.parseLiteral
        match node {
            Value::Enum(name, _) => match t.enum_value(name) {
                Some(ev) => match &ev.value {
                    Ext::Val(Val::Undef) => Parsed::Invalid,
                    _ => Parsed::Valid,
                },
                None => {
                    let printed = print_value(node);
                    Parsed::GraphQL(format!(
                        "Value \"{printed}\" does not exist in \"{}\" enum.{}",
                        s(&t.name),
                        did_you_mean_enum_value(t, &printed)
                    ))
                }
            },
            _ => {
                let printed = print_value(node);
                Parsed::GraphQL(format!(
                    "Enum \"{}\" cannot represent non-enum value: {printed}.{}",
                    s(&t.name),
                    did_you_mean_enum_value(t, &printed)
                ))
            }
        }
    } else {
        match crate::gql::scalars::parse_literal(schema, named, node, None) {
            Ok(Val::Undef) => Parsed::Invalid,
            Ok(_) => Parsed::Valid,
            Err(e) if e.graphql => Parsed::GraphQL(e.message),
            Err(e) => Parsed::Other(e.message),
        }
    };
    match parsed {
        Parsed::Valid => Ok(()),
        Parsed::Invalid => cx.report(
            format!(
                "Expected value of type \"{}\", found {}.",
                type_str(),
                print_value(node)
            ),
            vec![node.loc()],
        ),
        Parsed::GraphQL(message) => cx.report(message, vec![node.loc()]),
        Parsed::Other(message) => cx.report(
            format!(
                "Expected value of type \"{}\", found {}; {message}",
                type_str(),
                print_value(node)
            ),
            vec![node.loc()],
        ),
    }
}

/// graphql-js' didYouMeanEnumValue
fn did_you_mean_enum_value(t: &crate::schema::Type, unknown: &str) -> String {
    let names: Vec<&[u8]> = t.values.iter().map(|v| &v.name[..]).collect();
    did_you_mean(
        Some("the enum value"),
        &suggestion_list(unknown.as_bytes(), &names),
    )
}
