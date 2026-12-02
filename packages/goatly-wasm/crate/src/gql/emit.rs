//! The AST in graphql-js' JS form, as GV (`gv.rs`): each node an object with graphql-js'
//! parser's keys in its order (`kind` first, `loc` last; the optional fields graphql-js sets to
//! undefined present as undefined), lists as arrays. `loc` is `[id, start, end]` (goatly's JS
//! side makes a Location of it and indexes the nodes by id).
use super::ast::*;
use crate::gv::{Writer, UNDEF};

/// writes the document as graphql-js' DocumentNode
pub fn write_document(w: &mut Writer, doc: &Document) {
    w.obj(3);
    kind(w, "Document");
    w.str(b"definitions");
    list(w, &doc.definitions, write_definition);
    loc(w, doc.loc);
}

/// writes a value node as graphql-js' ValueNode
pub fn write_value(w: &mut Writer, v: &Value) {
    match v {
        Value::Variable(v) => variable(w, v),
        Value::Int(s, l) => scalar(w, "IntValue", s, *l),
        Value::Float(s, l) => scalar(w, "FloatValue", s, *l),
        Value::String(s) => string_value(w, s),
        Value::Boolean(b, l) => {
            w.obj(3);
            kind(w, "BooleanValue");
            w.str(b"value").bool(*b);
            loc(w, *l);
        }
        Value::Null(l) => {
            w.obj(2);
            kind(w, "NullValue");
            loc(w, *l);
        }
        Value::Enum(s, l) => scalar(w, "EnumValue", s, *l),
        Value::List(items, l) => {
            w.obj(3);
            kind(w, "ListValue");
            w.str(b"values");
            list(w, items, write_value);
            loc(w, *l);
        }
        Value::Object(fields, l) => {
            w.obj(3);
            kind(w, "ObjectValue");
            w.str(b"fields");
            list(w, fields, |w, f| {
                w.obj(4);
                kind(w, "ObjectField");
                w.str(b"name");
                name(w, &f.name);
                w.str(b"value");
                write_value(w, &f.value);
                loc(w, f.loc);
            });
            loc(w, *l);
        }
    }
}

/// writes a type node as graphql-js' TypeNode
pub fn write_type(w: &mut Writer, t: &Type) {
    match t {
        Type::Named(n) => named_type(w, n),
        Type::List(inner, l) | Type::NonNull(inner, l) => {
            w.obj(3);
            kind(
                w,
                if matches!(t, Type::List(..)) {
                    "ListType"
                } else {
                    "NonNullType"
                },
            );
            w.str(b"type");
            write_type(w, inner);
            loc(w, *l);
        }
    }
}

/// writes a definition node
pub fn write_definition(w: &mut Writer, d: &Definition) {
    match d {
        Definition::Operation(op) => {
            w.obj(8);
            kind(w, "OperationDefinition");
            w.str(b"operation").str(op.operation.as_str().as_bytes());
            description(w, &op.description);
            w.str(b"name");
            opt_name(w, &op.name);
            w.str(b"variableDefinitions");
            list(w, &op.variable_definitions, variable_definition);
            directives(w, &op.directives);
            w.str(b"selectionSet");
            selection_set(w, &op.selection_set);
            loc(w, op.loc);
        }
        Definition::Fragment(f) => {
            w.obj(7);
            kind(w, "FragmentDefinition");
            description(w, &f.description);
            w.str(b"name");
            name(w, &f.name);
            w.str(b"typeCondition");
            named_type(w, &f.type_condition);
            directives(w, &f.directives);
            w.str(b"selectionSet");
            selection_set(w, &f.selection_set);
            loc(w, f.loc);
        }
        Definition::Schema(s) => {
            w.obj(5);
            kind(w, "SchemaDefinition");
            description(w, &s.description);
            directives(w, &s.directives);
            w.str(b"operationTypes");
            list(w, &s.operation_types, operation_type_definition);
            loc(w, s.loc);
        }
        Definition::SchemaExtension(s) => {
            w.obj(4);
            kind(w, "SchemaExtension");
            directives(w, &s.directives);
            w.str(b"operationTypes");
            list(w, &s.operation_types, operation_type_definition);
            loc(w, s.loc);
        }
        Definition::Type(t) => {
            let n = match t.kind {
                TypeKind::Scalar => 5,
                TypeKind::Object | TypeKind::Interface => 7,
                _ => 6,
            };
            w.obj(n);
            kind(w, type_kind(t.kind, false));
            description(w, &t.description);
            type_members(
                w,
                t.kind,
                &t.name,
                &t.interfaces,
                &t.directives,
                &t.fields,
                &t.types,
                &t.values,
                &t.input_fields,
            );
            loc(w, t.loc);
        }
        Definition::TypeExtension(t) => {
            let n = match t.kind {
                TypeKind::Scalar => 4,
                TypeKind::Object | TypeKind::Interface => 6,
                _ => 5,
            };
            w.obj(n);
            kind(w, type_kind(t.kind, true));
            type_members(
                w,
                t.kind,
                &t.name,
                &t.interfaces,
                &t.directives,
                &t.fields,
                &t.types,
                &t.values,
                &t.input_fields,
            );
            loc(w, t.loc);
        }
        Definition::Directive(d) => {
            w.obj(8);
            kind(w, "DirectiveDefinition");
            description(w, &d.description);
            w.str(b"name");
            name(w, &d.name);
            w.str(b"arguments");
            list(w, &d.arguments, input_value_definition);
            directives(w, &d.directives);
            w.str(b"repeatable").bool(d.repeatable);
            w.str(b"locations");
            list(w, &d.locations, name);
            loc(w, d.loc);
        }
        Definition::DirectiveExtension(d) => {
            w.obj(4);
            kind(w, "DirectiveExtension");
            w.str(b"name");
            name(w, &d.name);
            directives(w, &d.directives);
            loc(w, d.loc);
        }
    }
}

