//! graphql-js' parser (`language/parser.js`), with its default options: the same grammar, the
//! same errors at the same positions (the token where it fails). Tokens are read lazily, as
//! graphql-js does, so that a lexical error after a parse error isn't reported instead.
//!
//! Node ids are given in graphql-js' order of node creation (a node when it is complete: its
//! children first), the document last.
use super::ast::*;
use super::lexer::{syntax_error, Lexer, Token, TokenKind as K};
use super::Error;
use crate::val::Str;

type R<T> = Result<T, Error>;

/// graphql-js' `parse(source)`: the document, or the syntax error (its message starts with
/// "Syntax Error: "; its one loc is a `Loc::position`)
pub fn parse(source: &[u8]) -> Result<Document, Error> {
    let mut p = Parser::new(source);
    p.parse_document()
}

/// graphql-js' `parseValue(source)`
pub fn parse_value(source: &[u8]) -> Result<Value, Error> {
    let mut p = Parser::new(source);
    p.expect_token(K::Sof)?;
    let v = p.parse_value_literal(false)?;
    p.expect_token(K::Eof)?;
    Ok(v)
}

/// graphql-js' `parseConstValue(source)`
pub fn parse_const_value(source: &[u8]) -> Result<Value, Error> {
    let mut p = Parser::new(source);
    p.expect_token(K::Sof)?;
    let v = p.parse_value_literal(true)?;
    p.expect_token(K::Eof)?;
    Ok(v)
}

/// graphql-js' `parseType(source)`
pub fn parse_type(source: &[u8]) -> Result<Type, Error> {
    let mut p = Parser::new(source);
    p.expect_token(K::Sof)?;
    let t = p.parse_type_reference()?;
    p.expect_token(K::Eof)?;
    Ok(t)
}

/// the deepest nesting of lists, objects, selection sets and list types read (graphql-js has no
/// limit but the JS stack's: beyond this, an error rather than a stack overflow)
const MAX_DEPTH: u32 = 1000;

const DIRECTIVE_LOCATIONS: [&[u8]; 20] = [
    b"QUERY",
    b"MUTATION",
    b"SUBSCRIPTION",
    b"FIELD",
    b"FRAGMENT_DEFINITION",
    b"FRAGMENT_SPREAD",
    b"INLINE_FRAGMENT",
    b"VARIABLE_DEFINITION",
    b"SCHEMA",
    b"SCALAR",
    b"OBJECT",
    b"FIELD_DEFINITION",
    b"ARGUMENT_DEFINITION",
    b"INTERFACE",
    b"UNION",
    b"ENUM",
    b"ENUM_VALUE",
    b"INPUT_OBJECT",
    b"INPUT_FIELD_DEFINITION",
    b"DIRECTIVE_DEFINITION",
];

struct Parser<'a> {
    lexer: Lexer<'a>,
    token: Token,
    /// the token after `token` once looked ahead
    peeked: Option<Token>,
    /// the end of the last token (graphql-js' `lastToken.end`)
    last_end: u32,
    ids: u32,
    token_count: u32,
    depth: u32,
}

impl<'a> Parser<'a> {
    fn new(source: &'a [u8]) -> Self {
        Parser {
            lexer: Lexer::new(source),
            token: Token::sof(),
            peeked: None,
            last_end: 0,
            ids: 0,
            token_count: 0,
            depth: 0,
        }
    }

    // ---- core utilities --------------------------------------------------------------------

    fn loc(&mut self, start: u32) -> Loc {
        let id = self.ids;
        self.ids += 1;
        Loc {
            id,
            start,
            end: self.last_end,
        }
    }

    fn advance(&mut self) -> R<()> {
        self.last_end = self.token.end;
        let next = match self.peeked.take() {
            Some(t) => t,
            None => self.lexer.next_token(&self.token)?,
        };
        self.token = next;
        if self.token.kind != K::Eof {
            self.token_count += 1;
        }
        Ok(())
    }

