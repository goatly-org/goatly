//! graphql-js' printer (`language/printer.js`, `printString.js`, `blockString.js`'s
//! printBlockString and isPrintableAsBlockString).
//!
//! graphql-js 16.15 prints through PrintBuffers: lists of parts that know their length (UTF-16
//! units) and number of newlines, indented lazily (`indentBefore` / `dedentAfter` on the first
//! and the last part), rendered at the end. `Buf` is that, owned (graphql-js never uses a buffer
//! twice).
//!
//! Strings are WTF-8; the `*_wtf8` functions return WTF-8 bytes (a printed string value may hold
//! a lone surrogate, as in JS), the others a String (a lone surrogate becoming U+FFFD).
use super::ast::*;
use super::lexer::{utf16_len, wtf8_lossy};

const MAX_LINE_LENGTH: usize = 80;

/// graphql-js' `print(document)`
pub fn print_document(doc: &Document) -> String {
    wtf8_lossy(&print_document_wtf8(doc))
}
/// graphql-js' `print(definition)`
pub fn print_definition(def: &Definition) -> String {
    wtf8_lossy(&render(definition(def)))
}
/// graphql-js' `print(valueNode)`
pub fn print_value(v: &Value) -> String {
    wtf8_lossy(&print_value_wtf8(v))
}
/// graphql-js' `print(typeNode)`
pub fn print_type(t: &Type) -> String {
    wtf8_lossy(&render(ty(t)))
}
/// graphql-js' `printString(str)`: a JSON-like quoted string
pub fn print_string(s: &[u8]) -> String {
    wtf8_lossy(&print_string_wtf8(s))
}
/// graphql-js' `printBlockString(value, { minimize })`
pub fn print_block_string(s: &[u8], minimize: bool) -> String {
    wtf8_lossy(&print_block_string_wtf8(s, minimize))
}

/// `print(document)` as WTF-8
pub fn print_document_wtf8(doc: &Document) -> Vec<u8> {
    render(join(doc.definitions.iter().map(definition), "\n\n"))
}
/// `print(valueNode)` as WTF-8
pub fn print_value_wtf8(v: &Value) -> Vec<u8> {
    render(value(v))
}
/// `print(definition)` as WTF-8
pub fn print_definition_wtf8(def: &Definition) -> Vec<u8> {
    render(definition(def))
}

/// graphql-js' printString as WTF-8
pub fn print_string_wtf8(s: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(s.len() + 2);
    out.push(b'"');
    let mut i = 0;
    while i < s.len() {
        let c = s[i];
        // U+0080..U+009F: C2 80..C2 9F
        if c == 0xC2 && i + 1 < s.len() && (0x80..=0x9F).contains(&s[i + 1]) {
            out.extend_from_slice(format!("\\u{:04X}", s[i + 1]).as_bytes());
            i += 2;
            continue;
        }
        match c {
            0x08 => out.extend_from_slice(b"\\b"),
            0x09 => out.extend_from_slice(b"\\t"),
            0x0A => out.extend_from_slice(b"\\n"),
            0x0C => out.extend_from_slice(b"\\f"),
            0x0D => out.extend_from_slice(b"\\r"),
            b'"' => out.extend_from_slice(b"\\\""),
            b'\\' => out.extend_from_slice(b"\\\\"),
            0x00..=0x1F | 0x7F => out.extend_from_slice(format!("\\u{c:04X}").as_bytes()),
            _ => out.push(c),
        }
        i += 1;
    }
    out.push(b'"');
    out
}

fn is_white_space(c: Option<&u8>) -> bool {
    matches!(c, Some(b' ') | Some(b'\t'))
}