/// writes a selection node (a field, a fragment spread, an inline fragment)
pub fn write_selection(w: &mut Writer, s: &Selection) {
    match s {
        Selection::Field(f) => {
            w.obj(7);
            kind(w, "Field");
            w.str(b"alias");
            opt_name(w, &f.alias);
            w.str(b"name");
            name(w, &f.name);
            arguments(w, &f.arguments);
            directives(w, &f.directives);
            w.str(b"selectionSet");
            match &f.selection_set {
                Some(s) => selection_set(w, s),
                None => undef(w),
            }
            loc(w, f.loc);
        }
        Selection::FragmentSpread(s) => {
            w.obj(4);
            kind(w, "FragmentSpread");
            w.str(b"name");
            name(w, &s.name);
            directives(w, &s.directives);
            loc(w, s.loc);
        }
        Selection::InlineFragment(f) => {
            w.obj(5);
            kind(w, "InlineFragment");
            w.str(b"typeCondition");
            match &f.type_condition {
                Some(t) => named_type(w, t),
                None => undef(w),
            }
            directives(w, &f.directives);
            w.str(b"selectionSet");
            selection_set(w, &f.selection_set);
            loc(w, f.loc);
        }
    }
}

fn type_kind(k: TypeKind, extension: bool) -> &'static str {
    match (k, extension) {
        (TypeKind::Scalar, false) => "ScalarTypeDefinition",
        (TypeKind::Object, false) => "ObjectTypeDefinition",
        (TypeKind::Interface, false) => "InterfaceTypeDefinition",
        (TypeKind::Union, false) => "UnionTypeDefinition",
        (TypeKind::Enum, false) => "EnumTypeDefinition",
        (TypeKind::InputObject, false) => "InputObjectTypeDefinition",
        (TypeKind::Scalar, true) => "ScalarTypeExtension",
        (TypeKind::Object, true) => "ObjectTypeExtension",
        (TypeKind::Interface, true) => "InterfaceTypeExtension",
        (TypeKind::Union, true) => "UnionTypeExtension",
        (TypeKind::Enum, true) => "EnumTypeExtension",
        (TypeKind::InputObject, true) => "InputObjectTypeExtension",
    }
}

/// the keys of a type definition / extension after its description, before its loc
#[allow(clippy::too_many_arguments)]
fn type_members(
    w: &mut Writer,
    k: TypeKind,
    n: &Name,
    interfaces: &[NamedType],
    ds: &[Directive],
    fields: &[FieldDefinition],
    types: &[NamedType],
    values: &[EnumValueDefinition],
    input_fields: &[InputValueDefinition],
) {
    w.str(b"name");
    name(w, n);
    match k {
        TypeKind::Scalar => directives(w, ds),
        TypeKind::Object | TypeKind::Interface => {
            w.str(b"interfaces");
            list(w, interfaces, named_type);
            directives(w, ds);
            w.str(b"fields");
            list(w, fields, field_definition);
        }
        TypeKind::Union => {
            directives(w, ds);
            w.str(b"types");
            list(w, types, named_type);
        }
        TypeKind::Enum => {
            directives(w, ds);
            w.str(b"values");
            list(w, values, |w, v| {
                w.obj(5);
                kind(w, "EnumValueDefinition");
                description(w, &v.description);
                w.str(b"name");
                name(w, &v.name);
                directives(w, &v.directives);
                loc(w, v.loc);
            });
        }
        TypeKind::InputObject => {
            directives(w, ds);
            w.str(b"fields");
            list(w, input_fields, input_value_definition);
        }
    }
}

