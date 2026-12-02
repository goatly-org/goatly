//! The schema as the engine sees it (built by goatly from its GraphQLSchema, `engine/schema-ir.ts`
//! there): types, their fields with return types and resolvers. A field resolved by something
//! the engine doesn't run itself is `Resolver::Js`: the engine calls JS for it.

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
}

impl Resolver {
    pub fn has_js(&self) -> bool {
        !matches!(self, Resolver::Prop)
    }
}

#[derive(Debug)]
pub struct Field {
    pub name: Str,
    pub ty: TypeRef,
    pub r: Resolver,
    /// a resolver the query engine must run to filter or sort by the field (`hasCustomResolver`)
    pub custom: bool,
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
}

#[derive(Debug)]
pub struct Schema {
    pub types: Vec<Type>,
    pub by_name: HashMap<Str, u32>,
    pub query: u32,
}

impl Schema {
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
                });
            }
        }
        let possible = match get(t, "possible") {
            Val::List(l) => l.iter().filter_map(num).collect(),
            _ => Vec::new(),
        };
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
        });
    }
    if query as usize >= types.len() {
        return Err("schema: bad query type".into());
    }
    Ok(Schema {
        types,
        by_name,
        query,
    })
}