/// graphql-js' printBlockString as WTF-8
pub fn print_block_string_wtf8(value: &[u8], minimize: bool) -> Vec<u8> {
    // value.replace(/"""/g, '\\"""')
    let mut escaped = Vec::with_capacity(value.len());
    let mut i = 0;
    while i < value.len() {
        if value[i..].starts_with(b"\"\"\"") {
            escaped.extend_from_slice(b"\\\"\"\"");
            i += 3;
        } else {
            escaped.push(value[i]);
            i += 1;
        }
    }
    // lines: split(/\r\n|[\n\r]/g)
    let mut lines: Vec<&[u8]> = Vec::new();
    let mut start = 0;
    let mut i = 0;
    while i < escaped.len() {
        match escaped[i] {
            b'\r' => {
                lines.push(&escaped[start..i]);
                i += if escaped.get(i + 1) == Some(&b'\n') {
                    2
                } else {
                    1
                };
                start = i;
            }
            b'\n' => {
                lines.push(&escaped[start..i]);
                i += 1;
                start = i;
            }
            _ => i += 1,
        }
    }
    lines.push(&escaped[start..]);
    let is_single_line = lines.len() == 1;
    let force_leading_new_line = lines.len() > 1
        && lines[1..]
            .iter()
            .all(|l| l.is_empty() || is_white_space(l.first()));
    let has_trailing_triple_quotes = escaped.ends_with(b"\\\"\"\"");
    let has_trailing_quote = value.ends_with(b"\"") && !has_trailing_triple_quotes;
    let has_trailing_slash = value.ends_with(b"\\");
    let force_trailing_newline = has_trailing_quote || has_trailing_slash;
    let print_as_multiple_lines = !minimize
        && (!is_single_line
            || utf16_len(value) > 70
            || force_trailing_newline
            || force_leading_new_line
            || has_trailing_triple_quotes);
    let skip_leading_new_line = is_single_line && is_white_space(value.first());
    let mut result = Vec::with_capacity(escaped.len() + 8);
    result.extend_from_slice(b"\"\"\"");
    if (print_as_multiple_lines && !skip_leading_new_line) || force_leading_new_line {
        result.push(b'\n');
    }
    result.extend_from_slice(&escaped);
    if print_as_multiple_lines || force_trailing_newline {
        result.push(b'\n');
    }
    result.extend_from_slice(b"\"\"\"");
    result
}

/// graphql-js' isPrintableAsBlockString
pub fn is_printable_as_block_string(value: &[u8]) -> bool {
    if value.is_empty() {
        return true;
    }
    let mut is_empty_line = true;
    let mut has_indent = false;
    let mut has_common_indent = true;
    let mut seen_non_empty_line = false;
    for &c in value {
        // (continuation bytes of a multi-byte sequence: the default case, as their code point)
        match c {
            0x00..=0x08 | 0x0B | 0x0C | 0x0E | 0x0F => return false,
            0x0D => return false,
            0x0A => {
                if is_empty_line && !seen_non_empty_line {
                    return false;
                }
                seen_non_empty_line = true;
                is_empty_line = true;
                has_indent = false;
            }
            0x09 | 0x20 => {
                has_indent = has_indent || is_empty_line;
            }
            _ => {
                has_common_indent = has_common_indent && has_indent;
                is_empty_line = false;
            }
        }
    }
    if is_empty_line {
        return false;
    }
    if has_common_indent && seen_non_empty_line {
        return false;
    }
    true
}

// ---- PrintBuffer -------------------------------------------------------------------------------

struct Part {
    text: Vec<u8>,
    indent_before: bool,
    dedent_after: bool,
}

#[derive(Default)]
struct Buf {
    parts: Vec<Part>,
    /// UTF-16 length (indentation included once indented)
    len: usize,
    newlines: usize,
}

impl Buf {
    fn new(text: Vec<u8>) -> Buf {
        let len = utf16_len(&text);
        let newlines = text.iter().filter(|&&c| c == b'\n').count();
        Buf {
            parts: vec![Part {
                text,
                indent_before: false,
                dedent_after: false,
            }],
            len,
            newlines,
        }
    }
    fn s(text: &str) -> Buf {
        if text.is_empty() {
            return Buf::default();
        }
        Buf::new(text.as_bytes().to_vec())
    }
    fn bytes(b: &[u8]) -> Buf {
        if b.is_empty() {
            return Buf::default();
        }
        Buf::new(b.to_vec())
    }
    fn append(mut self, next: Buf) -> Buf {
        if next.len == 0 {
            return self;
        }
        self.len += next.len;
        self.newlines += next.newlines;
        self.parts.extend(next.parts);
        self
    }
    fn indent(mut self) -> Buf {
        if self.len == 0 {
            return self;
        }
        self.parts[0].indent_before = true;
        self.parts.last_mut().unwrap().dedent_after = true;
        self.len += 2 * (self.newlines + 1);
        self
    }
}