fn field_definition(w: &mut Writer, f: &FieldDefinition) {
    w.obj(7);
    kind(w, "FieldDefinition");
    description(w, &f.description);
    w.str(b"name");
    name(w, &f.name);
    w.str(b"arguments");
    list(w, &f.arguments, input_value_definition);
    w.str(b"type");
    write_type(w, &f.ty);
    directives(w, &f.directives);
    loc(w, f.loc);
}

fn input_value_definition(w: &mut Writer, d: &InputValueDefinition) {
    w.obj(7);
    kind(w, "InputValueDefinition");
    description(w, &d.description);
    w.str(b"name");
    name(w, &d.name);
    w.str(b"type");
    write_type(w, &d.ty);
    w.str(b"defaultValue");
    match &d.default_value {
        Some(v) => write_value(w, v),
        None => undef(w),
    }
    directives(w, &d.directives);
    loc(w, d.loc);
}

fn operation_type_definition(w: &mut Writer, d: &OperationTypeDefinition) {
    w.obj(4);
    kind(w, "OperationTypeDefinition");
    w.str(b"operation").str(d.operation.as_str().as_bytes());
    w.str(b"type");
    named_type(w, &d.ty);
    loc(w, d.loc);
}

fn variable_definition(w: &mut Writer, v: &VariableDefinition) {
    w.obj(7);
    kind(w, "VariableDefinition");
    description(w, &v.description);
    w.str(b"variable");
    variable(w, &v.variable);
    w.str(b"type");
    write_type(w, &v.ty);
    w.str(b"defaultValue");
    match &v.default_value {
        Some(d) => write_value(w, d),
        None => undef(w),
    }
    directives(w, &v.directives);
    loc(w, v.loc);
}

fn selection_set(w: &mut Writer, s: &SelectionSet) {
    w.obj(3);
    kind(w, "SelectionSet");
    w.str(b"selections");
    list(w, &s.selections, write_selection);
    loc(w, s.loc);
}

fn arguments(w: &mut Writer, args: &[Argument]) {
    w.str(b"arguments");
    list(w, args, |w, a| {
        w.obj(4);
        kind(w, "Argument");
        w.str(b"name");
        name(w, &a.name);
        w.str(b"value");
        write_value(w, &a.value);
        loc(w, a.loc);
    });
}

fn directives(w: &mut Writer, ds: &[Directive]) {
    w.str(b"directives");
    list(w, ds, |w, d| {
        w.obj(4);
        kind(w, "Directive");
        w.str(b"name");
        name(w, &d.name);
        arguments(w, &d.arguments);
        loc(w, d.loc);
    });
}

fn kind(w: &mut Writer, k: &str) {
    w.str(b"kind").str(k.as_bytes());
}

fn loc(w: &mut Writer, l: Loc) {
    w.str(b"loc");
    w.list(3);
    w.num(l.id as f64).num(l.start as f64).num(l.end as f64);
}

fn undef(w: &mut Writer) {
    w.tag(UNDEF);
}

fn list<T>(w: &mut Writer, items: &[T], f: impl Fn(&mut Writer, &T)) {
    w.list(items.len());
    for i in items {
        f(w, i);
    }
}

fn scalar(w: &mut Writer, k: &str, s: &[u8], l: Loc) {
    w.obj(3);
    kind(w, k);
    w.str(b"value").str(s);
    loc(w, l);
}

fn name(w: &mut Writer, n: &Name) {
    scalar(w, "Name", &n.value, n.loc);
}

fn opt_name(w: &mut Writer, n: &Option<Name>) {
    match n {
        Some(n) => name(w, n),
        None => undef(w),
    }
}

fn variable(w: &mut Writer, v: &Variable) {
    w.obj(3);
    kind(w, "Variable");
    w.str(b"name");
    name(w, &v.name);
    loc(w, v.loc);
}

fn string_value(w: &mut Writer, s: &StringValue) {
    w.obj(4);
    kind(w, "StringValue");
    w.str(b"value").str(&s.value);
    w.str(b"block").bool(s.block);
    loc(w, s.loc);
}

fn description(w: &mut Writer, d: &Option<StringValue>) {
    w.str(b"description");
    match d {
        Some(s) => string_value(w, s),
        None => undef(w),
    }
}

fn named_type(w: &mut Writer, t: &NamedType) {
    w.obj(3);
    kind(w, "NamedType");
    w.str(b"name");
    name(w, &t.name);
    loc(w, t.loc);
}