    fn lookahead(&mut self) -> R<Token> {
        if self.peeked.is_none() {
            self.peeked = Some(self.lexer.next_token(&self.token)?);
        }
        Ok(self.peeked.clone().unwrap())
    }

    fn peek(&self, kind: K) -> bool {
        self.token.kind == kind
    }

    /// graphql-js' expectToken (for punctuators: nothing of the token is kept)
    fn expect_token(&mut self, kind: K) -> R<()> {
        if self.token.kind == kind {
            return self.advance();
        }
        Err(self.expected(kind))
    }

    /// `kind` expected
    #[cold]
    #[inline(never)]
    fn expected(&self, kind: K) -> Error {
        syntax_error(
            self.token.start,
            &format!("Expected {}, found {}.", kind.desc(), self.token.desc()),
        )
    }

    fn expect_optional_token(&mut self, kind: K) -> R<bool> {
        if self.token.kind == kind {
            self.advance()?;
            return Ok(true);
        }
        Ok(false)
    }

    fn is_keyword(&self, value: &str) -> bool {
        self.token.kind == K::Name && self.token.value.as_deref() == Some(value.as_bytes())
    }

    fn expect_keyword(&mut self, value: &str) -> R<()> {
        if self.is_keyword(value) {
            return self.advance();
        }
        Err(syntax_error(
            self.token.start,
            &format!("Expected \"{value}\", found {}.", self.token.desc()),
        ))
    }

    fn expect_optional_keyword(&mut self, value: &str) -> R<bool> {
        if self.is_keyword(value) {
            self.advance()?;
            return Ok(true);
        }
        Ok(false)
    }

    #[cold]
    #[inline(never)]
    fn unexpected_at(token: &Token) -> Error {
        syntax_error(token.start, &format!("Unexpected {}.", token.desc()))
    }

    #[cold]
    #[inline(never)]
    fn unexpected(&self) -> Error {
        Self::unexpected_at(&self.token)
    }

    fn any<T>(&mut self, open: K, mut f: impl FnMut(&mut Self) -> R<T>, close: K) -> R<Vec<T>> {
        self.expect_token(open)?;
        let mut nodes = Vec::new();
        while !self.expect_optional_token(close)? {
            nodes.push(f(self)?);
        }
        Ok(nodes)
    }

    fn optional_many<T>(
        &mut self,
        open: K,
        mut f: impl FnMut(&mut Self) -> R<T>,
        close: K,
    ) -> R<Vec<T>> {
        if self.expect_optional_token(open)? {
            let mut nodes = Vec::new();
            loop {
                nodes.push(f(self)?);
                if self.expect_optional_token(close)? {
                    break;
                }
            }
            return Ok(nodes);
        }
        Ok(Vec::new())
    }

    fn many<T>(&mut self, open: K, mut f: impl FnMut(&mut Self) -> R<T>, close: K) -> R<Vec<T>> {
        self.expect_token(open)?;
        let mut nodes = Vec::new();
        loop {
            nodes.push(f(self)?);
            if self.expect_optional_token(close)? {
                break;
            }
        }
        Ok(nodes)
    }

    fn delimited_many<T>(
        &mut self,
        delimiter: K,
        mut f: impl FnMut(&mut Self) -> R<T>,
    ) -> R<Vec<T>> {
        self.expect_optional_token(delimiter)?;
        let mut nodes = Vec::new();
        loop {
            nodes.push(f(self)?);
            if !self.expect_optional_token(delimiter)? {
                break;
            }
        }
        Ok(nodes)
    }

    fn enter(&mut self) -> R<()> {
        self.depth += 1;
        if self.depth > MAX_DEPTH {
            return Err(syntax_error(
                self.token.start,
                "Document is nested too deeply. Parsing aborted.",
            ));
        }
        Ok(())
    }

    fn leave(&mut self) {
        self.depth -= 1;
    }

