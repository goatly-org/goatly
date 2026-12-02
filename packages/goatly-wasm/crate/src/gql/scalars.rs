//! The scalars' parseValue / parseLiteral: the built-in ones in Rust (graphql-js'
//! `type/scalars.js`), goatly's `Date` and every other scalar a call into JS. TODO(values agent)
use super::ast::Value;
use crate::schema::Schema;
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

/// `type.parseLiteral(node, variables)` of a scalar type (`ty`: its index): Ok(Val::Undef) is
/// graphql-js' undefined (invalid)
pub fn parse_literal(
    schema: &Schema,
    ty: u32,
    value: &Value,
    variables: Option<&Obj>,
) -> Result<Val, Thrown> {
    let _ = (schema, ty, value, variables);
    todo!("scalars")
}

/// `type.parseValue(value)` of a scalar type
pub fn parse_value(schema: &Schema, ty: u32, value: &Val) -> Result<Val, Thrown> {
    let _ = (schema, ty, value);
    todo!("scalars")
}
