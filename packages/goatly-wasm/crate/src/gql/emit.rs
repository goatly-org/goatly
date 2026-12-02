//! The AST in graphql-js' JS form, as GV (`gv.rs`). TODO(parser agent)
use super::ast::{Document, Value};
use crate::gv::Writer;

/// writes the document as graphql-js' DocumentNode
pub fn write_document(w: &mut Writer, doc: &Document) {
    let _ = (w, doc);
    todo!("emit")
}
/// writes a value node as graphql-js' ValueNode
pub fn write_value(w: &mut Writer, v: &Value) {
    let _ = (w, v);
    todo!("emit")
}
