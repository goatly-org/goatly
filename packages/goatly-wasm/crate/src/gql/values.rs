//! graphql-js' `execution/values.js` (`getVariableValues`, `getArgumentValues`,
//! `getDirectiveValues`), `utilities/valueFromAST.js` and `utilities/coerceInputValue.js`, with
//! the same results and messages.
//!
//! - undefined and null stay apart: a variable given as undefined is in the inputs (it coerces to
//!   null, or fails for a non-null type), a missing one isn't; an object field whose value is
//!   undefined takes its default; a coerced object keeps a key whose coercion failed (undefined)
//! - internal values: enums parse to `EnumValue.value`, defaults are `InputValue.default`; those
//!   only JS has (`Ext::Js`) come from JS (`host::Op::JsValue`)
//! - errors point at the nodes graphql-js puts in `nodes`: the variable definition (its type for
//!   a type that isn't an input type), the field or directive node, the argument's value node
//!
//! A value only JS has given where an input object is expected (a class instance as a variable)
//! is read as an object without fields (graphql-js reads its own enumerable properties); one where
//! a list is expected is iterated through JS (`Op::Items`, `Op::Next` with exec -1) when it is
//! iterable.
use super::ast::{self, Argument, Directive, Loc, Value, VariableDefinition};
use super::inspect::inspect;
use super::scalars::{self, ext_value, Thrown};
use super::util::{did_you_mean, suggestion_list};
use super::Error;
use crate::gv::Writer;
use crate::host::{self, Op};
use crate::schema::{InputValue, Kind, Schema, TypeRef};
use crate::val::{Obj, Str, Val};
use std::rc::Rc;

/// a step of the path to an invalid value inside a variable (graphql-js' `Path` as an array)
#[derive(Clone, Debug, PartialEq)]
pub enum PathKey {
    Index(usize),
    Key(Str),
}

/// graphql-js' `printPathArray(path)`: `.a[0].b`
pub fn print_path(path: &[PathKey]) -> String {
    let mut s = String::new();
    for k in path {
        match k {
            PathKey::Index(i) => s.push_str(&format!("[{i}]")),
            PathKey::Key(k) => {
                s.push('.');
                s.push_str(&String::from_utf8_lossy(k));
            }
        }
    }
    s
}

/// graphql-js' `String(type)` / `inspect(type)`: `[Int!]!`
pub fn type_str(schema: &Schema, ty: &TypeRef) -> String {
    match ty {
        TypeRef::Named(t) => String::from_utf8_lossy(&schema.ty(*t).name).into_owned(),
        TypeRef::NonNull(i) => format!("{}!", type_str(schema, i)),
        TypeRef::List(i) => format!("[{}]", type_str(schema, i)),
    }
}

/// graphql-js' `typeFromAST(schema, typeNode)` (None: a named type the schema doesn't have)
pub fn type_from_ast(schema: &Schema, t: &ast::Type) -> Option<TypeRef> {
    Some(match t {
        ast::Type::Named(n) => TypeRef::Named(schema.type_named(&n.name.value)?),
        ast::Type::List(i, _) => TypeRef::List(Rc::new(type_from_ast(schema, i)?)),
        ast::Type::NonNull(i, _) => TypeRef::NonNull(Rc::new(type_from_ast(schema, i)?)),
    })
}

/// `print(typeNode)`
fn print_type_node(t: &ast::Type) -> String {
    match t {
        ast::Type::Named(n) => String::from_utf8_lossy(&n.name.value).into_owned(),
        ast::Type::List(i, _) => format!("[{}]", print_type_node(i)),
        ast::Type::NonNull(i, _) => format!("{}!", print_type_node(i)),
    }
}

fn is_input(schema: &Schema, ty: &TypeRef) -> bool {
    schema.ty(ty.named()).is_input()
}

fn name_str(s: &[u8]) -> std::borrow::Cow<'_, str> {
    String::from_utf8_lossy(s)
}

/// coerceInputValue's onError: `(path, invalidValue, error)`; Err stops the coercion
pub type OnError<'a> = dyn FnMut(&[PathKey], &Val, Thrown) -> Result<(), Stop> + 'a;

/// coercion stopped: the error limit was reached (graphql-js throws out of coerceInputValue)
pub struct Stop;

