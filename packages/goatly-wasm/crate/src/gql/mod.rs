//! goatly's GraphQL front end: what graphql-js did for goatly before – lexing and parsing
//! documents, validating them against the schema, coercing variables and arguments, printing,
//! introspection – with graphql-js 16's semantics and messages, so that errors (message,
//! locations) are what graphql-js reported.
//!
//! - `lexer`, `parser`: source text → `ast::Document` (graphql-js' `parse`)
//! - `printer`: AST → text (graphql-js' `print`)
//! - `emit`: the AST in graphql-js' JS form (`info.fieldNodes` & co. of resolvers in JS)
//! - `validate`: graphql-js' `specifiedRules`
//! - `values`: variables, arguments and directive arguments (graphql-js' `getVariableValues`,
//!   `getArgumentValues`, `getDirectiveValues`, `valueFromAST`, `coerceInputValue`)
//! - `scalars`: the built-in scalars' parseValue / parseLiteral, and the calls into JS for the
//!   others
//! - `inspect`: graphql-js' `inspect` of a value (in messages)
//! - `introspect`: the introspection types' fields (`__schema`, `__type`, `__Type.fields`, …)
//! - `print_schema`: graphql-js' `printSchema`

pub mod ast;
pub mod emit;
pub mod front;
pub mod inspect;
pub mod introspect;
pub mod lexer;
pub mod parser;
pub mod print_schema;
pub mod printer;
pub mod scalars;
mod testutil;
pub mod util;
pub mod validate;
pub mod values;

use ast::Loc;

/// A GraphQL error: its message and the nodes it is about (graphql-js' `GraphQLError` with
/// `nodes`), or a position in the source (a syntax error: `Loc::position`).
#[derive(Clone, Debug, PartialEq)]
pub struct Error {
    pub message: String,
    pub locs: Vec<Loc>,
}

impl Error {
    pub fn new(message: impl Into<String>, locs: Vec<Loc>) -> Error {
        Error {
            message: message.into(),
            locs,
        }
    }
}

impl Loc {
    /// a position without a node (syntax errors): its id is u32::MAX
    pub fn position(at: u32) -> Loc {
        Loc {
            id: u32::MAX,
            start: at,
            end: at,
        }
    }
    pub fn is_position(&self) -> bool {
        self.id == u32::MAX
    }
}