    // ---- document --------------------------------------------------------------------------

    fn parse_name(&mut self) -> R<Name> {
        if self.token.kind != K::Name {
            return Err(self.expected(K::Name));
        }
        let start = self.token.start;
        let value = self.take_value();
        self.advance()?;
        Ok(Name {
            value,
            loc: self.loc(start),
        })
    }

    fn parse_document(&mut self) -> R<Document> {
        let start = self.token.start;
        let definitions = self.many(K::Sof, Self::parse_definition, K::Eof)?;
        let loc = self.loc(start);
        Ok(Document {
            definitions,
            loc,
            node_count: self.ids,
            token_count: self.token_count,
        })
    }

    fn parse_definition(&mut self) -> R<Definition> {
        if self.peek(K::BraceL) {
            return Ok(Definition::Operation(
                self.parse_operation_definition()?.into(),
            ));
        }
        let has_description = self.peek_description();
        let keyword = if has_description {
            self.lookahead()?
        } else {
            self.token.clone()
        };
        if has_description && keyword.kind == K::BraceL {
            return Err(syntax_error(
                self.token.start,
                "Unexpected description, descriptions are not supported on shorthand queries.",
            ));
        }
        if keyword.kind == K::Name {
            let v: &[u8] = keyword.value.as_deref().unwrap();
            match v {
                b"schema" => return Ok(Definition::Schema(self.parse_schema_definition()?)),
                b"scalar" | b"type" | b"interface" | b"union" | b"enum" | b"input" => {
                    return Ok(Definition::Type(self.parse_type_definition()?))
                }
                b"directive" => {
                    return Ok(Definition::Directive(self.parse_directive_definition()?))
                }
                b"query" | b"mutation" | b"subscription" => {
                    return Ok(Definition::Operation(
                        self.parse_operation_definition()?.into(),
                    ))
                }
                b"fragment" => {
                    return Ok(Definition::Fragment(
                        self.parse_fragment_definition()?.into(),
                    ))
                }
                _ => {}
            }
            if has_description {
                return Err(syntax_error(
                    self.token.start,
                    "Unexpected description, only GraphQL definitions support descriptions.",
                ));
            }
            if v == b"extend" {
                return self.parse_type_system_extension();
            }
        }
        Err(Self::unexpected_at(&keyword))
    }

    // ---- operations ------------------------------------------------------------------------

    fn parse_operation_definition(&mut self) -> R<OperationDefinition> {
        let start = self.token.start;
        if self.peek(K::BraceL) {
            let selection_set = self.parse_selection_set()?;
            return Ok(OperationDefinition {
                description: None,
                operation: OperationType::Query,
                name: None,
                variable_definitions: Vec::new(),
                directives: Vec::new(),
                selection_set,
                loc: self.loc(start),
            });
        }
        let description = self.parse_description()?;
        let operation = self.parse_operation_type()?;
        let name = if self.peek(K::Name) {
            Some(self.parse_name()?)
        } else {
            None
        };
        let variable_definitions = self.parse_variable_definitions()?;
        let directives = self.parse_directives(false)?;
        let selection_set = self.parse_selection_set()?;
        Ok(OperationDefinition {
            description,
            operation,
            name,
            variable_definitions,
            directives,
            selection_set,
            loc: self.loc(start),
        })
    }

    fn parse_operation_type(&mut self) -> R<OperationType> {
        let token = self.token.clone();
        self.expect_token(K::Name)?;
        match token.value.as_deref() {
            Some(b"query") => Ok(OperationType::Query),
            Some(b"mutation") => Ok(OperationType::Mutation),
            Some(b"subscription") => Ok(OperationType::Subscription),
            _ => Err(Self::unexpected_at(&token)),
        }
    }

    fn parse_variable_definitions(&mut self) -> R<Vec<VariableDefinition>> {
        self.optional_many(K::ParenL, Self::parse_variable_definition, K::ParenR)
    }