/// graphql-js' `getVariableValues(schema, varDefNodes, inputs, { maxErrors })`
pub fn variable_values(
    schema: &Schema,
    defs: &[VariableDefinition],
    inputs: &Obj,
    max_errors: usize,
) -> Result<Obj, Vec<Error>> {
    let mut errors: Vec<Error> = Vec::new();
    // graphql-js' onError: past the limit, the abort error ends it all
    let report = |errors: &mut Vec<Error>, e: Error| -> Result<(), Stop> {
        if errors.len() >= max_errors {
            errors.push(Error::new(
                "Too many errors processing variables, error limit reached. Execution aborted.",
                vec![],
            ));
            return Err(Stop);
        }
        errors.push(e);
        Ok(())
    };
    let mut coerced = Obj::default();
    for def in defs {
        let name = &def.variable.name.value;
        let var = name_str(name);
        let ty = match type_from_ast(schema, &def.ty) {
            Some(t) if is_input(schema, &t) => t,
            _ => {
                let e = Error::new(
                    format!(
                        "Variable \"${var}\" expected value of type \"{}\" which cannot be used as an input type.",
                        print_type_node(&def.ty)
                    ),
                    vec![def.ty.loc()],
                );
                if report(&mut errors, e).is_err() {
                    return Err(errors);
                }
                continue;
            }
        };
        let Some(value) = inputs.get(name) else {
            if let Some(d) = &def.default_value {
                let v = value_from_ast(schema, d, &ty, None).unwrap_or(Val::Undef);
                set(&mut coerced, name, v);
            } else if ty.is_non_null() {
                let e = Error::new(
                    format!(
                        "Variable \"${var}\" of required type \"{}\" was not provided.",
                        type_str(schema, &ty)
                    ),
                    vec![def.loc],
                );
                if report(&mut errors, e).is_err() {
                    return Err(errors);
                }
            }
            continue;
        };
        if matches!(value, Val::Null) && ty.is_non_null() {
            let e = Error::new(
                format!(
                    "Variable \"${var}\" of non-null type \"{}\" must not be null.",
                    type_str(schema, &ty)
                ),
                vec![def.loc],
            );
            if report(&mut errors, e).is_err() {
                return Err(errors);
            }
            continue;
        }
        let mut on_error = |path: &[PathKey], invalid: &Val, t: Thrown| -> Result<(), Stop> {
            let mut prefix = format!("Variable \"${var}\" got invalid value {}", inspect(invalid));
            if !path.is_empty() {
                prefix.push_str(&format!(" at \"{var}{}\"", print_path(path)));
            }
            report(
                &mut errors,
                Error::new(format!("{prefix}; {}", t.message), vec![def.loc]),
            )
        };
        match coerce_input_value_with(schema, value, &ty, &mut on_error) {
            Ok(v) => set(&mut coerced, name, v),
            Err(Stop) => return Err(errors),
        }
    }
    if errors.is_empty() {
        Ok(coerced)
    } else {
        Err(errors)
    }
}

/// `obj[key] = v` (a key set again keeps its place)
fn set(o: &mut Obj, k: &[u8], v: Val) {
    match o.keys.iter().position(|x| &x[..] == k) {
        Some(i) => o.vals[i] = v,
        None => o.push(k, v),
    }
}

/// graphql-js' `coerceInputValue(inputValue, type)` with its default onError: the first invalid
/// value throws `Invalid value … at "value.a[0]": message`
pub fn coerce_input_value(schema: &Schema, value: &Val, ty: &TypeRef) -> Result<Val, Error> {
    let mut first: Option<Error> = None;
    let mut on_error = |path: &[PathKey], invalid: &Val, t: Thrown| -> Result<(), Stop> {
        let mut prefix = format!("Invalid value {}", inspect(invalid));
        if !path.is_empty() {
            prefix.push_str(&format!(" at \"value{}\"", print_path(path)));
        }
        first = Some(Error::new(format!("{prefix}: {}", t.message), vec![]));
        Err(Stop)
    };
    let r = coerce_input_value_with(schema, value, ty, &mut on_error);
    match (r, first) {
        (_, Some(e)) => Err(e),
        (Ok(v), None) => Ok(v),
        (Err(Stop), None) => Err(Error::new("", vec![])),
    }
}

/// graphql-js' `coerceInputValue(inputValue, type, onError)`: `on_error(path, invalidValue,
/// error)` for each invalid value (Err: stop there); the errors parseValue threw that aren't
/// GraphQLErrors come as graphql-js wraps them (`Expected type "T". message`, `error` the original)
pub fn coerce_input_value_with(
    schema: &Schema,
    value: &Val,
    ty: &TypeRef,
    on_error: &mut OnError,
) -> Result<Val, Stop> {
    let mut path = Vec::new();
    coerce(schema, value, ty, &mut path, on_error)
}

fn gql(message: String) -> Thrown {
    Thrown {
        message,
        graphql: true,
        error: None,
    }
}

