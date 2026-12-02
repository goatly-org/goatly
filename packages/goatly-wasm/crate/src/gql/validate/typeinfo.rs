//! graphql-js' TypeInfo (`utilities/TypeInfo.js`), `typeFromAST`, `typeComparators.js` and the
//! type helpers of `type/definition.js` the rules use, on the engine's schema. A type is a
//! `TypeRef`; graphql-js' `undefined` type is None.

use super::Node;
use crate::gql::ast::{self, Value};
use crate::schema::{self, InputValue, Kind, Schema, TypeRef};
use std::rc::Rc;

/// a field definition as graphql-js' `getFieldDef` finds it: one of the schema's (the query
/// type's `__schema` / `__type` included) or `__typename`
#[derive(Clone, Copy)]
pub(crate) enum FieldDef<'a> {
    Field(&'a schema::Field),
    TypeName,
}

impl<'a> FieldDef<'a> {
    pub fn name(&self) -> &'a [u8] {
        match self {
            FieldDef::Field(f) => &f.name,
            FieldDef::TypeName => b"__typename",
        }
    }
    pub fn args(&self) -> &'a [InputValue] {
        match self {
            FieldDef::Field(f) => &f.args,
            FieldDef::TypeName => &[],
        }
    }
}

/// graphql-js' `getFieldDef(schema, parentType, fieldNode)`
pub(crate) fn get_field_def<'a>(schema: &'a Schema, parent: u32, name: &[u8]) -> Option<FieldDef<'a>> {
    let t = schema.ty(parent);
    if (name == b"__schema" || name == b"__type") && parent == schema.query {
        return t.field(name).filter(|f| f.meta).map(FieldDef::Field);
    }
    if name == b"__typename" && t.is_composite() {
        return Some(FieldDef::TypeName);
    }
    own_field(schema, parent, name).map(FieldDef::Field)
}

/// `type.getFields()[name]` of an object or interface type (None for other types)
pub(crate) fn own_field<'a>(schema: &'a Schema, ty: u32, name: &[u8]) -> Option<&'a schema::Field> {
    let t = schema.ty(ty);
    if !t.has_fields() {
        return None;
    }
    t.field(name).filter(|f| !f.meta)
}

pub(crate) struct TypeInfo<'a> {
    schema: &'a Schema,
    type_stack: Vec<Option<TypeRef>>,
    parent_type_stack: Vec<Option<u32>>,
    input_type_stack: Vec<Option<TypeRef>>,
    field_def_stack: Vec<Option<FieldDef<'a>>>,
    /// whether the position has a default value (graphql-js' `_defaultValueStack` entries
    /// `!== undefined`)
    default_value_stack: Vec<bool>,
    directive: Option<&'a schema::Directive>,
    argument: Option<&'a InputValue>,
    /// `__typename`'s type (String!)
    typename_ty: TypeRef,
}