    fn parse_variable_definition(&mut self) -> R<VariableDefinition> {
        let start = self.token.start;
        let description = self.parse_description()?;
        let variable = self.parse_variable()?;
        self.expect_token(K::Colon)?;
        let ty = self.parse_type_reference()?;
        let default_value = if self.expect_optional_token(K::Equals)? {
            Some(self.parse_value_literal(true)?)
        } else {
            None
        };
        let directives = self.parse_directives(true)?;
        Ok(VariableDefinition {
            description,
            variable,
            ty,
            default_value,
            directives,
            loc: self.loc(start),
        })
    }

    fn parse_variable(&mut self) -> R<Variable> {
        let start = self.token.start;
        self.expect_token(K::Dollar)?;
        let name = self.parse_name()?;
        Ok(Variable {
            name,
            loc: self.loc(start),
        })
    }

    fn parse_selection_set(&mut self) -> R<SelectionSet> {
        let start = self.token.start;
        self.enter()?;
        let selections = self.many(K::BraceL, Self::parse_selection, K::BraceR)?;
        self.leave();
        Ok(SelectionSet {
            selections,
            loc: self.loc(start),
        })
    }

    fn parse_selection(&mut self) -> R<Selection> {
        if self.peek(K::Spread) {
            self.parse_fragment()
        } else {
            Ok(Selection::Field(self.parse_field()?.into()))
        }
    }

    fn parse_field(&mut self) -> R<Field> {
        let start = self.token.start;
        let name_or_alias = self.parse_name()?;
        let (alias, name) = if self.expect_optional_token(K::Colon)? {
            (Some(name_or_alias), self.parse_name()?)
        } else {
            (None, name_or_alias)
        };
        let arguments = self.parse_arguments(false)?;
        let directives = self.parse_directives(false)?;
        let selection_set = if self.peek(K::BraceL) {
            Some(self.parse_selection_set()?)
        } else {
            None
        };
        Ok(Field {
            alias,
            name,
            arguments,
            directives,
            selection_set,
            loc: self.loc(start),
        })
    }

    fn parse_arguments(&mut self, is_const: bool) -> R<Vec<Argument>> {
        self.optional_many(K::ParenL, |p| p.parse_argument(is_const), K::ParenR)
    }

    fn parse_argument(&mut self, is_const: bool) -> R<Argument> {
        let start = self.token.start;
        let name = self.parse_name()?;
        self.expect_token(K::Colon)?;
        let value = self.parse_value_literal(is_const)?;
        Ok(Argument {
            name,
            value,
            loc: self.loc(start),
        })
    }

    // ---- fragments -------------------------------------------------------------------------

    fn parse_fragment(&mut self) -> R<Selection> {
        let start = self.token.start;
        self.expect_token(K::Spread)?;
        let has_type_condition = self.expect_optional_keyword("on")?;
        if !has_type_condition && self.peek(K::Name) {
            let name = self.parse_fragment_name()?;
            let directives = self.parse_directives(false)?;
            return Ok(Selection::FragmentSpread(FragmentSpread {
                name,
                directives,
                loc: self.loc(start),
            }));
        }
        let type_condition = if has_type_condition {
            Some(self.parse_named_type()?)
        } else {
            None
        };
        let directives = self.parse_directives(false)?;
        let selection_set = self.parse_selection_set()?;
        Ok(Selection::InlineFragment(InlineFragment {
            type_condition,
            directives,
            selection_set,
            loc: self.loc(start),
        }))
    }

    fn parse_fragment_definition(&mut self) -> R<FragmentDefinition> {
        let start = self.token.start;
        let description = self.parse_description()?;
        self.expect_keyword("fragment")?;
        let name = self.parse_fragment_name()?;
        self.expect_keyword("on")?;
        let type_condition = self.parse_named_type()?;
        let directives = self.parse_directives(false)?;
        let selection_set = self.parse_selection_set()?;
        Ok(FragmentDefinition {
            description,
            name,
            type_condition,
            directives,
            selection_set,
            loc: self.loc(start),
        })
    }