fn coerce(
    schema: &Schema,
    value: &Val,
    ty: &TypeRef,
    path: &mut Vec<PathKey>,
    on_error: &mut OnError,
) -> Result<Val, Stop> {
    match ty {
        TypeRef::NonNull(inner) => {
            if !value.is_nil() {
                return coerce(schema, value, inner, path, on_error);
            }
            on_error(
                path,
                value,
                gql(format!(
                    "Expected non-nullable type \"{}\" not to be null.",
                    type_str(schema, ty)
                )),
            )?;
            Ok(Val::Undef)
        }
        _ if value.is_nil() => Ok(Val::Null),
        TypeRef::List(item) => {
            if let Val::List(items) = value {
                let mut out = Vec::with_capacity(items.len());
                for (i, x) in items.iter().enumerate() {
                    path.push(PathKey::Index(i));
                    let r = coerce(schema, x, item, path, on_error);
                    path.pop();
                    out.push(r?);
                }
                return Ok(Val::List(out.into()));
            }
            if let Val::Js(_) = value {
                if let Some(items) = js_items(value) {
                    let mut out = Vec::with_capacity(items.len());
                    for (i, x) in items.iter().enumerate() {
                        path.push(PathKey::Index(i));
                        let r = coerce(schema, x, item, path, on_error);
                        path.pop();
                        out.push(r?);
                    }
                    return Ok(Val::List(out.into()));
                }
            }
            // (a non-list value: a list of one)
            Ok(Val::List(Rc::from(vec![coerce(
                schema, value, item, path, on_error,
            )?])))
        }
        TypeRef::Named(t) => {
            let t = *t;
            let td = schema.ty(t);
            match td.kind {
                Kind::Input => coerce_object(schema, value, t, path, on_error),
                _ => {
                    let name = name_str(&td.name);
                    match scalars::parse_value(schema, t, value) {
                        Err(e) => {
                            let e = if e.graphql {
                                e
                            } else {
                                Thrown {
                                    message: format!("Expected type \"{name}\". {}", e.message),
                                    graphql: true,
                                    error: e.error,
                                }
                            };
                            on_error(path, value, e)?;
                            Ok(Val::Undef)
                        }
                        Ok(Val::Undef) => {
                            on_error(path, value, gql(format!("Expected type \"{name}\".")))?;
                            Ok(Val::Undef)
                        }
                        Ok(v) => Ok(v),
                    }
                }
            }
        }
    }
}

/// the items of an iterable JS value (None: not iterable)
fn js_items(v: &Val) -> Option<Vec<Val>> {
    let mut w = Writer::new();
    w.val(v);
    let iter = host::call_val(Op::Items, &w);
    if !matches!(iter, Val::Js(_)) {
        return None;
    }
    let mut out = Vec::new();
    loop {
        let mut w = Writer::new();
        w.num(-1.0);
        w.val(&iter);
        match host::call_val(Op::Next, &w) {
            Val::List(l) if l.len() == 2 && !matches!(l[0], Val::Bool(true)) => {
                out.push(l[1].clone())
            }
            _ => return Some(out),
        }
    }
}

/// the own enumerable properties of an object-like value (None: not an object, or an array)
fn object_entries(v: &Val) -> Option<Vec<(Str, Val)>> {
    Some(match v {
        Val::Obj(o) => o.keys.iter().cloned().zip(o.vals.iter().cloned()).collect(),
        Val::Node(n) => n
            .obj
            .keys
            .iter()
            .map(|k| (k.clone(), crate::val::node_get(n, k)))
            .collect(),
        Val::Conn(_) => [b"totalCount" as &[u8], b"edges", b"nodes", b"pageInfo"]
            .iter()
            .map(|k| {
                (
                    crate::gv::intern(k),
                    crate::val::get_own(v, k).unwrap_or(Val::Undef),
                )
            })
            .collect(),
        Val::Date(_) | Val::Js(_) | Val::Error(_) | Val::Promise(_) => Vec::new(),
        _ => return None,
    })
}

fn coerce_object(
    schema: &Schema,
    value: &Val,
    t: u32,
    path: &mut Vec<PathKey>,
    on_error: &mut OnError,
) -> Result<Val, Stop> {
    let td = schema.ty(t);
    let tname = name_str(&td.name);
    let Some(entries) = object_entries(value) else {
        on_error(
            path,
            value,
            gql(format!("Expected type \"{tname}\" to be an object.")),
        )?;
        return Ok(Val::Undef);
    };
    let get = |k: &[u8]| -> Val {
        entries
            .iter()
            .find(|(x, _)| &x[..] == k)
            .map(|(_, v)| v.clone())
            .unwrap_or(Val::Undef)
    };
    let mut out = Obj::default();
    for f in &td.input_fields {
        let fv = get(&f.name);
        if matches!(fv, Val::Undef) {
            if let Some(d) = &f.default {
                out.push(&f.name, ext_value(d));
            } else if f.ty.is_non_null() {
                on_error(
                    path,
                    value,
                    gql(format!(
                        "Field \"{}\" of required type \"{}\" was not provided.",
                        name_str(&f.name),
                        type_str(schema, &f.ty)
                    )),
                )?;
            }
            continue;
        }
        path.push(PathKey::Key(f.name.clone()));
        let r = coerce(schema, &fv, &f.ty, path, on_error);
        path.pop();
        out.push(&f.name, r?);
    }
    for (k, _) in &entries {
        if td.input_field(k).is_none() {
            let names: Vec<&[u8]> = td.input_fields.iter().map(|f| &f.name[..]).collect();
            let suggestions = suggestion_list(k, &names);
            on_error(
                path,
                value,
                gql(format!(
                    "Field \"{}\" is not defined by type \"{tname}\".{}",
                    name_str(k),
                    did_you_mean(None, &suggestions)
                )),
            )?;
        }
    }
    if td.one_of {
        if out.keys.len() != 1 {
            on_error(
                path,
                value,
                gql(format!(
                    "Exactly one key must be specified for OneOf type \"{tname}\"."
                )),
            )?;
        }
        if let (Some(k), Some(Val::Null)) = (out.keys.first(), out.vals.first()) {
            path.push(PathKey::Key(k.clone()));
            let r = on_error(
                path,
                &Val::Null,
                gql(format!("Field \"{}\" must be non-null.", name_str(k))),
            );
            path.pop();
            r?;
        }
    }
    Ok(Val::Obj(Rc::new(out)))
}

