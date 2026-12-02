//! The GraphQL document AST, as graphql-js 16 parses it (`language/ast.d.ts` there): the same
//! node kinds, fields and order, so that the validator, the printer and the JS form of the AST
//! (`emit.rs`: what resolvers get as `info.fieldNodes`, `info.operation`, …) match graphql-js'.
//!
//! Every node has a `Loc`: its start and end as UTF-16 offsets into the source (what graphql-js'
//! `loc.start` / `loc.end` are) and an id, unique in its document, by which errors and the
//! engine refer to it (the JS form of the AST is indexed by it).
//!
//! Strings (names, values) are WTF-8 bytes, like every string of the engine.

use crate::val::Str;
use std::rc::Rc;

/// a node's location: UTF-16 offsets into the source, and the node's id in its document
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Loc {
    pub id: u32,
    pub start: u32,
    pub end: u32,
}

#[derive(Clone, Debug)]
pub struct Name {
    pub value: Str,
    pub loc: Loc,
}

#[derive(Clone, Debug)]
pub struct Document {
    pub definitions: Vec<Definition>,
    pub loc: Loc,
    /// the number of node ids used (ids are 0..count)
    pub node_count: u32,
    /// the number of lexical tokens read (graphql-js' `tokenCount`)
    pub token_count: u32,
}

#[derive(Clone, Debug)]
pub enum Definition {
    Operation(Rc<OperationDefinition>),
    Fragment(Rc<FragmentDefinition>),
    Schema(SchemaDefinition),
    Type(TypeDefinition),
    Directive(DirectiveDefinition),
    SchemaExtension(SchemaExtension),
    TypeExtension(TypeExtension),
    /// `extend directive @name @dir` (graphql-js' DirectiveExtension)
    DirectiveExtension(DirectiveExtension),
}

