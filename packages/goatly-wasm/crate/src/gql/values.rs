//! graphql-js' `execution/values.js`, `utilities/valueFromAST.js`, `coerceInputValue.js`.
//! TODO(values agent)
use super::ast::{Argument, Directive, Value, VariableDefinition};
use super::Error;
use crate::schema::{InputValue, Schema, TypeRef};
use crate::val::{Obj, Val};

/// graphql-js' `getVariableValues(schema, varDefNodes, inputs, { maxErrors })`
pub fn variable_values(
    schema: &Schema,
    defs: &[VariableDefinition],
    inputs: &Obj,
    max_errors: usize,
) -> Result<Obj, Vec<Error>> {
    let _ = (schema, defs, inputs, max_errors);
    todo!("values")
}

/// graphql-js' `getArgumentValues(def, node, variableValues)` (of a field or a directive)
pub fn argument_values(
    schema: &Schema,
    defs: &[InputValue],
    args: &[Argument],
    variables: Option<&Obj>,
) -> Result<Obj, Error> {
    let _ = (schema, defs, args, variables);
    todo!("values")
}

/// graphql-js' `getDirectiveValues(directiveDef, node, variableValues)`: the arguments of the
/// first directive named `name` (None: there is none)
pub fn directive_values(
    schema: &Schema,
    name: &[u8],
    directives: &[Directive],
    variables: Option<&Obj>,
) -> Result<Option<Obj>, Error> {
    let _ = (schema, name, directives, variables);
    todo!("values")
}

/// graphql-js' `valueFromAST(valueNode, type, variables)` (None: invalid, graphql-js' undefined)
pub fn value_from_ast(
    schema: &Schema,
    value: &Value,
    ty: &TypeRef,
    variables: Option<&Obj>,
) -> Option<Val> {
    let _ = (schema, value, ty, variables);
    todo!("values")
}