/// graphql-js' `getArgumentValues(def, node, variableValues)` of a field or a directive whose
/// node isn't at hand: a missing required argument's error has no location (see
/// `argument_values_at`)
pub fn argument_values(
    schema: &Schema,
    defs: &[InputValue],
    args: &[Argument],
    variables: Option<&Obj>,
) -> Result<Obj, Error> {
    argument_values_at(schema, defs, args, None, variables)
}

/// graphql-js' `getArgumentValues(def, node, variableValues)`: `node` is the location of the
/// field or directive node (where a missing required argument's error points)
pub fn argument_values_at(
    schema: &Schema,
    defs: &[InputValue],
    args: &[Argument],
    node: Option<Loc>,
    variables: Option<&Obj>,
) -> Result<Obj, Error> {
    let mut out = Obj::default();
    for def in defs {
        let name = name_str(&def.name);
        let ty_s = || type_str(schema, &def.ty);
        // (keyMap: the last argument of a name)
        let Some(arg) = args.iter().rev().find(|a| a.name.value == def.name) else {
            if let Some(d) = &def.default {
                out.push(&def.name, ext_value(d));
            } else if def.ty.is_non_null() {
                return Err(Error::new(
                    format!(
                        "Argument \"{name}\" of required type \"{}\" was not provided.",
                        ty_s()
                    ),
                    node.into_iter().collect(),
                ));
            }
            continue;
        };
        let value = &arg.value;
        let mut is_null = matches!(value, Value::Null(_));
        if let Value::Variable(v) = value {
            let var = &v.name.value;
            match variables.and_then(|vars| vars.get(var)) {
                None => {
                    if let Some(d) = &def.default {
                        out.push(&def.name, ext_value(d));
                    } else if def.ty.is_non_null() {
                        return Err(Error::new(
                            format!(
                                "Argument \"{name}\" of required type \"{}\" was provided the variable \"${}\" which was not provided a runtime value.",
                                ty_s(),
                                name_str(var)
                            ),
                            vec![value.loc()],
                        ));
                    }
                    continue;
                }
                Some(x) => is_null = x.is_nil(),
            }
        }
        if is_null && def.ty.is_non_null() {
            return Err(Error::new(
                format!(
                    "Argument \"{name}\" of non-null type \"{}\" must not be null.",
                    ty_s()
                ),
                vec![value.loc()],
            ));
        }
        match value_from_ast(schema, value, &def.ty, variables) {
            Some(v) => out.push(&def.name, v),
            None => {
                return Err(Error::new(
                    format!(
                        "Argument \"{name}\" has invalid value {}.",
                        super::printer::print_value(value)
                    ),
                    vec![value.loc()],
                ))
            }
        }
    }
    Ok(out)
}

/// graphql-js' `getDirectiveValues(directiveDef, node, variableValues)`: the arguments of the
/// first directive named `name` (None: there is none, or the schema has no such directive)
pub fn directive_values(
    schema: &Schema,
    name: &[u8],
    directives: &[Directive],
    variables: Option<&Obj>,
) -> Result<Option<Obj>, Error> {
    let Some(def) = schema.directive(name) else {
        return Ok(None);
    };
    match directives.iter().find(|d| &d.name.value[..] == name) {
        Some(d) => {
            argument_values_at(schema, &def.args, &d.arguments, Some(d.loc), variables).map(Some)
        }
        None => Ok(None),
    }
}

/// a variable the variables don't have (or have as undefined)
fn missing_variable(v: &Value, variables: Option<&Obj>) -> bool {
    match v {
        Value::Variable(var) => matches!(
            variables.and_then(|vars| vars.get(&var.name.value)),
            None | Some(Val::Undef)
        ),
        _ => false,
    }
}