    fn parse_fragment_name(&mut self) -> R<Name> {
        // (any token whose value is "on", as graphql-js checks)
        if self.token.value.as_deref() == Some(b"on") {
            return Err(self.unexpected());
        }
        self.parse_name()
    }

    // ---- values ----------------------------------------------------------------------------

    fn parse_value_literal(&mut self, is_const: bool) -> R<Value> {
        // (no copy of the token: this recurses with the nesting of lists and objects)
        let start = self.token.start;
        match self.token.kind {
            K::BracketL => {
                self.enter()?;
                let values = self.any(
                    K::BracketL,
                    |p| p.parse_value_literal(is_const),
                    K::BracketR,
                )?;
                self.leave();
                Ok(Value::List(values, self.loc(start)))
            }
            K::BraceL => {
                self.enter()?;
                let fields = self.any(K::BraceL, |p| p.parse_object_field(is_const), K::BraceR)?;
                self.leave();
                Ok(Value::Object(fields, self.loc(start)))
            }
            K::Int => {
                let v = self.take_value();
                self.advance()?;
                Ok(Value::Int(v, self.loc(start)))
            }
            K::Float => {
                let v = self.take_value();
                self.advance()?;
                Ok(Value::Float(v, self.loc(start)))
            }
            K::String | K::BlockString => Ok(Value::String(self.parse_string_literal()?)),
            K::Name => {
                let v = self.take_value();
                self.advance()?;
                let loc = self.loc(start);
                Ok(match &v[..] {
                    b"true" => Value::Boolean(true, loc),
                    b"false" => Value::Boolean(false, loc),
                    b"null" => Value::Null(loc),
                    _ => Value::Enum(v, loc),
                })
            }
            K::Dollar => {
                if is_const {
                    return Err(self.variable_in_constant());
                }
                Ok(Value::Variable(self.parse_variable()?))
            }
            _ => Err(self.unexpected()),
        }
    }

    /// the value of the current token (a name, number or string), taken: only `advance` follows
    fn take_value(&mut self) -> Str {
        self.token.value.take().unwrap()
    }

    /// `$` in a constant value: graphql-js' error
    #[cold]
    #[inline(never)]
    fn variable_in_constant(&mut self) -> Error {
        let dollar = self.token.clone();
        if let Err(e) = self.advance() {
            return e;
        }
        if self.token.kind == K::Name {
            let name = super::lexer::wtf8_lossy(self.token.value.as_deref().unwrap());
            return syntax_error(
                dollar.start,
                &format!("Unexpected variable \"${name}\" in constant value."),
            );
        }
        Self::unexpected_at(&dollar)
    }

    fn parse_string_literal(&mut self) -> R<StringValue> {
        let start = self.token.start;
        let block = self.token.kind == K::BlockString;
        let value = self.take_value();
        self.advance()?;
        Ok(StringValue {
            value,
            block,
            loc: self.loc(start),
        })
    }

    fn parse_object_field(&mut self, is_const: bool) -> R<ObjectField> {
        let start = self.token.start;
        let name = self.parse_name()?;
        self.expect_token(K::Colon)?;
        let value = self.parse_value_literal(is_const)?;
        Ok(ObjectField {
            name,
            value,
            loc: self.loc(start),
        })
    }

    // ---- directives ------------------------------------------------------------------------

    fn parse_directives(&mut self, is_const: bool) -> R<Vec<Directive>> {
        let mut directives = Vec::new();
        while self.peek(K::At) {
            directives.push(self.parse_directive(is_const)?);
        }
        Ok(directives)
    }

    fn parse_directive(&mut self, is_const: bool) -> R<Directive> {
        let start = self.token.start;
        self.expect_token(K::At)?;
        let name = self.parse_name()?;
        let arguments = self.parse_arguments(is_const)?;
        Ok(Directive {
            name,
            arguments,
            loc: self.loc(start),
        })
    }

