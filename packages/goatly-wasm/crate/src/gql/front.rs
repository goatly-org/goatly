//! What goatly asks of the front end per document: parse it, validate it against the schema, find
//! the operation to execute, and the summaries query extraction needs (`summary`).

use super::ast::{Definition, Document, OperationDefinition, Selection, SelectionSet};
use super::{parser, printer, validate, Error};
use crate::schema::{Kind, Schema};
use crate::val::Str;
use std::rc::Rc;

pub enum Prepared {
    /// a syntax error
    Syntax(Error),
    /// validation errors
    Invalid(Rc<Document>, Vec<Error>),
    Valid(Rc<Document>),
}

/// parses `source` and (with `validate`) validates it
pub fn prepare(schema: &Schema, source: &[u8], validate: bool) -> Prepared {
    let doc = match parser::parse(source) {
        Ok(d) => Rc::new(d),
        Err(e) => return Prepared::Syntax(e),
    };
    if validate {
        let errors = validate::validate(schema, &doc, &validate::Options::default());
        if !errors.is_empty() {
            return Prepared::Invalid(doc, errors);
        }
    }
    Prepared::Valid(doc)
}

/// the document's operations (graphql-js' buildExecutionContext picks the only one)
pub fn operations(doc: &Document) -> Vec<Rc<OperationDefinition>> {
    doc.definitions
        .iter()
        .filter_map(|d| match d {
            Definition::Operation(o) => Some(o.clone()),
            _ => None,
        })
        .collect()
}

/// A definition as query extraction sees it: its kind (`operation`, `fragment`, or `other`), name,
/// operation type, printed text and the fragments it spreads.
pub struct DefSummary {
    pub kind: &'static str,
    pub name: Option<Str>,
    pub operation: Option<&'static str>,
    pub printed: String,
    pub spreads: Vec<Str>,
}

fn spreads_of(set: &SelectionSet, out: &mut Vec<Str>) {
    for s in &set.selections {
        match s {
            Selection::Field(f) => {
                if let Some(ss) = &f.selection_set {
                    spreads_of(ss, out);
                }
            }
            Selection::InlineFragment(f) => spreads_of(&f.selection_set, out),
            Selection::FragmentSpread(f) => {
                if !out.contains(&f.name.value) {
                    out.push(f.name.value.clone());
                }
            }
        }
    }
}

pub fn summary(doc: &Document) -> Vec<DefSummary> {
    doc.definitions
        .iter()
        .map(|d| {
            let mut spreads = Vec::new();
            let (kind, name, operation) = match d {
                Definition::Operation(o) => {
                    spreads_of(&o.selection_set, &mut spreads);
                    (
                        "operation",
                        o.name.as_ref().map(|n| n.value.clone()),
                        Some(o.operation.as_str()),
                    )
                }
                Definition::Fragment(f) => {
                    spreads_of(&f.selection_set, &mut spreads);
                    ("fragment", Some(f.name.value.clone()), None)
                }
                _ => ("other", None, None),
            };
            DefSummary {
                kind,
                name,
                operation,
                printed: printer::print_definition(d),
                spreads,
            }
        })
        .collect()
}

/// Whether the document selects SitePage nodes: fields of type SitePage (`allSitePage { nodes }`,
/// `sitePage`, a link to a page), fields of SitePage (`parent { ... on SitePage { path } }`), and
/// root fields over an interface or union that includes SitePage. (Other abstract fields, e.g.
/// `parent`, read nodes by id: such reads are found when they happen.)
pub fn selects_site_pages(schema: &Schema, doc: &Document) -> bool {
    let site_page = match schema.type_named(b"SitePage") {
        Some(t) if schema.ty(t).kind == Kind::Object => t,
        _ => return false,
    };
    let includes =
        |t: u32| t == site_page || (schema.ty(t).is_abstract() && schema.is_sub_type(t, site_page));
    fn walk(
        schema: &Schema,
        set: &SelectionSet,
        parent: Option<u32>,
        found: &mut dyn FnMut(u32, u32) -> bool,
    ) -> bool {
        for s in &set.selections {
            match s {
                Selection::Field(f) => {
                    let named = parent.and_then(|p| {
                        let t = schema.ty(p);
                        if &f.name.value[..] == b"__typename" {
                            return None;
                        }
                        if !t.has_fields() {
                            return None;
                        }
                        t.field(&f.name.value).map(|d| d.ty.named())
                    });
                    if let (Some(p), Some(n)) = (parent, named) {
                        if found(p, n) {
                            return true;
                        }
                    }
                    if let Some(ss) = &f.selection_set {
                        if walk(
                            schema,
                            ss,
                            named.filter(|&n| schema.ty(n).is_composite()),
                            found,
                        ) {
                            return true;
                        }
                    }
                }
                Selection::InlineFragment(f) => {
                    let t = match &f.type_condition {
                        Some(c) => schema.type_named(&c.name.value),
                        None => parent,
                    };
                    if walk(schema, &f.selection_set, t, found) {
                        return true;
                    }
                }
                Selection::FragmentSpread(_) => {}
            }
        }
        false
    }
    let query = schema.query;
    let mut found = |parent: u32, named: u32| {
        if named == site_page || parent == site_page {
            return true;
        }
        if parent == query {
            // (a connection: the type of its nodes)
            let t = schema.ty(named);
            let nodes = if t.kind == Kind::Object {
                t.field(b"nodes").map(|f| f.ty.named())
            } else {
                None
            };
            return includes(nodes.unwrap_or(named));
        }
        false
    };
    for d in &doc.definitions {
        let hit = match d {
            Definition::Operation(o) => walk(
                schema,
                &o.selection_set,
                schema.root(o.operation),
                &mut found,
            ),
            Definition::Fragment(f) => walk(
                schema,
                &f.selection_set,
                schema.type_named(&f.type_condition.name.value),
                &mut found,
            ),
            _ => false,
        };
        if hit {
            return true;
        }
    }
    false
}
