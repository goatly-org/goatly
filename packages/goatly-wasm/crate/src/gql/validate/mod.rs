//! graphql-js' `validate(schema, document, rules)` with its `specifiedRules`. TODO(validation
//! agent)
use super::ast::Document;
use super::Error;
use crate::schema::Schema;

pub struct Options {
    /// leave out NoUnusedFragmentsRule (goatly validates queries without it)
    pub no_unused_fragments: bool,
    /// graphql-js' `maxErrors` (100)
    pub max_errors: usize,
}

impl Default for Options {
    fn default() -> Self {
        Options {
            no_unused_fragments: true,
            max_errors: 100,
        }
    }
}

/// the errors of the document, in graphql-js' order
pub fn validate(schema: &Schema, doc: &Document, options: &Options) -> Vec<Error> {
    let _ = (schema, doc, options);
    todo!("validate")
}
