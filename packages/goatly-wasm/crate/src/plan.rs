//! The plan IR (JSON, lowered in JS after field collection – see README.md "Plan IR") and its
//! validation. `parse` checks the shape; `crate::index::prepare` resolves fields, types and
//! indexes against the ingested store (and may still reject the plan).

use crate::date::{Part, Program, Tok};
use serde_json::Value;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Scalar {
    String,
    Int,
    Float,
    Boolean,
    Id,
    Date,
}

impl Scalar {
    fn parse(s: &str) -> Option<Scalar> {
        Some(match s {
            "String" => Scalar::String,
            "Int" => Scalar::Int,
            "Float" => Scalar::Float,
            "Boolean" => Scalar::Boolean,
            "ID" => Scalar::Id,
            "Date" => Scalar::Date,
            _ => return None,
        })
    }
}

/// a GraphQL input type of a variable
#[derive(Clone, Debug, PartialEq)]
pub enum GqlType {
    Named(Scalar, bool),
    List(Box<GqlType>, bool),
}

impl GqlType {
    pub fn parse(s: &str) -> Option<GqlType> {
        let s = s.trim();
        let (inner, non_null) = match s.strip_suffix('!') {
            Some(i) => (i.trim(), true),
            None => (s, false),
        };
        if let Some(l) = inner.strip_prefix('[') {
            let l = l.strip_suffix(']')?;
            return Some(GqlType::List(Box::new(GqlType::parse(l)?), non_null));
        }
        Some(GqlType::Named(Scalar::parse(inner)?, non_null))
    }
    pub fn non_null(&self) -> bool {
        match self {
            GqlType::Named(_, n) | GqlType::List(_, n) => *n,
        }
    }
}

#[derive(Clone, Debug)]
pub struct VarDecl {
    pub name: String,
    pub ty: GqlType,
    pub default: Option<Value>,
}

/// where a field's value comes from (resolved by `index::prepare`)
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Slot {
    Unresolved,
    /// the node id (record header)
    Id,
    /// a projected field of the node's row
    Row(u16),
    /// a key of a nested object
    Key,
}

#[derive(Clone, Debug)]
pub struct Field {
    pub name: Box<[u8]>,
    pub slot: Slot,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Shape {
    pub non_null: bool,
    /// Some(item non-null): a list (depth 1)
    pub list: Option<bool>,
}

#[derive(Clone, Debug)]
pub enum Arg {
    Lit(Value),
    Var(usize),
    List(Vec<Arg>),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FilterOp {
    Eq,
    In,
}

#[derive(Clone, Debug)]
pub enum Filter {
    /// eq/in on an own scalar (or list-of-scalar) field
    Own {
        field: Box<[u8]>,
        op: FilterOp,
        value: Arg,
        index: usize,
    },
    /// `{field: {id: {eq}}}` (single link) / `{field: {elemMatch: {id: {eq}}}}` (list link)
    Link {
        field: Box<[u8]>,
        list: bool,
        target: String,
        value: Arg,
        index: usize,
    },
}

#[derive(Clone, Debug)]
pub enum ConnSel {
    TotalCount,
    Typename(Box<[u8]>),
    Nodes(Sel),
}

#[derive(Clone, Debug)]
pub enum Op {
    /// the `__typename` JSON string
    Typename(Box<[u8]>),
    Leaf {
        field: Field,
        scalar: Scalar,
        shape: Shape,
    },
    Date {
        field: Field,
        program: Program,
        shape: Shape,
    },
    Object {
        field: Field,
        sel: Sel,
        shape: Shape,
    },
    Link {
        field: Field,
        target: String,
        target_ix: usize,
        sel: Sel,
        shape: Shape,
    },
    FindOne {
        ty: String,
        ty_ix: usize,
        id: Arg,
        sel: Sel,
        non_null: bool,
    },
    FindMany {
        ty: String,
        ty_ix: usize,
        filter: Option<Filter>,
        sort: Vec<(Box<[u8]>, bool)>,
        /// the index's sort order (None: list order)
        order: Option<usize>,
        skip: Option<Arg>,
        limit: Option<Arg>,
        sel: Vec<(Box<[u8]>, ConnSel)>,
    },
}

/// response key (as a JSON string, quotes included) and op, in collection order
pub type Sel = Vec<(Box<[u8]>, Op)>;

#[derive(Clone, Debug)]
pub struct Plan {
    pub vars: Vec<VarDecl>,
    pub root: Sel,
}

type R<T> = Result<T, String>;

fn s<'a>(v: &'a Value, k: &str) -> R<&'a str> {
    v.get(k)
        .and_then(|x| x.as_str())
        .ok_or_else(|| format!("missing string \"{k}\""))
}

fn key_json(k: &str) -> Box<[u8]> {
    let mut out = Vec::new();
    crate::json::escape_str(k.as_bytes(), &mut out);
    out.into_boxed_slice()
}