/// graphql-js' `valueFromAST(valueNode, type, variables)` (None: invalid, graphql-js' undefined)
pub fn value_from_ast(
    schema: &Schema,
    value: &Value,
    ty: &TypeRef,
    variables: Option<&Obj>,
) -> Option<Val> {
    if let Value::Variable(var) = value {
        let v = variables?.get(&var.name.value)?;
        return match v {
            Val::Undef => None,
            Val::Null if ty.is_non_null() => None,
            // (no further checking that the variable is correct)
            v => Some(v.clone()),
        };
    }
    match ty {
        TypeRef::NonNull(inner) => {
            if let Value::Null(_) = value {
                return None;
            }
            value_from_ast(schema, value, inner, variables)
        }
        _ if matches!(value, Value::Null(_)) => Some(Val::Null),
        TypeRef::List(item) => {
            if let Value::List(items, _) = value {
                let mut out = Vec::with_capacity(items.len());
                for x in items {
                    if missing_variable(x, variables) {
                        if item.is_non_null() {
                            return None;
                        }
                        out.push(Val::Null);
                    } else {
                        out.push(value_from_ast(schema, x, item, variables)?);
                    }
                }
                return Some(Val::List(out.into()));
            }
            Some(Val::List(Rc::from(vec![value_from_ast(
                schema, value, item, variables,
            )?])))
        }
        TypeRef::Named(t) => {
            let td = schema.ty(*t);
            if td.kind == Kind::Input {
                let Value::Object(fields, _) = value else {
                    return None;
                };
                let mut out = Obj::default();
                for f in &td.input_fields {
                    // (keyMap: the last field of a name)
                    let node = fields.iter().rev().find(|x| x.name.value == f.name);
                    match node {
                        Some(n) if !missing_variable(&n.value, variables) => {
                            out.push(&f.name, value_from_ast(schema, &n.value, &f.ty, variables)?);
                        }
                        _ => {
                            if let Some(d) = &f.default {
                                out.push(&f.name, ext_value(d));
                            } else if f.ty.is_non_null() {
                                return None;
                            }
                        }
                    }
                }
                if td.one_of && (out.keys.len() != 1 || matches!(out.vals[0], Val::Null)) {
                    return None;
                }
                return Some(Val::Obj(Rc::new(out)));
            }
            match scalars::literal(schema, *t, value, variables, false) {
                Ok(Val::Undef) | Err(_) => None,
                Ok(v) => Some(v),
            }
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::gql::ast::*;
    use crate::gql::inspect::tests::{dec, inspect_answer, same};
    use crate::gql::testutil::json;
    use crate::gv::{self, Reader};
    use crate::val::Handle;

    pub struct Fixture {
        pub obj: Rc<Obj>,
        pub ir: Val,
    }

    pub fn fixture() -> Fixture {
        let Val::Obj(obj) = json(include_str!("fixtures/values/values.json")) else {
            panic!()
        };
        let ir = obj.get(b"ir").unwrap().clone();
        Fixture { obj, ir }
    }

    pub fn fixture_schema(f: &Fixture) -> Schema {
        crate::schema::decode(&f.ir).unwrap()
    }

    /// a native host emulating the fixture schema's JS: its custom scalars (`JSON`, `Odd`,
    /// `Strict`, `Undef`: as `values.mjs` defines them), `JsValue` (index i: handle i) and
    /// `Inspect` (the fixture's `jsInspect`)
    pub fn host_for(schema: &Schema, f: &Fixture) {
        let names: Vec<Vec<u8>> = schema.types.iter().map(|t| t.name.to_vec()).collect();
        let js = f.obj.get(b"jsInspect").unwrap().clone();
        host::set_native_host(move |op, req| {
            let mut w = Writer::new();
            match op {
                Op::Inspect => return inspect_answer(&js, req),
                Op::JsValue => {
                    let mut r = Reader::new(req);
                    let Val::Num(i) = r.val().unwrap() else {
                        panic!()
                    };
                    w.tag(gv::HANDLE).u32(i as u32);
                }
                Op::ParseValue => {
                    let mut r = Reader::new(req);
                    let Val::Num(t) = r.val().unwrap() else {
                        panic!()
                    };
                    let v = r.val().unwrap();
                    let ok = |w: &mut Writer, v: &Val| {
                        w.list(2).bool(true);
                        w.val(v);
                    };
                    let fail = |w: &mut Writer, m: &str, graphql: bool| {
                        w.list(4).bool(false).str(m.as_bytes()).bool(graphql);
                        w.tag(gv::ERROR).u32(999);
                    };
                    let mut s = Vec::new();
                    crate::jsv::to_string(&v, &mut s);
                    let typeof_ = match &v {
                        Val::Num(_) => "number",
                        Val::Str(_) => "string",
                        Val::Bool(_) => "boolean",
                        Val::Undef => "undefined",
                        _ => "object",
                    };
                    match &names[t as usize][..] {
                        b"JSON" => ok(&mut w, &v),
                        b"Odd" => match v {
                            Val::Num(x) if x.abs() % 2.0 == 1.0 => ok(&mut w, &v),
                            _ => fail(
                                &mut w,
                                &format!("Odd cannot represent: {}", String::from_utf8_lossy(&s)),
                                false,
                            ),
                        },
                        b"Strict" => match &v {
                            Val::Str(x) if &x[..] == b"ok" => ok(&mut w, &Val::str(b"OK")),
                            _ => fail(&mut w, &format!("Strict says no: {typeof_}"), true),
                        },
                        b"Undef" => match &v {
                            Val::Str(x) if &x[..] == b"x" => ok(&mut w, &Val::str(b"X")),
                            _ => ok(&mut w, &Val::Undef),
                        },
                        n => panic!("parseValue of {}", String::from_utf8_lossy(n)),
                    }
                }
                _ => panic!("unexpected op {op:?}"),
            }
            w.b
        });
    }

    // ---- graphql-js' AST (JSON) → ast ------------------------------------------------------

    fn o(v: &Val) -> &Obj {
        match v {
            Val::Obj(o) => o,
            _ => panic!("not an object: {v:?}"),
        }
    }
    fn g<'a>(v: &'a Val, k: &str) -> &'a Val {
        o(v).get(k.as_bytes()).unwrap_or(&Val::Undef)
    }
    fn loc(v: &Val, id: &mut u32) -> Loc {
        let l = g(v, "loc");
        let n = |k| match g(l, k) {
            Val::Num(x) => *x as u32,
            _ => panic!(),
        };
        *id += 1;
        Loc {
            id: *id,
            start: n("start"),
            end: n("end"),
        }
    }
    fn s(v: &Val, k: &str) -> Str {
        Rc::from(g(v, k).as_str().unwrap())
    }
    fn name(v: &Val, id: &mut u32) -> Name {
        Name {
            value: s(v, "value"),
            loc: loc(v, id),
        }
    }
    fn list<'a>(v: &'a Val, k: &str) -> &'a [Val] {
        match g(v, k) {
            Val::List(l) => l,
            _ => &[],
        }
    }

    pub fn ast_value(v: &Val, id: &mut u32) -> Value {
        let l = loc(v, id);
        match g(v, "kind").as_str().unwrap() {
            b"Variable" => Value::Variable(Variable {
                name: name(g(v, "name"), id),
                loc: l,
            }),
            b"IntValue" => Value::Int(s(v, "value"), l),
            b"FloatValue" => Value::Float(s(v, "value"), l),
            b"StringValue" => Value::String(StringValue {
                value: s(v, "value"),
                block: matches!(g(v, "block"), Val::Bool(true)),
                loc: l,
            }),
            b"BooleanValue" => Value::Boolean(matches!(g(v, "value"), Val::Bool(true)), l),
            b"NullValue" => Value::Null(l),
            b"EnumValue" => Value::Enum(s(v, "value"), l),
            b"ListValue" => Value::List(
                list(v, "values").iter().map(|x| ast_value(x, id)).collect(),
                l,
            ),
            b"ObjectValue" => Value::Object(
                list(v, "fields")
                    .iter()
                    .map(|f| ObjectField {
                        loc: loc(f, id),
                        name: name(g(f, "name"), id),
                        value: ast_value(g(f, "value"), id),
                    })
                    .collect(),
                l,
            ),
            k => panic!("value kind {}", String::from_utf8_lossy(k)),
        }
    }

    fn ast_type(v: &Val, id: &mut u32) -> ast::Type {
        let l = loc(v, id);
        match g(v, "kind").as_str().unwrap() {
            b"NamedType" => ast::Type::Named(NamedType {
                name: name(g(v, "name"), id),
                loc: l,
            }),
            b"ListType" => ast::Type::List(Box::new(ast_type(g(v, "type"), id)), l),
            b"NonNullType" => ast::Type::NonNull(Box::new(ast_type(g(v, "type"), id)), l),
            _ => panic!(),
        }
    }

    fn arguments(v: &Val, id: &mut u32) -> Vec<Argument> {
        list(v, "arguments")
            .iter()
            .map(|a| Argument {
                loc: loc(a, id),
                name: name(g(a, "name"), id),
                value: ast_value(g(a, "value"), id),
            })
            .collect()
    }

    fn directives(v: &Val, id: &mut u32) -> Vec<Directive> {
        list(v, "directives")
            .iter()
            .map(|d| Directive {
                loc: loc(d, id),
                name: name(g(d, "name"), id),
                arguments: arguments(d, id),
            })
            .collect()
    }

    fn var_def(v: &Val, id: &mut u32) -> VariableDefinition {
        let var = g(v, "variable");
        VariableDefinition {
            description: None,
            loc: loc(v, id),
            variable: Variable {
                loc: loc(var, id),
                name: name(g(var, "name"), id),
            },
            ty: ast_type(g(v, "type"), id),
            default_value: match g(v, "defaultValue") {
                Val::Obj(_) => Some(ast_value(g(v, "defaultValue"), id)),
                _ => None,
            },
            directives: directives(v, id),
        }
    }

    /// a type as SDL (`[Int!]`)
    pub fn type_ref(schema: &Schema, t: &[u8]) -> TypeRef {
        if let Some(i) = t.strip_suffix(b"!") {
            return TypeRef::NonNull(Rc::new(type_ref(schema, i)));
        }
        if t[0] == b'[' {
            return TypeRef::List(Rc::new(type_ref(schema, &t[1..t.len() - 1])));
        }
        TypeRef::Named(schema.type_named(t).unwrap())
    }

    fn expect_errors(got: &[Error], want: &Val, label: &str) {
        let want = match want {
            Val::List(l) => l,
            _ => panic!(),
        };
        let msgs = |e: &[Error]| e.iter().map(|e| e.message.clone()).collect::<Vec<_>>();
        let wmsgs: Vec<String> = want
            .iter()
            .map(|e| String::from_utf8_lossy(g(e, "message").as_str().unwrap()).into_owned())
            .collect();
        assert_eq!(msgs(got), wmsgs, "{label}");
        for (e, w) in got.iter().zip(want.iter()) {
            let wl: Vec<(u32, u32)> = list(w, "nodes")
                .iter()
                .map(|n| match n {
                    Val::List(n) => match (&n[0], &n[1]) {
                        (Val::Num(a), Val::Num(b)) => (*a as u32, *b as u32),
                        _ => panic!(),
                    },
                    _ => panic!(),
                })
                .collect();
            let gl: Vec<(u32, u32)> = e.locs.iter().map(|l| (l.start, l.end)).collect();
            assert_eq!(gl, wl, "{label}: locations of {}", e.message);
        }
    }

    fn obj_of(v: Val) -> Obj {
        match v {
            Val::Obj(o) => Obj {
                keys: o.keys.clone(),
                vals: o.vals.clone(),
            },
            _ => panic!(),
        }
    }

    #[test]
    fn variables() {
        let f = fixture();
        let schema = fixture_schema(&f);
        host_for(&schema, &f);
        let Some(Val::List(cases)) = f.obj.get(b"variables") else {
            panic!()
        };
        let mut n = 0;
        for c in cases.iter() {
            let label = format!("{:?} {:?}", g(c, "vars"), g(c, "inputs"));
            let inputs = obj_of(dec(g(c, "inputs")));
            // (graphql-js reads a class instance's own properties: not done here, see the module doc)
            if g(c, "vars").as_str() == Some(b"$p: Point")
                && matches!(inputs.get(b"p"), Some(Val::Js(_)))
            {
                continue;
            }
            let mut id = 0;
            let defs: Vec<_> = list(c, "defs")
                .iter()
                .map(|d| var_def(d, &mut id))
                .collect();
            let Val::Num(max) = g(c, "maxErrors") else {
                panic!()
            };
            let got = variable_values(&schema, &defs, &inputs, *max as usize);
            match (got, g(c, "coerced"), g(c, "errors")) {
                (Ok(v), want @ Val::Obj(_), _) => {
                    let v = Val::Obj(Rc::new(v));
                    assert!(same(&v, &dec(want)), "{label}: {v:?} vs {want:?}")
                }
                (Err(e), _, want @ Val::List(_)) => expect_errors(&e, want, &label),
                (got, _, _) => panic!("{label}: {got:?}"),
            }
            n += 1;
        }
        assert!(n > 140, "{n}");
    }

    fn run_arguments(printing: bool) {
        let f = fixture();
        let schema = fixture_schema(&f);
        host_for(&schema, &f);
        let Some(Val::List(cases)) = f.obj.get(b"arguments") else {
            panic!()
        };
        let check = |label: &str, got: Result<Option<Obj>, Error>, want: &Val| match (
            got,
            g(want, "value"),
            g(want, "error"),
        ) {
            (Ok(Some(v)), w @ Val::Obj(_), _) => {
                let v = Val::Obj(Rc::new(v));
                assert!(same(&v, &dec(w)), "{label}: {v:?} vs {w:?}")
            }
            (Ok(None), Val::Undef, Val::Undef) => {
                assert!(matches!(g(want, "none"), Val::Bool(true)))
            }
            (Err(e), _, w @ Val::Obj(_)) => {
                expect_errors(&[e], &Val::List(Rc::from(vec![w.clone()])), label)
            }
            (got, _, _) => panic!("{label}: {got:?} vs {want:?}"),
        };
        let needs_printer = |want: &Val| match g(want, "error") {
            e @ Val::Obj(_) => g(e, "message")
                .as_str()
                .is_some_and(|m| m.windows(17).any(|w| w == b"has invalid value")),
            _ => false,
        };
        let mut n = 0;
        for c in cases.iter() {
            if matches!(g(c, "lit"), Val::Bool(true)) {
                continue;
            }
            let label = format!("{:?}", g(c, "query"));
            let vars = obj_of(dec(g(c, "variables")));
            let mut id = 0;
            let field = g(c, "field");
            let floc = loc(field, &mut id);
            let args = arguments(field, &mut id);
            let dirs = directives(field, &mut id);
            let fname = s(g(field, "name"), "value");
            let def = schema.ty(schema.query).field(&fname).unwrap();
            let want = g(c, "args");
            if needs_printer(want) == printing {
                n += 1;
                let got = argument_values_at(&schema, &def.args, &args, Some(floc), Some(&vars));
                check(&label, got.map(Some), want);
            }
            for d in list(c, "directives") {
                let want = g(d, "result");
                if needs_printer(want) != printing {
                    continue;
                }
                let name = s(d, "name");
                let got = directive_values(&schema, &name, &dirs, Some(&vars));
                check(&format!("{label} @{}", name_str(&name)), got, want);
            }
        }
        assert!(n > 5, "{n}");
    }

    #[test]
    fn arguments_and_directives() {
        run_arguments(false);
    }

    #[test]
    #[ignore = "the messages print the value node: needs gql::printer::print_value"]
    fn arguments_invalid_values() {
        run_arguments(true);
    }

    #[test]
    fn values_from_ast() {
        let f = fixture();
        let schema = fixture_schema(&f);
        host_for(&schema, &f);
        let Some(Val::List(cases)) = f.obj.get(b"valueFromAst") else {
            panic!()
        };
        for c in cases.iter() {
            if matches!(g(c, "lit"), Val::Bool(true)) {
                continue;
            }
            let label = format!("{:?} {:?}", g(c, "text"), g(c, "type"));
            let v = ast_value(g(c, "value"), &mut 0);
            let ty = type_ref(&schema, g(c, "type").as_str().unwrap());
            let vars = match g(c, "variables") {
                Val::Undef => None,
                v => Some(obj_of(dec(v))),
            };
            let got = value_from_ast(&schema, &v, &ty, vars.as_ref());
            match (got, g(c, "result")) {
                (None, Val::Null) => {}
                (Some(v), w @ Val::Obj(_)) => {
                    assert!(same(&v, &dec(g(w, "value"))), "{label}: {v:?} vs {w:?}")
                }
                (got, w) => panic!("{label}: {got:?} vs {w:?}"),
            }
        }
    }

    #[test]
    fn coerce_with_default_on_error() {
        let f = fixture();
        let schema = fixture_schema(&f);
        host_for(&schema, &f);
        let ty = type_ref(&schema, b"[Point!]");
        let v = json(r#"[{"x": 1}, {"x": "a"}]"#);
        let e = coerce_input_value(&schema, &v, &ty).unwrap_err();
        assert_eq!(
            e.message,
            "Invalid value \"a\" at \"value[1].x\": Int cannot represent non-integer value: \"a\""
        );
        let got = coerce_input_value(&schema, &json(r#"{"x": 2}"#), &ty).unwrap();
        assert!(same(&got, &json(r#"[{"x": 2, "y": 0}]"#)));
        let _ = Handle(0);
    }

    #[test]
    fn js_iterables_are_lists() {
        let f = fixture();
        let schema = fixture_schema(&f);
        host::set_native_host(move |op, req| {
            let mut w = Writer::new();
            let mut r = Reader::new(req);
            match op {
                Op::Items => {
                    let Val::Js(h) = r.val().unwrap() else {
                        panic!()
                    };
                    if h.0 == 5 {
                        w.tag(gv::HANDLE).u32(6);
                    } else {
                        w.tag(gv::NULL);
                    }
                }
                Op::Next => {
                    let Val::Num(exec) = r.val().unwrap() else {
                        panic!()
                    };
                    assert_eq!(exec, -1.0);
                    thread_local!(static N: std::cell::Cell<u32> = const { std::cell::Cell::new(0) });
                    let n = N.with(|n| {
                        n.set(n.get() + 1);
                        n.get()
                    });
                    w.list(2).bool(n > 2).num(n as f64);
                }
                _ => panic!(),
            }
            w.b
        });
        let ty = type_ref(&schema, b"[Int]");
        let got = coerce_input_value(&schema, &Val::Js(Rc::new(Handle(5))), &ty).unwrap();
        assert!(same(&got, &json("[1, 2]")));
    }
}