impl Definition {
    pub fn loc(&self) -> Loc {
        match self {
            Definition::Operation(d) => d.loc,
            Definition::Fragment(d) => d.loc,
            Definition::Schema(d) => d.loc,
            Definition::Type(d) => d.loc(),
            Definition::Directive(d) => d.loc,
            Definition::SchemaExtension(d) => d.loc,
            Definition::TypeExtension(d) => d.loc(),
            Definition::DirectiveExtension(d) => d.loc,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OperationType {
    Query,
    Mutation,
    Subscription,
}

impl OperationType {
    pub fn as_str(self) -> &'static str {
        match self {
            OperationType::Query => "query",
            OperationType::Mutation => "mutation",
            OperationType::Subscription => "subscription",
        }
    }
}

#[derive(Clone, Debug)]
pub struct OperationDefinition {
    pub description: Option<StringValue>,
    pub operation: OperationType,
    pub name: Option<Name>,
    pub variable_definitions: Vec<VariableDefinition>,
    pub directives: Vec<Directive>,
    pub selection_set: SelectionSet,
    pub loc: Loc,
}

#[derive(Clone, Debug)]
pub struct VariableDefinition {
    pub description: Option<StringValue>,
    pub variable: Variable,
    pub ty: Type,
    pub default_value: Option<Value>,
    pub directives: Vec<Directive>,
    pub loc: Loc,
}

#[derive(Clone, Debug)]
pub struct Variable {
    pub name: Name,
    pub loc: Loc,
}

#[derive(Clone, Debug)]
pub struct SelectionSet {
    pub selections: Vec<Selection>,
    pub loc: Loc,
}

#[derive(Clone, Debug)]
pub enum Selection {
    Field(Rc<Field>),
    FragmentSpread(FragmentSpread),
    InlineFragment(InlineFragment),
}

impl Selection {
    pub fn loc(&self) -> Loc {
        match self {
            Selection::Field(f) => f.loc,
            Selection::FragmentSpread(f) => f.loc,
            Selection::InlineFragment(f) => f.loc,
        }
    }
    pub fn directives(&self) -> &[Directive] {
        match self {
            Selection::Field(f) => &f.directives,
            Selection::FragmentSpread(f) => &f.directives,
            Selection::InlineFragment(f) => &f.directives,
        }
    }
}

#[derive(Clone, Debug)]
pub struct Field {
    pub alias: Option<Name>,
    pub name: Name,
    pub arguments: Vec<Argument>,
    pub directives: Vec<Directive>,
    pub selection_set: Option<SelectionSet>,
    pub loc: Loc,
}

impl Field {
    /// the response key: the alias, else the name
    pub fn response_key(&self) -> &Str {
        match &self.alias {
            Some(a) => &a.value,
            None => &self.name.value,
        }
    }
}

#[derive(Clone, Debug)]
pub struct Argument {
    pub name: Name,
    pub value: Value,
    pub loc: Loc,
}

#[derive(Clone, Debug)]
pub struct FragmentSpread {
    pub name: Name,
    pub directives: Vec<Directive>,
    pub loc: Loc,
}

#[derive(Clone, Debug)]
pub struct InlineFragment {
    pub type_condition: Option<NamedType>,
    pub directives: Vec<Directive>,
    pub selection_set: SelectionSet,
    pub loc: Loc,
}

#[derive(Clone, Debug)]
pub struct FragmentDefinition {
    pub description: Option<StringValue>,
    pub name: Name,
    pub type_condition: NamedType,
    pub directives: Vec<Directive>,
    pub selection_set: SelectionSet,
    pub loc: Loc,
}

#[derive(Clone, Debug)]
pub struct StringValue {
    /// the string's value (escapes and block string indentation processed)
    pub value: Str,
    pub block: bool,
    pub loc: Loc,
}

#[derive(Clone, Debug)]
pub enum Value {
    Variable(Variable),
    /// the literal's text
    Int(Str, Loc),
    /// the literal's text
    Float(Str, Loc),
    String(StringValue),
    Boolean(bool, Loc),
    Null(Loc),
    Enum(Str, Loc),
    List(Vec<Value>, Loc),
    Object(Vec<ObjectField>, Loc),
}

impl Value {
    pub fn loc(&self) -> Loc {
        match self {
            Value::Variable(v) => v.loc,
            Value::String(s) => s.loc,
            Value::Int(_, l)
            | Value::Float(_, l)
            | Value::Boolean(_, l)
            | Value::Null(l)
            | Value::Enum(_, l)
            | Value::List(_, l)
            | Value::Object(_, l) => *l,
        }
    }
}

#[derive(Clone, Debug)]
pub struct ObjectField {
    pub name: Name,
    pub value: Value,
    pub loc: Loc,
}

#[derive(Clone, Debug)]
pub struct Directive {
    pub name: Name,
    pub arguments: Vec<Argument>,
    pub loc: Loc,
}

#[derive(Clone, Debug)]
pub struct NamedType {
    pub name: Name,
    pub loc: Loc,
}

#[derive(Clone, Debug)]
pub enum Type {
    Named(NamedType),
    List(Box<Type>, Loc),
    NonNull(Box<Type>, Loc),
}

impl Type {
    pub fn loc(&self) -> Loc {
        match self {
            Type::Named(n) => n.loc,
            Type::List(_, l) | Type::NonNull(_, l) => *l,
        }
    }
    /// the named type at the bottom
    pub fn named(&self) -> &NamedType {
        match self {
            Type::Named(n) => n,
            Type::List(t, _) | Type::NonNull(t, _) => t.named(),
        }
    }
}

// ---- type system definitions (parsed like graphql-js does; not executable) -------------------

#[derive(Clone, Debug)]
pub struct SchemaDefinition {
    pub description: Option<StringValue>,
    pub directives: Vec<Directive>,
    pub operation_types: Vec<OperationTypeDefinition>,
    pub loc: Loc,
}

#[derive(Clone, Debug)]
pub struct OperationTypeDefinition {
    pub operation: OperationType,
    pub ty: NamedType,
    pub loc: Loc,
}

#[derive(Clone, Debug)]
pub struct SchemaExtension {
    pub directives: Vec<Directive>,
    pub operation_types: Vec<OperationTypeDefinition>,
    pub loc: Loc,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TypeKind {
    Scalar,
    Object,
    Interface,
    Union,
    Enum,
    InputObject,
}

/// a type definition: what applies to its kind is filled, the rest is empty
#[derive(Clone, Debug)]
pub struct TypeDefinition {
    pub kind: TypeKind,
    pub description: Option<StringValue>,
    pub name: Name,
    /// object and interface types
    pub interfaces: Vec<NamedType>,
    pub directives: Vec<Directive>,
    /// object and interface types
    pub fields: Vec<FieldDefinition>,
    /// union types
    pub types: Vec<NamedType>,
    /// enum types
    pub values: Vec<EnumValueDefinition>,
    /// input object types
    pub input_fields: Vec<InputValueDefinition>,
    pub loc: Loc,
}

impl TypeDefinition {
    pub fn loc(&self) -> Loc {
        self.loc
    }
}

/// a type extension (`extend type …`): like TypeDefinition, without a description
#[derive(Clone, Debug)]
pub struct TypeExtension {
    pub kind: TypeKind,
    pub name: Name,
    pub interfaces: Vec<NamedType>,
    pub directives: Vec<Directive>,
    pub fields: Vec<FieldDefinition>,
    pub types: Vec<NamedType>,
    pub values: Vec<EnumValueDefinition>,
    pub input_fields: Vec<InputValueDefinition>,
    pub loc: Loc,
}

impl TypeExtension {
    pub fn loc(&self) -> Loc {
        self.loc
    }
}

#[derive(Clone, Debug)]
pub struct FieldDefinition {
    pub description: Option<StringValue>,
    pub name: Name,
    pub arguments: Vec<InputValueDefinition>,
    pub ty: Type,
    pub directives: Vec<Directive>,
    pub loc: Loc,
}

#[derive(Clone, Debug)]
pub struct InputValueDefinition {
    pub description: Option<StringValue>,
    pub name: Name,
    pub ty: Type,
    pub default_value: Option<Value>,
    pub directives: Vec<Directive>,
    pub loc: Loc,
}

#[derive(Clone, Debug)]
pub struct EnumValueDefinition {
    pub description: Option<StringValue>,
    pub name: Name,
    pub directives: Vec<Directive>,
    pub loc: Loc,
}

#[derive(Clone, Debug)]
pub struct DirectiveDefinition {
    pub description: Option<StringValue>,
    pub name: Name,
    pub arguments: Vec<InputValueDefinition>,
    pub repeatable: bool,
    /// (graphql-js' experimentalDirectivesOnDirectiveDefinitions: always empty here)
    pub directives: Vec<Directive>,
    pub locations: Vec<Name>,
    pub loc: Loc,
}

#[derive(Clone, Debug)]
pub struct DirectiveExtension {
    pub name: Name,
    pub directives: Vec<Directive>,
    pub loc: Loc,
}