fn shape(v: &Value) -> R<Shape> {
    let sh = v.get("shape").ok_or("missing shape")?;
    let non_null = sh.get("nonNull").and_then(|x| x.as_bool()).unwrap_or(false);
    let list = match sh.get("list") {
        None | Some(Value::Null) => None,
        Some(Value::Array(a)) => match a.len() {
            0 => None,
            1 => Some(a[0].as_bool().ok_or("shape.list items are booleans")?),
            _ => return Err("lists nested more than one level".into()),
        },
        _ => return Err("bad shape.list".into()),
    };
    Ok(Shape { non_null, list })
}

fn field(v: &Value) -> R<Field> {
    Ok(Field {
        name: s(v, "field")?.as_bytes().into(),
        slot: Slot::Unresolved,
    })
}

fn arg(v: &Value, vars: &[VarDecl]) -> R<Arg> {
    if let Some(l) = v.get("lit") {
        return Ok(Arg::Lit(l.clone()));
    }
    if let Some(n) = v.get("var").and_then(|x| x.as_str()) {
        return vars
            .iter()
            .position(|d| d.name == n)
            .map(Arg::Var)
            .ok_or_else(|| format!("undeclared variable ${n}"));
    }
    if let Some(Value::Array(items)) = v.get("list") {
        return Ok(Arg::List(
            items.iter().map(|i| arg(i, vars)).collect::<R<_>>()?,
        ));
    }
    Err("bad argument".into())
}

fn program(v: &Value) -> R<Program> {
    let a = v
        .get("program")
        .and_then(|p| p.as_array())
        .ok_or("date without program")?;
    let mut out = Vec::new();
    for p in a {
        match p {
            Value::String(l) => out.push(Part::Lit(l.as_bytes().into())),
            Value::Object(o) => {
                let t = o
                    .get("t")
                    .and_then(|t| t.as_str())
                    .ok_or("bad program token")?;
                out.push(Part::Get(
                    Tok::parse(t).ok_or_else(|| format!("unsupported date token {t}"))?,
                ));
            }
            _ => return Err("bad program part".into()),
        }
    }
    Ok(out)
}

fn sel(v: &Value, vars: &[VarDecl], root: bool) -> R<Sel> {
    let a = v.as_array().ok_or("a selection is not an array")?;
    let mut out = Vec::with_capacity(a.len());
    for item in a {
        let pair = item
            .as_array()
            .filter(|p| p.len() == 2)
            .ok_or("a selection item is not [key, op]")?;
        let key = pair[0].as_str().ok_or("a response key is not a string")?;
        out.push((key_json(key), op(&pair[1], vars, root)?));
    }
    Ok(out)
}

fn op(v: &Value, vars: &[VarDecl], root: bool) -> R<Op> {
    let k = s(v, "k")?;
    if k != "typename" && root != matches!(k, "findOne" | "findMany") {
        return Err(format!(
            "op {k} {} the root",
            if root { "at" } else { "below" }
        ));
    }
    Ok(match k {
        "typename" => Op::Typename(key_json(s(v, "name")?)),
        "leaf" => Op::Leaf {
            field: field(v)?,
            scalar: Scalar::parse(s(v, "scalar")?)
                .ok_or_else(|| format!("unsupported scalar {}", s(v, "scalar").unwrap()))?,
            shape: shape(v)?,
        },
        "date" => Op::Date {
            field: field(v)?,
            program: program(v)?,
            shape: shape(v)?,
        },
        "object" => Op::Object {
            field: field(v)?,
            sel: sel(v.get("sel").ok_or("object without sel")?, vars, false)?,
            shape: shape(v)?,
        },
        "link" => Op::Link {
            field: field(v)?,
            target: s(v, "target")?.to_string(),
            target_ix: usize::MAX,
            sel: sel(v.get("sel").ok_or("link without sel")?, vars, false)?,
            shape: shape(v)?,
        },
        "findOne" => Op::FindOne {
            ty: s(v, "type")?.to_string(),
            ty_ix: usize::MAX,
            id: arg(v.get("id").ok_or("findOne without id")?, vars)?,
            sel: sel(v.get("sel").ok_or("findOne without sel")?, vars, false)?,
            non_null: v.get("nonNull").and_then(|x| x.as_bool()).unwrap_or(false),
        },
        "findMany" => {
            let filter = match v.get("filter") {
                None | Some(Value::Null) => None,
                Some(f) => Some(filter(f, vars)?),
            };
            let mut sort = Vec::new();
            if let Some(Value::Array(a)) = v.get("sort") {
                for e in a {
                    let path = e
                        .get("path")
                        .and_then(|p| p.as_array())
                        .ok_or("sort without path")?;
                    if path.len() != 1 {
                        return Err("sort by a nested path".into());
                    }
                    let f = path[0].as_str().ok_or("bad sort path")?;
                    sort.push((
                        f.as_bytes().into(),
                        e.get("desc").and_then(|d| d.as_bool()).unwrap_or(false),
                    ));
                }
            }
            let opt_arg = |k: &str| -> R<Option<Arg>> {
                match v.get(k) {
                    None | Some(Value::Null) => Ok(None),
                    Some(a) => Ok(Some(arg(a, vars)?)),
                }
            };
            let conn_type = v.get("connType").and_then(|x| x.as_str());
            let a = v
                .get("sel")
                .and_then(|x| x.as_array())
                .ok_or("findMany without sel")?;
            let mut cs = Vec::new();
            for item in a {
                let pair = item
                    .as_array()
                    .filter(|p| p.len() == 2)
                    .ok_or("a selection item is not [key, op]")?;
                let key = key_json(pair[0].as_str().ok_or("a response key is not a string")?);
                let c = match &pair[1] {
                    Value::String(x) if x == "totalCount" => ConnSel::TotalCount,
                    Value::String(x) if x == "typename" => ConnSel::Typename(key_json(
                        conn_type.ok_or("typename of a connection without connType")?,
                    )),
                    Value::Object(o) if o.contains_key("typename") => {
                        ConnSel::Typename(key_json(o["typename"].as_str().ok_or("bad typename")?))
                    }
                    Value::Object(o) if o.contains_key("nodes") => {
                        ConnSel::Nodes(sel(&o["nodes"], vars, false)?)
                    }
                    _ => return Err("unsupported connection field".into()),
                };
                cs.push((key, c));
            }
            Op::FindMany {
                ty: s(v, "type")?.to_string(),
                ty_ix: usize::MAX,
                filter,
                sort,
                order: None,
                skip: opt_arg("skip")?,
                limit: opt_arg("limit")?,
                sel: cs,
            }
        }
        _ => return Err(format!("unsupported op {k}")),
    })
}