    // ---- types -----------------------------------------------------------------------------

    fn parse_type_reference(&mut self) -> R<Type> {
        let start = self.token.start;
        let ty = if self.expect_optional_token(K::BracketL)? {
            self.enter()?;
            let inner = self.parse_type_reference()?;
            self.leave();
            self.expect_token(K::BracketR)?;
            Type::List(Box::new(inner), self.loc(start))
        } else {
            Type::Named(self.parse_named_type()?)
        };
        if self.expect_optional_token(K::Bang)? {
            return Ok(Type::NonNull(Box::new(ty), self.loc(start)));
        }
        Ok(ty)
    }

    fn parse_named_type(&mut self) -> R<NamedType> {
        let start = self.token.start;
        let name = self.parse_name()?;
        Ok(NamedType {
            name,
            loc: self.loc(start),
        })
    }

    // ---- type system -----------------------------------------------------------------------

    fn peek_description(&self) -> bool {
        self.peek(K::String) || self.peek(K::BlockString)
    }

    fn parse_description(&mut self) -> R<Option<StringValue>> {
        if self.peek_description() {
            return Ok(Some(self.parse_string_literal()?));
        }
        Ok(None)
    }

    fn parse_schema_definition(&mut self) -> R<SchemaDefinition> {
        let start = self.token.start;
        let description = self.parse_description()?;
        self.expect_keyword("schema")?;
        let directives = self.parse_directives(true)?;
        let operation_types =
            self.many(K::BraceL, Self::parse_operation_type_definition, K::BraceR)?;
        Ok(SchemaDefinition {
            description,
            directives,
            operation_types,
            loc: self.loc(start),
        })
    }

    fn parse_operation_type_definition(&mut self) -> R<OperationTypeDefinition> {
        let start = self.token.start;
        let operation = self.parse_operation_type()?;
        self.expect_token(K::Colon)?;
        let ty = self.parse_named_type()?;
        Ok(OperationTypeDefinition {
            operation,
            ty,
            loc: self.loc(start),
        })
    }

    /// scalar, type, interface, union, enum and input definitions (the keyword after the
    /// optional description says which)
    fn parse_type_definition(&mut self) -> R<TypeDefinition> {
        let start = self.token.start;
        let description = self.parse_description()?;
        let kind = match self.token.value.as_deref() {
            Some(b"scalar") => TypeKind::Scalar,
            Some(b"type") => TypeKind::Object,
            Some(b"interface") => TypeKind::Interface,
            Some(b"union") => TypeKind::Union,
            Some(b"enum") => TypeKind::Enum,
            _ => TypeKind::InputObject,
        };
        self.expect_keyword(keyword_of(kind))?;
        let name = self.parse_name()?;
        let mut def = TypeDefinition {
            kind,
            description,
            name,
            interfaces: Vec::new(),
            directives: Vec::new(),
            fields: Vec::new(),
            types: Vec::new(),
            values: Vec::new(),
            input_fields: Vec::new(),
            loc: Loc::default(),
        };
        match kind {
            TypeKind::Scalar => def.directives = self.parse_directives(true)?,
            TypeKind::Object | TypeKind::Interface => {
                def.interfaces = self.parse_implements_interfaces()?;
                def.directives = self.parse_directives(true)?;
                def.fields = self.parse_fields_definition()?;
            }
            TypeKind::Union => {
                def.directives = self.parse_directives(true)?;
                def.types = self.parse_union_member_types()?;
            }
            TypeKind::Enum => {
                def.directives = self.parse_directives(true)?;
                def.values = self.parse_enum_values_definition()?;
            }
            TypeKind::InputObject => {
                def.directives = self.parse_directives(true)?;
                def.input_fields = self.parse_input_fields_definition()?;
            }
        }
        def.loc = self.loc(start);
        Ok(def)
    }