fn render(buf: Buf) -> Vec<u8> {
    let mut out = Vec::with_capacity(buf.len);
    let mut depth = 0usize;
    for part in buf.parts {
        if part.indent_before {
            depth += 1;
            out.extend_from_slice(b"  ");
        }
        let mut first = true;
        for line in part.text.split(|&c| c == b'\n') {
            if !first {
                out.push(b'\n');
                for _ in 0..depth {
                    out.extend_from_slice(b"  ");
                }
            }
            first = false;
            out.extend_from_slice(line);
        }
        if part.dedent_after {
            depth = depth.saturating_sub(1);
        }
    }
    out
}

/// graphql-js' join(items, separator)
fn join(items: impl IntoIterator<Item = Buf>, separator: &str) -> Buf {
    let mut result = Buf::default();
    for item in items {
        if item.len == 0 {
            continue;
        }
        if result.len == 0 {
            result = item;
        } else {
            if !separator.is_empty() {
                result = result.append(Buf::s(separator));
            }
            result = result.append(item);
        }
    }
    result
}

/// graphql-js' wrap(start, buffer, end)
fn wrap(start: &str, buf: Buf, end: &str) -> Buf {
    if buf.len == 0 {
        return Buf::default();
    }
    if start.is_empty() {
        buf.append(Buf::s(end))
    } else {
        Buf::s(start).append(buf).append(Buf::s(end))
    }
}

fn wrap_opt(start: &str, buf: Option<Buf>, end: &str) -> Buf {
    match buf {
        Some(b) => wrap(start, b, end),
        None => Buf::default(),
    }
}

fn block(items: Vec<Buf>) -> Buf {
    wrap("{\n", join(items, "\n").indent(), "\n}")
}

fn has_multiline_items(items: &[Buf]) -> bool {
    items.iter().any(|b| b.newlines != 0)
}

fn joined_length(items: &[Buf], separator: &str) -> usize {
    let mut length = 0;
    for item in items {
        if item.len != 0 {
            length += (if length == 0 { 0 } else { separator.len() }) + item.len;
        }
    }
    length
}

// ---- the reducer -------------------------------------------------------------------------------

fn name(n: &Name) -> Buf {
    Buf::bytes(&n.value)
}

fn description(d: &Option<StringValue>) -> Buf {
    wrap_opt("", d.as_ref().map(string_value), "\n")
}

fn directives(ds: &[Directive]) -> Buf {
    join(ds.iter().map(directive), " ")
}

fn directive(d: &Directive) -> Buf {
    join(
        [
            Buf::s("@"),
            name(&d.name),
            wrap("(", join(d.arguments.iter().map(argument), ", "), ")"),
        ],
        "",
    )
}

fn argument(a: &Argument) -> Buf {
    join([name(&a.name), Buf::s(": "), value(&a.value)], "")
}

fn variable(v: &Variable) -> Buf {
    join([Buf::s("$"), name(&v.name)], "")
}

fn string_value(s: &StringValue) -> Buf {
    if s.block {
        Buf::new(print_block_string_wtf8(&s.value, false))
    } else {
        Buf::new(print_string_wtf8(&s.value))
    }
}

fn value(v: &Value) -> Buf {
    match v {
        Value::Variable(v) => variable(v),
        Value::Int(s, _) | Value::Float(s, _) | Value::Enum(s, _) => Buf::bytes(s),
        Value::String(s) => string_value(s),
        Value::Boolean(b, _) => Buf::s(if *b { "true" } else { "false" }),
        Value::Null(_) => Buf::s("null"),
        Value::List(items, _) => join(
            [
                Buf::s("["),
                join(items.iter().map(value), ", "),
                Buf::s("]"),
            ],
            "",
        ),
        Value::Object(fields, _) => join(
            [
                Buf::s("{"),
                join(
                    fields
                        .iter()
                        .map(|f| join([name(&f.name), Buf::s(": "), value(&f.value)], "")),
                    ", ",
                ),
                Buf::s("}"),
            ],
            "",
        ),
    }
}

fn named_type(t: &NamedType) -> Buf {
    name(&t.name)
}