fn filter(v: &Value, vars: &[VarDecl]) -> R<Filter> {
    let value = arg(v.get("value").ok_or("filter without value")?, vars)?;
    if let Some(l) = v.get("link").and_then(|x| x.as_str()) {
        if v.get("op").and_then(|x| x.as_str()).unwrap_or("eq") != "eq" {
            return Err("link filters support eq only".into());
        }
        let list = v.get("list").and_then(|x| x.as_bool()).unwrap_or(false);
        let target = s(v, "target")?.to_string();
        return Ok(Filter::Link {
            field: l.as_bytes().into(),
            list,
            target,
            value,
            index: usize::MAX,
        });
    }
    let path = v
        .get("path")
        .and_then(|p| p.as_array())
        .ok_or("filter without path")?;
    if path.len() != 1 {
        return Err("a filter on a nested path".into());
    }
    let f = path[0].as_str().ok_or("bad filter path")?;
    let op = match s(v, "op")? {
        "eq" => FilterOp::Eq,
        "in" => FilterOp::In,
        o => return Err(format!("unsupported filter op {o}")),
    };
    Ok(Filter::Own {
        field: f.as_bytes().into(),
        op,
        value,
        index: usize::MAX,
    })
}

/// Parses a plan's IR JSON.
pub fn parse(bytes: &[u8]) -> R<Plan> {
    let v: Value = serde_json::from_slice(bytes).map_err(|e| format!("plan JSON: {e}"))?;
    let mut vars = Vec::new();
    if let Some(Value::Array(a)) = v.get("vars") {
        for d in a {
            let name = s(d, "name")?.to_string();
            let t = s(d, "type")?;
            let ty = GqlType::parse(t).ok_or_else(|| format!("unsupported variable type {t}"))?;
            let default = d.get("default").cloned();
            vars.push(VarDecl { name, ty, default });
        }
    }
    let root = sel(v.get("root").ok_or("plan without root")?, &vars, true)?;
    Ok(Plan { vars, root })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn types() {
        assert_eq!(
            GqlType::parse("String!"),
            Some(GqlType::Named(Scalar::String, true))
        );
        assert_eq!(
            GqlType::parse("[ID!]"),
            Some(GqlType::List(
                Box::new(GqlType::Named(Scalar::Id, true)),
                false
            ))
        );
        assert_eq!(GqlType::parse("PostFilterInput"), None);
    }

    #[test]
    fn parses() {
        let p = parse(br#"{"vars":[{"name":"id","type":"String!"}],"root":[["post",{"k":"findOne","type":"Post","id":{"var":"id"},"nonNull":false,"sel":[["title",{"k":"leaf","field":"title","scalar":"String","shape":{"nonNull":true,"list":[]}}]]}]]}"#).unwrap();
        assert_eq!(p.vars.len(), 1);
        assert!(matches!(p.root[0].1, Op::FindOne { .. }));
        assert!(parse(
            br#"{"root":[["x",{"k":"leaf","field":"a","scalar":"String","shape":{}}]]}"#
        )
        .is_err());
    }
}