    fn parse_implements_interfaces(&mut self) -> R<Vec<NamedType>> {
        if self.expect_optional_keyword("implements")? {
            return self.delimited_many(K::Amp, Self::parse_named_type);
        }
        Ok(Vec::new())
    }

    fn parse_fields_definition(&mut self) -> R<Vec<FieldDefinition>> {
        self.optional_many(K::BraceL, Self::parse_field_definition, K::BraceR)
    }

    fn parse_field_definition(&mut self) -> R<FieldDefinition> {
        let start = self.token.start;
        let description = self.parse_description()?;
        let name = self.parse_name()?;
        let arguments = self.parse_argument_defs()?;
        self.expect_token(K::Colon)?;
        let ty = self.parse_type_reference()?;
        let directives = self.parse_directives(true)?;
        Ok(FieldDefinition {
            description,
            name,
            arguments,
            ty,
            directives,
            loc: self.loc(start),
        })
    }

    fn parse_argument_defs(&mut self) -> R<Vec<InputValueDefinition>> {
        self.optional_many(K::ParenL, Self::parse_input_value_def, K::ParenR)
    }

    fn parse_input_value_def(&mut self) -> R<InputValueDefinition> {
        let start = self.token.start;
        let description = self.parse_description()?;
        let name = self.parse_name()?;
        self.expect_token(K::Colon)?;
        let ty = self.parse_type_reference()?;
        let default_value = if self.expect_optional_token(K::Equals)? {
            Some(self.parse_value_literal(true)?)
        } else {
            None
        };
        let directives = self.parse_directives(true)?;
        Ok(InputValueDefinition {
            description,
            name,
            ty,
            default_value,
            directives,
            loc: self.loc(start),
        })
    }

    fn parse_union_member_types(&mut self) -> R<Vec<NamedType>> {
        if self.expect_optional_token(K::Equals)? {
            return self.delimited_many(K::Pipe, Self::parse_named_type);
        }
        Ok(Vec::new())
    }

    fn parse_enum_values_definition(&mut self) -> R<Vec<EnumValueDefinition>> {
        self.optional_many(K::BraceL, Self::parse_enum_value_definition, K::BraceR)
    }

    fn parse_enum_value_definition(&mut self) -> R<EnumValueDefinition> {
        let start = self.token.start;
        let description = self.parse_description()?;
        let name = self.parse_enum_value_name()?;
        let directives = self.parse_directives(true)?;
        Ok(EnumValueDefinition {
            description,
            name,
            directives,
            loc: self.loc(start),
        })
    }

    fn parse_enum_value_name(&mut self) -> R<Name> {
        if matches!(
            self.token.value.as_deref(),
            Some(b"true") | Some(b"false") | Some(b"null")
        ) {
            return Err(syntax_error(
                self.token.start,
                &format!(
                    "{} is reserved and cannot be used for an enum value.",
                    self.token.desc()
                ),
            ));
        }
        self.parse_name()
    }

    fn parse_input_fields_definition(&mut self) -> R<Vec<InputValueDefinition>> {
        self.optional_many(K::BraceL, Self::parse_input_value_def, K::BraceR)
    }

    fn parse_type_system_extension(&mut self) -> R<Definition> {
        let keyword = self.lookahead()?;
        if keyword.kind == K::Name {
            match keyword.value.as_deref().unwrap() {
                b"schema" => {
                    return Ok(Definition::SchemaExtension(self.parse_schema_extension()?))
                }
                b"scalar" | b"type" | b"interface" | b"union" | b"enum" | b"input" => {
                    return Ok(Definition::TypeExtension(self.parse_type_extension()?))
                }
                _ => {}
            }
        }
        Err(Self::unexpected_at(&keyword))
    }

