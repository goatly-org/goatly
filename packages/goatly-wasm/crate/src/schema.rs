//! The schema as the engine sees it (built by goatly from its GraphQLSchema, `engine/schema-ir.ts`
//! there): the whole type system – types, their fields with arguments, return types and
//! resolvers, input types, enum values, directives, descriptions and deprecations – which the
//! front end (`gql/`: validation, coercion, introspection) and the executor read. A field
//! resolved by something the engine doesn't run itself is `Resolver::Js`: the engine calls JS for
//! it.

use crate::fx::Map as HashMap;
use crate::val::{Obj, Str, Val};
use std::rc::Rc;

#[derive(Clone, Debug)]
pub enum TypeRef {
    Named(u32),
    NonNull(Rc<TypeRef>),
    List(Rc<TypeRef>),
}

impl TypeRef {
    pub fn is_non_null(&self) -> bool {
        matches!(self, TypeRef::NonNull(_))
    }
    pub fn named(&self) -> u32 {
        match self {
            TypeRef::Named(t) => *t,
            TypeRef::NonNull(i) | TypeRef::List(i) => i.named(),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Object,
    Interface,
    Union,
    Scalar,
    Enum,
    Input,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Scalar {
    String,
    Int,
    Float,
    Boolean,
    Id,
    /// goatly's `Date`
    Date,
    /// serialized by JS
    Custom,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Agg {
    Distinct,
    Max,
    Min,
    Sum,
    Group,
}

#[derive(Clone, Debug)]
pub enum Resolver {
    /// no resolver: `source[fieldName]` (graphql-js' default field resolver)
    Prop,
    /// a resolver the engine calls in JS
    Js,
    /// `x(...)`: the first node of `types` matching the arguments as filter
    FindOne { ty: Str, types: Rc<[Str]> },
    /// `allX(filter, sort, skip, limit)`
    FindMany { ty: Str, types: Rc<[Str]> },
    /// `@link(by: "id")` of the field's own value, to nodes of `types`
    Link { types: Rc<[Str]> },
    /// `Node.parent`
    Parent,
    /// `Node.children`
    Children,
    /// `childX`: the first child of `types`
    Child { types: Rc<[Str]> },
    /// `childrenX`
    ChildrenOf { types: Rc<[Str]> },
    /// `distinct` / `max` / `min` / `sum` / `group` of a connection
    Agg(Agg),
    /// `@dateformat` of the field's own value
    Date,
    /// a field of the introspection types, or `__schema` / `__type` (`gql/introspect.rs`)
    Intro,
}

impl Resolver {
    /// whether the field has a resolver in JS (strict executions call it there)
    pub fn has_js(&self) -> bool {
        !matches!(self, Resolver::Prop | Resolver::Intro)
    }
}

/// A value only JS has: a default value or an enum's internal value that isn't plain data (the
/// index of it in the IR's table, `Op::JsValue`), or a plain one.
#[derive(Clone, Debug)]
pub enum Ext {
    Val(Val),
    Js(u32),
}

/// an argument, an input field or a directive's argument
#[derive(Debug)]
pub struct InputValue {
    pub name: Str,
    pub description: Option<Str>,
    pub ty: TypeRef,
    /// the internal default value (`defaultValue`); None: no default (undefined)
    pub default: Option<Ext>,
    /// the default as a GraphQL literal (`print(astFromValue(defaultValue, type))`, introspection)
    pub default_text: Option<Str>,
    pub deprecation: Option<Str>,
}

impl InputValue {
    /// graphql-js' isRequiredArgument / isRequiredInputField
    pub fn is_required(&self) -> bool {
        self.ty.is_non_null() && self.default.is_none()
    }
}

#[derive(Debug)]
pub struct Field {
    pub name: Str,
    pub ty: TypeRef,
    pub r: Resolver,
    /// a resolver the query engine must run to filter or sort by the field (`hasCustomResolver`)
    pub custom: bool,
    pub args: Vec<InputValue>,
    pub description: Option<Str>,
    pub deprecation: Option<Str>,
    /// `__schema` / `__type` (the query type's meta fields: not among `getFields()`)
    pub meta: bool,
}

impl Field {
    pub fn arg(&self, name: &[u8]) -> Option<&InputValue> {
        self.args.iter().find(|a| &a.name[..] == name)
    }
}

#[derive(Debug)]
pub struct EnumValue {
    pub name: Str,
    pub description: Option<Str>,
    pub deprecation: Option<Str>,
    /// the internal value
    pub value: Ext,
}

#[derive(Debug)]
pub struct Directive {
    pub name: Str,
    pub description: Option<Str>,
    /// DirectiveLocation names (`FIELD`, `QUERY`, …)
    pub locations: Vec<Str>,
    pub args: Vec<InputValue>,
    pub repeatable: bool,
    /// its `deprecationReason` (graphql-js 16.15's experimental directive deprecation)
    pub deprecation: Option<Str>,
}

impl Directive {
    pub fn arg(&self, name: &[u8]) -> Option<&InputValue> {
        self.args.iter().find(|a| &a.name[..] == name)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ResolveType {
    /// goatly's Node interface: `internal.type` of the value
    Node,
    /// in JS
    Js,
}

#[derive(Debug)]
pub struct Type {
    pub name: Str,
    pub kind: Kind,
    pub fields: Vec<Field>,
    pub by_name: HashMap<Str, u32>,
    /// the object types of an interface or union
    pub possible: Vec<u32>,
    pub is_type_of: bool,
    pub resolve_type: ResolveType,
    pub scalar: Scalar,
    /// an enum's (internal value, name) pairs, when the engine can serialize it
    pub enum_vals: Option<Vec<(Val, Str)>>,
    pub description: Option<Str>,
    /// the interfaces an object or interface type implements
    pub interfaces: Vec<u32>,
    /// the interfaces that implement an interface
    pub sub_interfaces: Vec<u32>,
    /// an input object type's fields
    pub input_fields: Vec<InputValue>,
    /// an enum's values
    pub values: Vec<EnumValue>,
    /// a scalar's `specifiedByURL`
    pub specified_by: Option<Str>,
    /// an input object type with `@oneOf`
    pub one_of: bool,
}

impl Type {
    pub fn field(&self, name: &[u8]) -> Option<&Field> {
        self.by_name.get(name).map(|&i| &self.fields[i as usize])
    }
    pub fn is_abstract(&self) -> bool {
        matches!(self.kind, Kind::Interface | Kind::Union)
    }
    pub fn is_leaf(&self) -> bool {
        matches!(self.kind, Kind::Scalar | Kind::Enum)
    }
    pub fn has_fields(&self) -> bool {
        matches!(self.kind, Kind::Object | Kind::Interface)
    }
    /// graphql-js' isCompositeType
    pub fn is_composite(&self) -> bool {
        matches!(self.kind, Kind::Object | Kind::Interface | Kind::Union)
    }
    /// graphql-js' isInputType (of a named type)
    pub fn is_input(&self) -> bool {
        matches!(self.kind, Kind::Scalar | Kind::Enum | Kind::Input)
    }
    /// graphql-js' isOutputType (of a named type)
    pub fn is_output(&self) -> bool {
        !matches!(self.kind, Kind::Input)
    }
    pub fn input_field(&self, name: &[u8]) -> Option<&InputValue> {
        self.input_fields.iter().find(|f| &f.name[..] == name)
    }
    pub fn enum_value(&self, name: &[u8]) -> Option<&EnumValue> {
        self.values.iter().find(|v| &v.name[..] == name)
    }
    /// the fields of `getFields()` (without the query type's meta fields)
    pub fn own_fields(&self) -> impl Iterator<Item = &Field> {
        self.fields.iter().filter(|f| !f.meta)
    }
}

#[derive(Debug)]
pub struct Schema {
    pub types: Vec<Type>,
    pub by_name: HashMap<Str, u32>,
    pub query: u32,
    pub mutation: Option<u32>,
    pub subscription: Option<u32>,
    pub description: Option<Str>,
    pub directives: Vec<Directive>,
}

impl Schema {
    /// a schema without types (parsing documents needs none)
    pub fn empty() -> Schema {
        Schema {
            types: Vec::new(),
            by_name: HashMap::default(),
            query: 0,
            mutation: None,
            subscription: None,
            description: None,
            directives: Vec::new(),
        }
    }
    pub fn ty(&self, i: u32) -> &Type {
        &self.types[i as usize]
    }
    pub fn type_named(&self, name: &[u8]) -> Option<u32> {
        self.by_name.get(name).copied()
    }
    /// `schema.isSubType(abstract, object)`
    pub fn is_possible(&self, abs: u32, obj: u32) -> bool {
        abs == obj || self.ty(abs).possible.contains(&obj)
    }
    /// graphql-js' `schema.isSubType(abstractType, maybeSubType)` (an object type or an interface)
    pub fn is_sub_type(&self, abs: u32, sub: u32) -> bool {
        let t = self.ty(abs);
        t.possible.contains(&sub) || (t.kind == Kind::Interface && t.sub_interfaces.contains(&sub))
    }
    pub fn directive(&self, name: &[u8]) -> Option<&Directive> {
        self.directives.iter().find(|d| &d.name[..] == name)
    }
    /// the root type of an operation
    pub fn root(&self, op: crate::gql::ast::OperationType) -> Option<u32> {
        use crate::gql::ast::OperationType as O;
        match op {
            O::Query => Some(self.query),
            O::Mutation => self.mutation,
            O::Subscription => self.subscription,
        }
    }
}

// ---- decoding (from the GV value goatly sends) ----------------------------------------------

fn get<'a>(o: &'a Obj, k: &str) -> &'a Val {
    o.get(k.as_bytes()).unwrap_or(&Val::Undef)
}
pub(crate) fn num(v: &Val) -> Option<u32> {
    match v {
        Val::Num(x) if *x >= 0.0 => Some(*x as u32),
        _ => None,
    }
}
pub(crate) fn strs(v: &Val) -> Rc<[Str]> {
    match v {
        Val::List(l) => l
            .iter()
            .filter_map(|x| match x {
                Val::Str(s) => Some(s.clone()),
                _ => None,
            })
            .collect(),
        _ => Rc::from(Vec::new()),
    }
}

fn opt_str(v: &Val) -> Option<Str> {
    match v {
        Val::Str(s) => Some(s.clone()),
        _ => None,
    }
}

/// `dv` (a plain default value) or `dvjs` (the index of one only JS has)
fn ext(o: &Obj, plain: &str, js: &str) -> Option<Ext> {
    if let Some(i) = num(get(o, js)) {
        return Some(Ext::Js(i));
    }
    match o.get(plain.as_bytes()) {
        None | Some(Val::Undef) => None,
        Some(v) => Some(Ext::Val(v.clone())),
    }
}

fn input_values(v: &Val) -> Result<Vec<InputValue>, String> {
    let mut out = Vec::new();
    if let Val::List(l) = v {
        for a in l.iter() {
            let a = match a {
                Val::Obj(a) => a,
                _ => return Err("schema: bad input value".into()),
            };
            out.push(InputValue {
                name: match get(a, "name") {
                    Val::Str(s) => crate::gv::intern(s),
                    _ => return Err("schema: input value without name".into()),
                },
                description: opt_str(get(a, "d")),
                ty: type_ref(get(a, "type"))?,
                default: ext(a, "dv", "dvjs"),
                default_text: opt_str(get(a, "dt")),
                deprecation: opt_str(get(a, "dep")),
            });
        }
    }
    Ok(out)
}

fn idxs(v: &Val) -> Vec<u32> {
    match v {
        Val::List(l) => l.iter().filter_map(num).collect(),
        _ => Vec::new(),
    }
}

fn type_ref(v: &Val) -> Result<TypeRef, String> {
    match v {
        Val::Num(_) => Ok(TypeRef::Named(num(v).ok_or("bad type")?)),
        Val::List(l) if l.len() == 2 => {
            let inner = Rc::new(type_ref(&l[1])?);
            match &l[0] {
                Val::Str(s) if &s[..] == b"!" => Ok(TypeRef::NonNull(inner)),
                Val::Str(s) if &s[..] == b"[" => Ok(TypeRef::List(inner)),
                _ => Err("bad type ref".into()),
            }
        }
        _ => Err("bad type ref".into()),
    }
}

fn resolver(v: &Val) -> Resolver {
    let o = match v {
        Val::Obj(o) => o,
        Val::Undef | Val::Null => return Resolver::Prop,
        _ => return Resolver::Js,
    };
    let k = get(o, "k").as_str().unwrap_or(b"js");
    let ty = || match get(o, "type") {
        Val::Str(s) => s.clone(),
        _ => Rc::from(&b""[..]),
    };
    let types = || strs(get(o, "types"));
    match k {
        b"findOne" => Resolver::FindOne {
            ty: ty(),
            types: types(),
        },
        b"findMany" => Resolver::FindMany {
            ty: ty(),
            types: types(),
        },
        b"link" => Resolver::Link { types: types() },
        b"parent" => Resolver::Parent,
        b"children" => Resolver::Children,
        b"child" => Resolver::Child { types: types() },
        b"childrenOf" => Resolver::ChildrenOf { types: types() },
        b"distinct" => Resolver::Agg(Agg::Distinct),
        b"max" => Resolver::Agg(Agg::Max),
        b"min" => Resolver::Agg(Agg::Min),
        b"sum" => Resolver::Agg(Agg::Sum),
        b"group" => Resolver::Agg(Agg::Group),
        b"date" => Resolver::Date,
        b"intro" => Resolver::Intro,
        _ => Resolver::Js,
    }
}

pub fn decode(v: &Val) -> Result<Schema, String> {
    let o = match v {
        Val::Obj(o) => o,
        _ => return Err("schema: not an object".into()),
    };
    let query = num(get(o, "query")).ok_or("schema: no query type")?;
    let list = match get(o, "types") {
        Val::List(l) => l.clone(),
        _ => return Err("schema: no types".into()),
    };
    let mut types = Vec::with_capacity(list.len());
    let mut by_name = HashMap::default();
    for (i, t) in list.iter().enumerate() {
        let t = match t {
            Val::Obj(t) => t,
            _ => return Err("schema: bad type".into()),
        };
        let name = match get(t, "name") {
            Val::Str(s) => s.clone(),
            _ => return Err("schema: type without name".into()),
        };
        let kind = match get(t, "kind").as_str().unwrap_or(b"") {
            b"O" => Kind::Object,
            b"I" => Kind::Interface,
            b"U" => Kind::Union,
            b"S" => Kind::Scalar,
            b"E" => Kind::Enum,
            _ => Kind::Input,
        };
        let mut fields = Vec::new();
        let mut fnames = HashMap::default();
        if let Val::List(fl) = get(t, "fields") {
            for f in fl.iter() {
                let f = match f {
                    Val::Obj(f) => f,
                    _ => continue,
                };
                let fname = match get(f, "name") {
                    Val::Str(s) => crate::gv::intern(s),
                    _ => continue,
                };
                fnames.insert(fname.clone(), fields.len() as u32);
                fields.push(Field {
                    name: fname,
                    ty: type_ref(get(f, "type"))?,
                    r: resolver(get(f, "r")),
                    custom: matches!(get(f, "custom"), Val::Bool(true)),
                    args: input_values(get(f, "args"))?,
                    description: opt_str(get(f, "d")),
                    deprecation: opt_str(get(f, "dep")),
                    meta: matches!(get(f, "meta"), Val::Bool(true)),
                });
            }
        }
        let possible = idxs(get(t, "possible"));
        let mut values = Vec::new();
        if let Val::List(l) = get(t, "values") {
            for v in l.iter() {
                if let Val::Obj(v) = v {
                    values.push(EnumValue {
                        name: match get(v, "name") {
                            Val::Str(s) => s.clone(),
                            _ => continue,
                        },
                        description: opt_str(get(v, "d")),
                        deprecation: opt_str(get(v, "dep")),
                        value: ext(v, "v", "vjs").unwrap_or(Ext::Val(Val::Undef)),
                    });
                }
            }
        }
        let scalar = match get(t, "scalar").as_str() {
            Some(b"String") => Scalar::String,
            Some(b"Int") => Scalar::Int,
            Some(b"Float") => Scalar::Float,
            Some(b"Boolean") => Scalar::Boolean,
            Some(b"ID") => Scalar::Id,
            Some(b"Date") => Scalar::Date,
            _ => Scalar::Custom,
        };
        let enum_vals = match get(t, "enum") {
            Val::List(l) => Some(
                l.iter()
                    .filter_map(|p| match p {
                        Val::List(p) if p.len() == 2 => match &p[1] {
                            Val::Str(n) => Some((p[0].clone(), n.clone())),
                            _ => None,
                        },
                        _ => None,
                    })
                    .collect(),
            ),
            _ => None,
        };
        by_name.insert(name.clone(), i as u32);
        types.push(Type {
            name,
            kind,
            fields,
            by_name: fnames,
            possible,
            is_type_of: matches!(get(t, "isTypeOf"), Val::Bool(true)),
            resolve_type: match get(t, "resolveType").as_str() {
                Some(b"node") => ResolveType::Node,
                _ => ResolveType::Js,
            },
            scalar,
            enum_vals,
            description: opt_str(get(t, "d")),
            interfaces: idxs(get(t, "ifaces")),
            sub_interfaces: idxs(get(t, "subIfaces")),
            input_fields: input_values(get(t, "inputFields"))?,
            values,
            specified_by: opt_str(get(t, "sbu")),
            one_of: matches!(get(t, "oneOf"), Val::Bool(true)),
        });
    }
    let mut directives = Vec::new();
    if let Val::List(l) = get(o, "directives") {
        for d in l.iter() {
            if let Val::Obj(d) = d {
                directives.push(Directive {
                    name: match get(d, "name") {
                        Val::Str(s) => s.clone(),
                        _ => continue,
                    },
                    description: opt_str(get(d, "d")),
                    locations: strs(get(d, "locs")).to_vec(),
                    args: input_values(get(d, "args"))?,
                    repeatable: matches!(get(d, "rep"), Val::Bool(true)),
                    deprecation: opt_str(get(d, "dep")),
                });
            }
        }
    }
    if query as usize >= types.len() {
        return Err("schema: bad query type".into());
    }
    Ok(Schema {
        types,
        by_name,
        query,
        mutation: num(get(o, "mutation")),
        subscription: num(get(o, "subscription")),
        description: opt_str(get(o, "d")),
        directives,
    })
}
