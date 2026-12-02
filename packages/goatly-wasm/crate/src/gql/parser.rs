//! graphql-js' parser (`language/parser.js`). TODO(parser agent)
use super::ast::Document;
use super::Error;

/// graphql-js' `parse(source)`: the document, or the syntax error (its message starts with
/// "Syntax Error: "; its one loc is a `Loc::position`)
pub fn parse(source: &[u8]) -> Result<Document, Error> {
    let _ = source;
    todo!("parser")
}