    fn parse_schema_extension(&mut self) -> R<SchemaExtension> {
        let start = self.token.start;
        self.expect_keyword("extend")?;
        self.expect_keyword("schema")?;
        let directives = self.parse_directives(true)?;
        let operation_types =
            self.optional_many(K::BraceL, Self::parse_operation_type_definition, K::BraceR)?;
        if directives.is_empty() && operation_types.is_empty() {
            return Err(self.unexpected());
        }
        Ok(SchemaExtension {
            directives,
            operation_types,
            loc: self.loc(start),
        })
    }

    fn parse_type_extension(&mut self) -> R<TypeExtension> {
        let start = self.token.start;
        self.expect_keyword("extend")?;
        let kind = match self.token.value.as_deref() {
            Some(b"scalar") => TypeKind::Scalar,
            Some(b"type") => TypeKind::Object,
            Some(b"interface") => TypeKind::Interface,
            Some(b"union") => TypeKind::Union,
            Some(b"enum") => TypeKind::Enum,
            _ => TypeKind::InputObject,
        };
        self.expect_keyword(keyword_of(kind))?;
        let name = self.parse_name()?;
        let mut ext = TypeExtension {
            kind,
            name,
            interfaces: Vec::new(),
            directives: Vec::new(),
            fields: Vec::new(),
            types: Vec::new(),
            values: Vec::new(),
            input_fields: Vec::new(),
            loc: Loc::default(),
        };
        let empty = match kind {
            TypeKind::Scalar => {
                ext.directives = self.parse_directives(true)?;
                ext.directives.is_empty()
            }
            TypeKind::Object | TypeKind::Interface => {
                ext.interfaces = self.parse_implements_interfaces()?;
                ext.directives = self.parse_directives(true)?;
                ext.fields = self.parse_fields_definition()?;
                ext.interfaces.is_empty() && ext.directives.is_empty() && ext.fields.is_empty()
            }
            TypeKind::Union => {
                ext.directives = self.parse_directives(true)?;
                ext.types = self.parse_union_member_types()?;
                ext.directives.is_empty() && ext.types.is_empty()
            }
            TypeKind::Enum => {
                ext.directives = self.parse_directives(true)?;
                ext.values = self.parse_enum_values_definition()?;
                ext.directives.is_empty() && ext.values.is_empty()
            }
            TypeKind::InputObject => {
                ext.directives = self.parse_directives(true)?;
                ext.input_fields = self.parse_input_fields_definition()?;
                ext.directives.is_empty() && ext.input_fields.is_empty()
            }
        };
        if empty {
            return Err(self.unexpected());
        }
        ext.loc = self.loc(start);
        Ok(ext)
    }

    fn parse_directive_definition(&mut self) -> R<DirectiveDefinition> {
        let start = self.token.start;
        let description = self.parse_description()?;
        self.expect_keyword("directive")?;
        self.expect_token(K::At)?;
        let name = self.parse_name()?;
        let arguments = self.parse_argument_defs()?;
        let repeatable = self.expect_optional_keyword("repeatable")?;
        self.expect_keyword("on")?;
        let locations = self.delimited_many(K::Pipe, Self::parse_directive_location)?;
        Ok(DirectiveDefinition {
            description,
            name,
            arguments,
            repeatable,
            directives: Vec::new(),
            locations,
            loc: self.loc(start),
        })
    }

    fn parse_directive_location(&mut self) -> R<Name> {
        let start = self.token.clone();
        let name = self.parse_name()?;
        if DIRECTIVE_LOCATIONS.contains(&&name.value[..]) {
            return Ok(name);
        }
        Err(Self::unexpected_at(&start))
    }
}

/// the keyword of a type definition
pub fn keyword_of(kind: TypeKind) -> &'static str {
    match kind {
        TypeKind::Scalar => "scalar",
        TypeKind::Object => "type",
        TypeKind::Interface => "interface",
        TypeKind::Union => "union",
        TypeKind::Enum => "enum",
        TypeKind::InputObject => "input",
    }
}

#[cfg(test)]
#[path = "parser_tests.rs"]
mod tests;