impl<'a> TypeInfo<'a> {
    pub fn new(schema: &'a Schema) -> TypeInfo<'a> {
        let string = schema.type_named(b"String").unwrap_or(0);
        TypeInfo {
            schema,
            type_stack: Vec::new(),
            parent_type_stack: Vec::new(),
            input_type_stack: Vec::new(),
            field_def_stack: Vec::new(),
            default_value_stack: Vec::new(),
            directive: None,
            argument: None,
            typename_ty: TypeRef::NonNull(Rc::new(TypeRef::Named(string))),
        }
    }

    pub fn get_type(&self) -> Option<&TypeRef> {
        self.type_stack.last().and_then(|t| t.as_ref())
    }
    pub fn parent_type(&self) -> Option<u32> {
        self.parent_type_stack.last().copied().flatten()
    }
    pub fn input_type(&self) -> Option<&TypeRef> {
        self.input_type_stack.last().and_then(|t| t.as_ref())
    }
    pub fn parent_input_type(&self) -> Option<&TypeRef> {
        let n = self.input_type_stack.len();
        if n > 1 {
            self.input_type_stack[n - 2].as_ref()
        } else {
            None
        }
    }
    pub fn field_def(&self) -> Option<FieldDef<'a>> {
        self.field_def_stack.last().copied().flatten()
    }
    pub fn default_value(&self) -> bool {
        self.default_value_stack.last().copied().unwrap_or(false)
    }
    pub fn argument(&self) -> Option<&'a InputValue> {
        self.argument
    }
    pub fn field_type(&self, f: FieldDef<'a>) -> &TypeRef {
        match f {
            FieldDef::Field(f) => &f.ty,
            FieldDef::TypeName => &self.typename_ty,
        }
    }

    pub fn enter(&mut self, n: Node<'a>) {
        let schema = self.schema;
        match n {
            Node::SelectionSet(_) => {
                let named = self.get_type().map(|t| t.named());
                self.parent_type_stack
                    .push(named.filter(|&t| schema.ty(t).is_composite()));
            }
            Node::Field(f) => {
                let def = self
                    .parent_type()
                    .and_then(|p| get_field_def(schema, p, &f.name.value));
                let ty = def.map(|d| self.field_type(d).clone());
                self.field_def_stack.push(def);
                self.type_stack.push(ty.filter(|t| is_output(schema, t)));
            }
            Node::Directive(d) => self.directive = schema.directive(&d.name.value),
            Node::Operation(o) => {
                let root = schema.root(o.operation);
                self.type_stack.push(
                    root.filter(|&r| schema.ty(r).kind == Kind::Object)
                        .map(TypeRef::Named),
                );
            }
            Node::InlineFragment(_) | Node::Fragment(_) => {
                let cond = match n {
                    Node::InlineFragment(f) => f.type_condition.as_ref(),
                    Node::Fragment(f) => Some(&f.type_condition),
                    _ => None,
                };
                let ty = match cond {
                    Some(c) => schema.type_named(&c.name.value).map(TypeRef::Named),
                    None => self.get_type().map(|t| TypeRef::Named(t.named())),
                };
                self.type_stack.push(ty.filter(|t| is_output(schema, t)));
            }
            Node::VariableDefinition(v) => {
                let ty = type_from_ast(schema, &v.ty);
                self.input_type_stack
                    .push(ty.filter(|t| is_input(schema, t)));
            }
            Node::Argument(a) => {
                let args: Option<&'a [InputValue]> = match self.directive {
                    Some(d) => Some(&d.args),
                    None => self.field_def().map(|f| f.args()),
                };
                let def = args.and_then(|args| args.iter().find(|x| x.name[..] == a.name.value[..]));
                self.argument = def;
                self.default_value_stack
                    .push(def.is_some_and(|d| d.default.is_some()));
                self.input_type_stack.push(
                    def.map(|d| d.ty.clone())
                        .filter(|t| is_input(schema, t)),
                );
            }
            Node::Value(Value::List(..)) => {
                let list = self.input_type().map(nullable);
                let item = match list {
                    Some(TypeRef::List(i)) => Some((*i).clone()),
                    other => other,
                };
                self.default_value_stack.push(false);
                self.input_type_stack
                    .push(item.filter(|t| is_input(schema, t)));
            }
            Node::ObjectField(f) => {
                let obj = self.input_type().map(|t| t.named());
                let field = obj
                    .filter(|&o| schema.ty(o).kind == Kind::Input)
                    .and_then(|o| schema.ty(o).input_field(&f.name.value));
                self.default_value_stack
                    .push(field.is_some_and(|f| f.default.is_some()));
                self.input_type_stack.push(
                    field
                        .map(|f| f.ty.clone())
                        .filter(|t| is_input(schema, t)),
                );
            }
            _ => {}
        }
    }

    pub fn leave(&mut self, n: Node<'a>) {
        match n {
            Node::SelectionSet(_) => {
                self.parent_type_stack.pop();
            }
            Node::Field(_) => {
                self.field_def_stack.pop();
                self.type_stack.pop();
            }
            Node::Directive(_) => self.directive = None,
            Node::Operation(_) | Node::InlineFragment(_) | Node::Fragment(_) => {
                self.type_stack.pop();
            }
            Node::VariableDefinition(_) => {
                self.input_type_stack.pop();
            }
            Node::Argument(_) => {
                self.argument = None;
                self.default_value_stack.pop();
                self.input_type_stack.pop();
            }
            Node::Value(Value::List(..)) | Node::ObjectField(_) => {
                self.default_value_stack.pop();
                self.input_type_stack.pop();
            }
            _ => {}
        }
    }
}

