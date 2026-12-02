//! graphql-js' printer (`language/printer.js`, `printString.js`, `blockString.js`'s
//! printBlockString). TODO(parser agent)
use super::ast::{Definition, Document, Type, Value};

/// graphql-js' `print(document)`
pub fn print_document(doc: &Document) -> String {
    let _ = doc;
    todo!("printer")
}
/// graphql-js' `print(definition)`
pub fn print_definition(def: &Definition) -> String {
    let _ = def;
    todo!("printer")
}
/// graphql-js' `print(valueNode)`
pub fn print_value(v: &Value) -> String {
    let _ = v;
    todo!("printer")
}
/// graphql-js' `print(typeNode)`
pub fn print_type(t: &Type) -> String {
    let _ = t;
    todo!("printer")
}
/// graphql-js' `printString(str)`: a JSON-like quoted string
pub fn print_string(s: &[u8]) -> String {
    let _ = s;
    todo!("printer")
}
/// graphql-js' `printBlockString(value, { minimize })`
pub fn print_block_string(s: &[u8], minimize: bool) -> String {
    let _ = (s, minimize);
    todo!("printer")
}
