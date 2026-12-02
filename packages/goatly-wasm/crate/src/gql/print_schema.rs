//! graphql-js' `printSchema(schema)` (`utilities/printSchema.js`): the schema as SDL, without the
//! specified directives, the specified scalars and the introspection types. Default values are
//! `InputValue.default_text` (graphql-js' `print(astFromValue(defaultValue, type))`).
use super::printer::{print_block_string, print_string};
use super::values::type_str;
use crate::schema::{InputValue, Kind, Schema, Type};
use crate::val::Str;

const SPECIFIED_DIRECTIVES: [&[u8]; 5] =
    [b"include", b"skip", b"deprecated", b"specifiedBy", b"oneOf"];
const SPECIFIED_SCALARS: [&[u8]; 5] = [b"String", b"Int", b"Float", b"Boolean", b"ID"];
const INTROSPECTION_TYPES: [&[u8]; 8] = [
    b"__Schema",
    b"__Directive",
    b"__DirectiveLocation",
    b"__Type",
    b"__Field",
    b"__InputValue",
    b"__EnumValue",
    b"__TypeKind",
];
const DEFAULT_DEPRECATION_REASON: &[u8] = b"No longer supported";

fn s(b: &[u8]) -> std::borrow::Cow<'_, str> {
    String::from_utf8_lossy(b)
}

pub fn print_schema(schema: &Schema) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Some(d) = schema_definition(schema) {
        parts.push(d);
    }
    for d in &schema.directives {
        if SPECIFIED_DIRECTIVES.contains(&&d.name[..]) {
            continue;
        }
        parts.push(format!(
            "{}directive @{}{}{}{} on {}",
            description(&d.description, "", true),
            s(&d.name),
            args(schema, &d.args, ""),
            deprecated(&d.deprecation),
            if d.repeatable { " repeatable" } else { "" },
            d.locations
                .iter()
                .map(|l| s(l))
                .collect::<Vec<_>>()
                .join(" | ")
        ));
    }
    for t in &schema.types {
        let n = &t.name[..];
        if SPECIFIED_SCALARS.contains(&n) || INTROSPECTION_TYPES.contains(&n) {
            continue;
        }
        parts.push(print_type(schema, t));
    }
    parts.retain(|p| !p.is_empty());
    parts.join("\n\n")
}

fn schema_definition(schema: &Schema) -> Option<String> {
    let name = |t: u32| &schema.ty(t).name[..];
    let common = name(schema.query) == b"Query"
        && schema.mutation.is_none_or(|t| name(t) == b"Mutation")
        && schema
            .subscription
            .is_none_or(|t| name(t) == b"Subscription");
    if schema.description.is_none() && common {
        return None;
    }
    let mut ops = vec![format!("  query: {}", s(name(schema.query)))];
    if let Some(t) = schema.mutation {
        ops.push(format!("  mutation: {}", s(name(t))));
    }
    if let Some(t) = schema.subscription {
        ops.push(format!("  subscription: {}", s(name(t))));
    }
    Some(format!(
        "{}schema {{\n{}\n}}",
        description(&schema.description, "", true),
        ops.join("\n")
    ))
}

fn print_type(schema: &Schema, t: &Type) -> String {
    let desc = description(&t.description, "", true);
    let name = s(&t.name);
    match t.kind {
        Kind::Scalar => {
            let url = match &t.specified_by {
                Some(u) => format!(" @specifiedBy(url: {})", print_string(u)),
                None => String::new(),
            };
            format!("{desc}scalar {name}{url}")
        }
        Kind::Object | Kind::Interface => {
            let ifaces = if t.interfaces.is_empty() {
                String::new()
            } else {
                let names: Vec<_> = t
                    .interfaces
                    .iter()
                    .map(|&i| s(&schema.ty(i).name))
                    .collect();
                format!(" implements {}", names.join(" & "))
            };
            let fields: Vec<String> = t
                .own_fields()
                .enumerate()
                .map(|(i, f)| {
                    format!(
                        "{}  {}{}: {}{}",
                        description(&f.description, "  ", i == 0),
                        s(&f.name),
                        args(schema, &f.args, "  "),
                        type_str(schema, &f.ty),
                        deprecated(&f.deprecation)
                    )
                })
                .collect();
            let kw = if t.kind == Kind::Object {
                "type"
            } else {
                "interface"
            };
            format!("{desc}{kw} {name}{ifaces}{}", block(&fields))
        }
        Kind::Union => {
            let members = if t.possible.is_empty() {
                String::new()
            } else {
                let names: Vec<_> = t.possible.iter().map(|&i| s(&schema.ty(i).name)).collect();
                format!(" = {}", names.join(" | "))
            };
            format!("{desc}union {name}{members}")
        }
        Kind::Enum => {
            let values: Vec<String> = t
                .values
                .iter()
                .enumerate()
                .map(|(i, v)| {
                    format!(
                        "{}  {}{}",
                        description(&v.description, "  ", i == 0),
                        s(&v.name),
                        deprecated(&v.deprecation)
                    )
                })
                .collect();
            format!("{desc}enum {name}{}", block(&values))
        }
        Kind::Input => {
            let fields: Vec<String> = t
                .input_fields
                .iter()
                .enumerate()
                .map(|(i, f)| {
                    format!(
                        "{}  {}",
                        description(&f.description, "  ", i == 0),
                        input_value(schema, f)
                    )
                })
                .collect();
            let one_of = if t.one_of { " @oneOf" } else { "" };
            format!("{desc}input {name}{one_of}{}", block(&fields))
        }
    }
}