// ---- type helpers (type/definition.js) ------------------------------------------------------

/// graphql-js' isInputType
pub(crate) fn is_input(schema: &Schema, t: &TypeRef) -> bool {
    schema.ty(t.named()).is_input()
}
/// graphql-js' isOutputType
pub(crate) fn is_output(schema: &Schema, t: &TypeRef) -> bool {
    schema.ty(t.named()).is_output()
}
/// graphql-js' getNullableType
pub(crate) fn nullable(t: &TypeRef) -> TypeRef {
    match t {
        TypeRef::NonNull(i) => (**i).clone(),
        _ => t.clone(),
    }
}
/// a named type of a kind (`isObjectType(type)` & co. of a type that may be wrapped)
pub(crate) fn named_of_kind(schema: &Schema, t: Option<&TypeRef>, kinds: &[Kind]) -> Option<u32> {
    match t {
        Some(TypeRef::Named(i)) if kinds.contains(&schema.ty(*i).kind) => Some(*i),
        _ => None,
    }
}
/// graphql-js' `inspect(type)` / `String(type)`
pub(crate) fn type_str(schema: &Schema, t: &TypeRef) -> String {
    match t {
        TypeRef::Named(i) => String::from_utf8_lossy(&schema.ty(*i).name).into_owned(),
        TypeRef::List(i) => format!("[{}]", type_str(schema, i)),
        TypeRef::NonNull(i) => format!("{}!", type_str(schema, i)),
    }
}
/// graphql-js' `print(typeNode)`
pub(crate) fn print_type_node(t: &ast::Type) -> String {
    match t {
        ast::Type::Named(n) => String::from_utf8_lossy(&n.name.value).into_owned(),
        ast::Type::List(i, _) => format!("[{}]", print_type_node(i)),
        ast::Type::NonNull(i, _) => format!("{}!", print_type_node(i)),
    }
}
/// graphql-js' typeFromAST
pub(crate) fn type_from_ast(schema: &Schema, t: &ast::Type) -> Option<TypeRef> {
    Some(match t {
        ast::Type::Named(n) => TypeRef::Named(schema.type_named(&n.name.value)?),
        ast::Type::List(i, _) => TypeRef::List(Rc::new(type_from_ast(schema, i)?)),
        ast::Type::NonNull(i, _) => TypeRef::NonNull(Rc::new(type_from_ast(schema, i)?)),
    })
}

// ---- typeComparators.js ---------------------------------------------------------------------

/// graphql-js' isTypeSubTypeOf
pub(crate) fn is_type_sub_type_of(schema: &Schema, sub: &TypeRef, sup: &TypeRef) -> bool {
    match (sub, sup) {
        (TypeRef::Named(a), TypeRef::Named(b)) if a == b => true,
        (TypeRef::NonNull(a), TypeRef::NonNull(b)) => is_type_sub_type_of(schema, a, b),
        (_, TypeRef::NonNull(_)) => false,
        (TypeRef::NonNull(a), _) => is_type_sub_type_of(schema, a, sup),
        (TypeRef::List(a), TypeRef::List(b)) => is_type_sub_type_of(schema, a, b),
        (_, TypeRef::List(_)) => false,
        (TypeRef::List(_), _) => false,
        (TypeRef::Named(a), TypeRef::Named(b)) => {
            schema.ty(*b).is_abstract()
                && schema.ty(*a).has_fields()
                && schema.is_sub_type(*b, *a)
        }
    }
}

/// graphql-js' doTypesOverlap (of composite types)
pub(crate) fn do_types_overlap(schema: &Schema, a: u32, b: u32) -> bool {
    if a == b {
        return true;
    }
    let (ta, tb) = (schema.ty(a), schema.ty(b));
    if ta.is_abstract() {
        if tb.is_abstract() {
            return ta.possible.iter().any(|&t| schema.is_sub_type(b, t));
        }
        return schema.is_sub_type(a, b);
    }
    if tb.is_abstract() {
        return schema.is_sub_type(b, a);
    }
    false
}
