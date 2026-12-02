//! The introspection fields (`__schema`, `__type`, and the fields of `__Schema`, `__Type`,
//! `__Field`, `__InputValue`, `__EnumValue`, `__Directive`), as graphql-js' `type/introspection.js`
//! resolves them. TODO(values agent)
use crate::schema::{Field, Schema};
use crate::val::{Obj, Val};

/// the value of introspection field `field` of type `parent` on `source` with `args`
pub fn resolve(
    schema: &Schema,
    parent: u32,
    field: &Field,
    source: &Val,
    args: &Obj,
) -> Result<Val, String> {
    let _ = (schema, parent, field, source, args);
    todo!("introspect")
}