fn ty(t: &Type) -> Buf {
    match t {
        Type::Named(n) => named_type(n),
        Type::List(t, _) => join([Buf::s("["), ty(t), Buf::s("]")], ""),
        Type::NonNull(t, _) => join([ty(t), Buf::s("!")], ""),
    }
}

fn selection_set(s: &SelectionSet) -> Buf {
    block(s.selections.iter().map(selection).collect())
}

fn selection(s: &Selection) -> Buf {
    match s {
        Selection::Field(f) => {
            let prefix = join(
                [
                    wrap_opt("", f.alias.as_ref().map(name), ": "),
                    name(&f.name),
                ],
                "",
            );
            let args: Vec<Buf> = f.arguments.iter().map(argument).collect();
            join(
                [
                    wrapped_line_and_args(prefix, args),
                    wrap(" ", directives(&f.directives), ""),
                    wrap_opt(" ", f.selection_set.as_ref().map(selection_set), ""),
                ],
                "",
            )
        }
        Selection::FragmentSpread(s) => join(
            [
                Buf::s("..."),
                name(&s.name),
                wrap(" ", directives(&s.directives), ""),
            ],
            "",
        ),
        Selection::InlineFragment(f) => join(
            [
                Buf::s("..."),
                wrap_opt("on ", f.type_condition.as_ref().map(named_type), ""),
                directives(&f.directives),
                selection_set(&f.selection_set),
            ],
            " ",
        ),
    }
}

fn wrapped_line_and_args(prefix: Buf, args: Vec<Buf>) -> Buf {
    if args.is_empty() {
        return prefix;
    }
    let long = prefix.len + joined_length(&args, ", ") + 2 > MAX_LINE_LENGTH;
    join(
        [
            prefix,
            if long {
                wrap("(\n", join(args, "\n").indent(), "\n)")
            } else {
                wrap("(", join(args, ", "), ")")
            },
        ],
        "",
    )
}

fn variable_definition(v: &VariableDefinition) -> Buf {
    join(
        [
            description(&v.description),
            variable(&v.variable),
            Buf::s(": "),
            ty(&v.ty),
            wrap_opt(" = ", v.default_value.as_ref().map(value), ""),
            wrap(" ", directives(&v.directives), ""),
        ],
        "",
    )
}

fn operation_definition(op: &OperationDefinition) -> Buf {
    let var_defs: Vec<Buf> = op
        .variable_definitions
        .iter()
        .map(variable_definition)
        .collect();
    let var_defs = if has_multiline_items(&var_defs) {
        wrap("(\n", join(var_defs, "\n"), "\n)")
    } else {
        wrap("(", join(var_defs, ", "), ")")
    };
    let operation = op.operation.as_str();
    let prefix = join(
        [
            description(&op.description),
            join(
                [
                    Buf::s(operation),
                    join([wrap_opt("", op.name.as_ref().map(name), ""), var_defs], ""),
                    directives(&op.directives),
                ],
                " ",
            ),
        ],
        "",
    );
    join(
        [
            if op.operation == OperationType::Query && prefix.len == operation.len() {
                Buf::default()
            } else {
                join([prefix, Buf::s(" ")], "")
            },
            selection_set(&op.selection_set),
        ],
        "",
    )
}

fn fragment_definition(f: &FragmentDefinition) -> Buf {
    join(
        [
            description(&f.description),
            Buf::s("fragment "),
            name(&f.name),
            Buf::s(" on "),
            named_type(&f.type_condition),
            Buf::s(" "),
            wrap("", directives(&f.directives), " "),
            selection_set(&f.selection_set),
        ],
        "",
    )
}

fn input_value_definition(d: &InputValueDefinition) -> Buf {
    join(
        [
            description(&d.description),
            name(&d.name),
            Buf::s(": "),
            ty(&d.ty),
            wrap_opt(" = ", d.default_value.as_ref().map(value), ""),
            wrap(" ", directives(&d.directives), ""),
        ],
        "",
    )
}

fn argument_defs(args: &[InputValueDefinition]) -> Buf {
    let args: Vec<Buf> = args.iter().map(input_value_definition).collect();
    if has_multiline_items(&args) {
        wrap("(\n", join(args, "\n").indent(), "\n)")
    } else {
        wrap("(", join(args, ", "), ")")
    }
}