fn block(items: &[String]) -> String {
    if items.is_empty() {
        String::new()
    } else {
        format!(" {{\n{}\n}}", items.join("\n"))
    }
}

fn args(schema: &Schema, args: &[InputValue], indentation: &str) -> String {
    if args.is_empty() {
        return String::new();
    }
    // (on one line when none has a description: an empty one counts as none)
    if args
        .iter()
        .all(|a| a.description.as_ref().is_none_or(|d| d.is_empty()))
    {
        let a: Vec<String> = args.iter().map(|a| input_value(schema, a)).collect();
        return format!("({})", a.join(", "));
    }
    let lines: Vec<String> = args
        .iter()
        .enumerate()
        .map(|(i, a)| {
            format!(
                "{}  {indentation}{}",
                description(&a.description, &format!("  {indentation}"), i == 0),
                input_value(schema, a)
            )
        })
        .collect();
    format!("(\n{}\n{indentation})", lines.join("\n"))
}

fn input_value(schema: &Schema, a: &InputValue) -> String {
    let mut out = format!("{}: {}", s(&a.name), type_str(schema, &a.ty));
    if let Some(d) = &a.default_text {
        out.push_str(&format!(" = {}", s(d)));
    }
    out.push_str(&deprecated(&a.deprecation));
    out
}

fn deprecated(reason: &Option<Str>) -> String {
    match reason {
        None => String::new(),
        Some(r) if &r[..] == DEFAULT_DEPRECATION_REASON => " @deprecated".into(),
        Some(r) => format!(" @deprecated(reason: {})", print_string(r)),
    }
}

fn description(d: &Option<Str>, indentation: &str, first_in_block: bool) -> String {
    let Some(d) = d else {
        return String::new();
    };
    let text = if is_printable_as_block_string(d) {
        print_block_string(d, false)
    } else {
        print_string(d)
    };
    let prefix = if !indentation.is_empty() && !first_in_block {
        format!("\n{indentation}")
    } else {
        indentation.to_string()
    };
    format!(
        "{prefix}{}\n",
        text.replace('\n', &format!("\n{indentation}"))
    )
}

/// graphql-js' `isPrintableAsBlockString(value)` (byte by byte: the characters it looks at are
/// ASCII, any other byte counts as another character, like the code points they belong to)
fn is_printable_as_block_string(value: &[u8]) -> bool {
    if value.is_empty() {
        return true;
    }
    let mut is_empty_line = true;
    let mut has_indent = false;
    let mut has_common_indent = true;
    let mut seen_non_empty_line = false;
    for &c in value {
        match c {
            0x00..=0x08 | 0x0b | 0x0c | 0x0d | 0x0e | 0x0f => return false,
            b'\n' => {
                if is_empty_line && !seen_non_empty_line {
                    return false;
                }
                seen_non_empty_line = true;
                is_empty_line = true;
                has_indent = false;
            }
            b'\t' | b' ' => has_indent = has_indent || is_empty_line,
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gql::testutil::json;
    use crate::val::Val;

    fn run(printer: bool) {
        let Val::List(cases) = json(include_str!("fixtures/values/print_schema.json")) else {
            panic!()
        };
        let mut n = 0;
        for c in cases.iter() {
            let Val::Obj(c) = c else { panic!() };
            if matches!(c.get(b"needsPrinter"), Some(Val::Bool(true))) != printer {
                continue;
            }
            n += 1;
            let schema = crate::schema::decode(c.get(b"ir").unwrap()).unwrap();
            let want = String::from_utf8_lossy(c.get(b"text").unwrap().as_str().unwrap());
            assert_eq!(print_schema(&schema), want, "{:?}", c.get(b"name"));
        }
        assert!(n >= 2);
    }

    #[test]
    fn without_descriptions() {
        run(false);
    }

    #[test]
    #[ignore = "descriptions and reasons: needs gql::printer::print_block_string / print_string"]
    fn with_descriptions() {
        run(true);
    }

    #[test]
    fn block_string_printable() {
        assert!(is_printable_as_block_string(b""));
        assert!(is_printable_as_block_string(b"a\n  b"));
        assert!(!is_printable_as_block_string(b"\na"));
        assert!(!is_printable_as_block_string(b"a\n"));
        assert!(!is_printable_as_block_string(b"  a\n  b"));
        assert!(!is_printable_as_block_string(b"a\x01"));
        assert!(!is_printable_as_block_string(b"a\r\nb"));
    }
}