fn field_definition(d: &FieldDefinition) -> Buf {
    join(
        [
            description(&d.description),
            name(&d.name),
            argument_defs(&d.arguments),
            Buf::s(": "),
            ty(&d.ty),
            wrap(" ", directives(&d.directives), ""),
        ],
        "",
    )
}

fn enum_value_definition(d: &EnumValueDefinition) -> Buf {
    join(
        [
            description(&d.description),
            join([name(&d.name), directives(&d.directives)], " "),
        ],
        "",
    )
}

fn operation_type_definition(d: &OperationTypeDefinition) -> Buf {
    join(
        [
            Buf::s(d.operation.as_str()),
            Buf::s(": "),
            named_type(&d.ty),
        ],
        "",
    )
}

/// the body of a type definition or extension after its name
#[allow(clippy::too_many_arguments)]
fn type_body(
    kind: TypeKind,
    keyword: &str,
    n: &Name,
    interfaces: &[NamedType],
    ds: &[Directive],
    fields: &[FieldDefinition],
    types: &[NamedType],
    values: &[EnumValueDefinition],
    input_fields: &[InputValueDefinition],
) -> Buf {
    match kind {
        TypeKind::Scalar => join([Buf::s(keyword), name(n), directives(ds)], " "),
        TypeKind::Object | TypeKind::Interface => join(
            [
                Buf::s(keyword),
                name(n),
                wrap(
                    "implements ",
                    join(interfaces.iter().map(named_type), " & "),
                    "",
                ),
                directives(ds),
                block(fields.iter().map(field_definition).collect()),
            ],
            " ",
        ),
        TypeKind::Union => join(
            [
                Buf::s(keyword),
                name(n),
                directives(ds),
                wrap("= ", join(types.iter().map(named_type), " | "), ""),
            ],
            " ",
        ),
        TypeKind::Enum => join(
            [
                Buf::s(keyword),
                name(n),
                directives(ds),
                block(values.iter().map(enum_value_definition).collect()),
            ],
            " ",
        ),
        TypeKind::InputObject => join(
            [
                Buf::s(keyword),
                name(n),
                directives(ds),
                block(input_fields.iter().map(input_value_definition).collect()),
            ],
            " ",
        ),
    }
}

fn definition(def: &Definition) -> Buf {
    match def {
        Definition::Operation(op) => operation_definition(op),
        Definition::Fragment(f) => fragment_definition(f),
        Definition::Schema(s) => join(
            [
                description(&s.description),
                join(
                    [
                        Buf::s("schema"),
                        directives(&s.directives),
                        block(
                            s.operation_types
                                .iter()
                                .map(operation_type_definition)
                                .collect(),
                        ),
                    ],
                    " ",
                ),
            ],
            "",
        ),
        Definition::Type(t) => join(
            [
                description(&t.description),
                type_body(
                    t.kind,
                    super::parser::keyword_of(t.kind),
                    &t.name,
                    &t.interfaces,
                    &t.directives,
                    &t.fields,
                    &t.types,
                    &t.values,
                    &t.input_fields,
                ),
            ],
            "",
        ),
        Definition::Directive(d) => join(
            [
                description(&d.description),
                Buf::s("directive @"),
                name(&d.name),
                argument_defs(&d.arguments),
                wrap(" ", directives(&d.directives), ""),
                Buf::s(if d.repeatable { " repeatable" } else { "" }),
                Buf::s(" on "),
                join(d.locations.iter().map(name), " | "),
            ],
            "",
        ),
        Definition::SchemaExtension(s) => join(
            [
                Buf::s("extend schema"),
                directives(&s.directives),
                block(
                    s.operation_types
                        .iter()
                        .map(operation_type_definition)
                        .collect(),
                ),
            ],
            " ",
        ),
        Definition::TypeExtension(t) => {
            let keyword = format!("extend {}", super::parser::keyword_of(t.kind));
            type_body(
                t.kind,
                &keyword,
                &t.name,
                &t.interfaces,
                &t.directives,
                &t.fields,
                &t.types,
                &t.values,
                &t.input_fields,
            )
        }
        Definition::DirectiveExtension(d) => join(
            [
                join([Buf::s("extend directive @"), name(&d.name)], ""),
                directives(&d.directives),
            ],
            " ",
        ),
    }
}
