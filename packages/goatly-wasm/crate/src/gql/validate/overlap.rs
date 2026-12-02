//! graphql-js 16.15's OverlappingFieldsCanBeMergedRule, comparison for comparison: the same
//! caches (collected fields by parent type and selection set, compared fragments per collected
//! fields, the PairSet of compared fragment pairs, overlapping response names per pair of
//! collections, the field pairs' comparisons) – what they skip decides which conflicts are
//! reported – and the same complexity budget (graphql-js aborts the validation when a document
//! makes it compare too much).
//!
//! Types compare by identity in graphql-js (`def1.type === def2.type`): a named type is itself, a
//! wrapped type is the field definition's own (buildSchema makes one per field), here the
//! `TypeRef` in the field's definition.

use super::typeinfo::type_str;
use super::{s, Cx, Node, Res, Rule, Stop};
use crate::fx::Map as HashMap;
use crate::gql::ast::*;
use crate::schema::{self, Kind, Schema, TypeRef};
use std::rc::Rc;

const MAX_CONFLICT_DETAIL_LENGTH: usize = 1000;
const MAX_CONFLICT_NODES: usize = 20;
const MAX_COMPLEXITY_BUDGET: i64 = 500000;

#[derive(Clone, Copy)]
struct FieldDetail<'a> {
    parent: Option<u32>,
    node: &'a Field,
    def: Option<&'a schema::Field>,
    simple_leaf: bool,
    /// identifies the detail (its `info`)
    id: u32,
}

type Group<'a> = Rc<[FieldDetail<'a>]>;

/// graphql-js' collectFields result
struct Collected<'a> {
    grouped: Vec<(&'a [u8], Group<'a>)>,
    index: HashMap<&'a [u8], usize>,
    fragment_names: Rc<[&'a [u8]]>,
    /// `comparedFragments`
    compared_fragments: HashMap<&'a [u8], bool>,
    /// `overlappingFields`, by the other collection
    overlapping: HashMap<usize, Rc<Vec<Overlap<'a>>>>,
}

struct Overlap<'a> {
    name: &'a [u8],
    fields1: Group<'a>,
    fields2: Group<'a>,
}

struct ArgInfo<'a> {
    nodes: &'a [Argument],
    values: HashMap<&'a [u8], &'a Value>,
}

/// graphql-js' fieldDetails.info
struct Info<'a> {
    named: Option<u32>,
    args: Option<Rc<ArgInfo<'a>>>,
}

struct Conflict<'a> {
    name: &'a [u8],
    reason: String,
    fields1: Vec<Loc>,
    fields2: Vec<Loc>,
}

pub(crate) struct OverlappingFieldsCanBeMerged<'a> {
    /// PairSet: (a, b) → weaklyPresent
    compared_pairs: HashMap<(&'a [u8], &'a [u8]), bool>,
    results: Vec<Collected<'a>>,
    cache: HashMap<(Option<u32>, u32), usize>,
    infos: HashMap<u32, Info<'a>>,
    comparisons: HashMap<(u32, u32), Option<String>>,
    stringified: HashMap<u32, Rc<str>>,
    budget: i64,
    next_id: u32,
}

impl<'a> Rule<'a> for OverlappingFieldsCanBeMerged<'a> {
    fn enter(&mut self, cx: &mut Cx<'a>, n: Node<'a>, anc: &[Node<'a>]) -> Res<bool> {
        let set = match n {
            Node::SelectionSet(s) => s,
            _ => return Ok(true),
        };
        if let Some(Node::InlineFragment(_)) = anc.last() {
            return Ok(true);
        }
        if set.selections.len() <= 1
            && !matches!(set.selections.first(), Some(Selection::InlineFragment(_)))
        {
            return Ok(true);
        }
        let parent = cx.ti.parent_type();
        let conflicts = self.find_conflicts_within_selection_set(cx, parent, set)?;
        for c in conflicts {
            let mut locs = c.fields1;
            locs.extend(c.fields2);
            cx.report(
                format!(
                    "Fields \"{}\" conflict because {}. Use different aliases on the fields to fetch both if this was intentional.",
                    abbreviate(&s(c.name)),
                    c.reason
                ),
                locs,
            )?;
        }
        Ok(true)
    }
}

fn abbreviate(text: &str) -> String {
    // (UTF-16 length in graphql-js; names and reasons are ASCII)
    if text.len() > MAX_CONFLICT_DETAIL_LENGTH {
        let mut end = MAX_CONFLICT_DETAIL_LENGTH;
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        format!("{}...", &text[..end])
    } else {
        text.to_string()
    }
}

/// `type1 === type2`
fn same_type(a: &TypeRef, b: &TypeRef) -> bool {
    match (a, b) {
        (TypeRef::Named(x), TypeRef::Named(y)) => x == y,
        _ => std::ptr::eq(a, b),
    }
}

impl<'a> OverlappingFieldsCanBeMerged<'a> {
    pub fn new() -> Self {
        OverlappingFieldsCanBeMerged {
            compared_pairs: HashMap::default(),
            results: Vec::new(),
            cache: HashMap::default(),
            infos: HashMap::default(),
            comparisons: HashMap::default(),
            stringified: HashMap::default(),
            budget: MAX_COMPLEXITY_BUDGET,
            next_id: 0,
        }
    }

    fn spend(&mut self, cost: i64) -> Res<()> {
        self.budget -= cost;
        if self.budget < 0 {
            return Err(Stop::Aborted);
        }
        Ok(())
    }

    fn find_conflicts_within_selection_set(
        &mut self,
        cx: &Cx<'a>,
        parent: Option<u32>,
        set: &'a SelectionSet,
    ) -> Res<Vec<Conflict<'a>>> {
        let mut conflicts = Vec::new();
        let r = self.collect_fields(cx.schema, parent, set);
        self.collect_conflicts_within(cx, &mut conflicts, r)?;
        let names = self.results[r].fragment_names.clone();
        if !names.is_empty() && (!self.results[r].grouped.is_empty() || names.len() > 1) {
            for i in 0..names.len() {
                self.collect_conflicts_between_fields_and_fragment(
                    cx,
                    &mut conflicts,
                    false,
                    r,
                    names[i],
                )?;
                for j in i + 1..names.len() {
                    self.collect_conflicts_between_fragments(
                        cx,
                        &mut conflicts,
                        false,
                        names[i],
                        names[j],
                    )?;
                }
            }
        }
        Ok(conflicts)
    }

    fn collect_conflicts_between_fields_and_fragment(
        &mut self,
        cx: &Cx<'a>,
        conflicts: &mut Vec<Conflict<'a>>,
        exclusive: bool,
        r1: usize,
        fragment_name: &'a [u8],
    ) -> Res<()> {
        self.spend(1)?;
        if self.results[r1].grouped.is_empty() {
            return Ok(());
        }
        let compared = self.results[r1]
            .compared_fragments
            .get(fragment_name)
            .copied();
        if compared == Some(false) || (exclusive && compared == Some(true)) {
            return Ok(());
        }
        self.results[r1]
            .compared_fragments
            .insert(fragment_name, exclusive);
        let fragment = match cx.fragment(fragment_name) {
            Some(f) => f,
            None => return Ok(()),
        };
        let r2 = self.collect_fragment_fields(cx.schema, fragment);
        if r1 == r2 {
            return Ok(());
        }
        self.collect_conflicts_between(cx, conflicts, exclusive, r1, r2)?;
        let names = self.results[r2].fragment_names.clone();
        for &name in names.iter() {
            self.collect_conflicts_between_fields_and_fragment(cx, conflicts, exclusive, r1, name)?;
        }
        Ok(())
    }

    fn pair_set_has(&self, a: &'a [u8], b: &'a [u8], weak: bool) -> bool {
        let has = |a, b| match self.compared_pairs.get(&(a, b)) {
            None => false,
            Some(&r) => weak || r == weak,
        };
        has(a, b) || has(b, a)
    }

    fn collect_conflicts_between_fragments(
        &mut self,
        cx: &Cx<'a>,
        conflicts: &mut Vec<Conflict<'a>>,
        exclusive: bool,
        name1: &'a [u8],
        name2: &'a [u8],
    ) -> Res<()> {
        self.spend(2)?;
        if name1 == name2 {
            return Ok(());
        }
        if self.pair_set_has(name1, name2, exclusive) {
            return Ok(());
        }
        self.compared_pairs.insert((name1, name2), exclusive);
        let (f1, f2) = match (cx.fragment(name1), cx.fragment(name2)) {
            (Some(a), Some(b)) => (a, b),
            _ => return Ok(()),
        };
        let r1 = self.collect_fragment_fields(cx.schema, f1);
        let r2 = self.collect_fragment_fields(cx.schema, f2);
        self.collect_conflicts_between(cx, conflicts, exclusive, r1, r2)?;
        let names2 = self.results[r2].fragment_names.clone();
        for &n2 in names2.iter() {
            self.collect_conflicts_between_fragments(cx, conflicts, exclusive, name1, n2)?;
        }
        let names1 = self.results[r1].fragment_names.clone();
        for &n1 in names1.iter() {
            self.collect_conflicts_between_fragments(cx, conflicts, exclusive, n1, name2)?;
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    fn find_conflicts_between_sub_selection_sets(
        &mut self,
        cx: &Cx<'a>,
        exclusive: bool,
        parent1: Option<u32>,
        set1: &'a SelectionSet,
        parent2: Option<u32>,
        set2: &'a SelectionSet,
    ) -> Res<Vec<Conflict<'a>>> {
        let mut conflicts = Vec::new();
        let r1 = self.collect_fields(cx.schema, parent1, set1);
        let r2 = self.collect_fields(cx.schema, parent2, set2);
        self.collect_conflicts_between(cx, &mut conflicts, exclusive, r1, r2)?;
        let names1 = self.results[r1].fragment_names.clone();
        let names2 = self.results[r2].fragment_names.clone();
        for &n2 in names2.iter() {
            self.collect_conflicts_between_fields_and_fragment(
                cx,
                &mut conflicts,
                exclusive,
                r1,
                n2,
            )?;
        }
        for &n1 in names1.iter() {
            self.collect_conflicts_between_fields_and_fragment(
                cx,
                &mut conflicts,
                exclusive,
                r2,
                n1,
            )?;
        }
        for &n1 in names1.iter() {
            for &n2 in names2.iter() {
                self.collect_conflicts_between_fragments(cx, &mut conflicts, exclusive, n1, n2)?;
            }
        }
        Ok(conflicts)
    }

    fn collect_conflicts_within(
        &mut self,
        cx: &Cx<'a>,
        conflicts: &mut Vec<Conflict<'a>>,
        r: usize,
    ) -> Res<()> {
        let n = self.results[r].grouped.len();
        for g in 0..n {
            let (name, fields) = self.results[r].grouped[g].clone();
            if fields.len() > 1 {
                for i in 0..fields.len() {
                    for j in i + 1..fields.len() {
                        if let Some(c) =
                            self.find_conflict(cx, false, name, fields[i], fields[j])?
                        {
                            conflicts.push(c);
                        }
                    }
                }
            }
        }
        Ok(())
    }

    fn collect_conflicts_between(
        &mut self,
        cx: &Cx<'a>,
        conflicts: &mut Vec<Conflict<'a>>,
        exclusive: bool,
        r1: usize,
        r2: usize,
    ) -> Res<()> {
        if self.results[r1].grouped.is_empty() || self.results[r2].grouped.is_empty() {
            return Ok(());
        }
        let overlapping = self.overlapping_fields(r1, r2)?;
        for o in overlapping.iter() {
            for &f1 in o.fields1.iter() {
                for &f2 in o.fields2.iter() {
                    if let Some(c) = self.find_conflict(cx, exclusive, o.name, f1, f2)? {
                        conflicts.push(c);
                    }
                }
            }
        }
        Ok(())
    }

    fn overlapping_fields(&mut self, r1: usize, r2: usize) -> Res<Rc<Vec<Overlap<'a>>>> {
        if let Some(o) = self.results[r1].overlapping.get(&r2) {
            return Ok(o.clone());
        }
        let mut out = Vec::new();
        for g in 0..self.results[r1].grouped.len() {
            self.spend(1)?;
            let (name, fields1) = &self.results[r1].grouped[g];
            if let Some(&i) = self.results[r2].index.get(name) {
                out.push(Overlap {
                    name,
                    fields1: fields1.clone(),
                    fields2: self.results[r2].grouped[i].1.clone(),
                });
            }
        }
        let out = Rc::new(out);
        self.results[r1].overlapping.insert(r2, out.clone());
        Ok(out)
    }

    fn info(&mut self, d: &FieldDetail<'a>) -> &Info<'a> {
        self.infos.entry(d.id).or_insert_with(|| Info {
            named: d.def.map(|f| f.ty.named()),
            args: if d.node.arguments.is_empty() {
                None
            } else {
                let mut values = HashMap::default();
                for a in &d.node.arguments {
                    values.insert(&a.name.value[..], &a.value);
                }
                Some(Rc::new(ArgInfo {
                    nodes: &d.node.arguments,
                    values,
                }))
            },
        })
    }

    fn find_conflict(
        &mut self,
        cx: &Cx<'a>,
        parent_exclusive: bool,
        name: &'a [u8],
        d1: FieldDetail<'a>,
        d2: FieldDetail<'a>,
    ) -> Res<Option<Conflict<'a>>> {
        let schema = cx.schema;
        let is_object = |t: Option<u32>| t.is_some_and(|t| schema.ty(t).kind == Kind::Object);
        let exclusive = parent_exclusive
            || (d1.parent != d2.parent && is_object(d1.parent) && is_object(d2.parent));
        self.spend(2)?;
        let (node1, node2) = (d1.node, d2.node);
        let same_def_type = match (d1.def, d2.def) {
            (None, None) => true,
            (Some(a), Some(b)) => same_type(&a.ty, &b.ty),
            _ => false,
        };
        if d1.simple_leaf && d2.simple_leaf && same_def_type && node1.name.value == node2.name.value
        {
            return Ok(None);
        }
        if !exclusive {
            let args1 = self.info(&d1).args.clone();
            let args2 = self.info(&d2).args.clone();
            let reason = match self.comparisons.get(&(d1.id, d2.id)) {
                Some(r) => r.clone(),
                None => {
                    let (n1, n2) = (&node1.name.value, &node2.name.value);
                    let r = if n1 != n2 {
                        Some(format!(
                            "\"{}\" and \"{}\" are different fields",
                            abbreviate(&s(n1)),
                            abbreviate(&s(n2))
                        ))
                    } else if self.same_arguments(args1.as_deref(), args2.as_deref())? {
                        None
                    } else {
                        Some("they have differing arguments".to_string())
                    };
                    self.comparisons.insert((d1.id, d2.id), r.clone());
                    r
                }
            };
            if let Some(reason) = reason {
                return Ok(Some(Conflict {
                    name,
                    reason,
                    fields1: vec![node1.loc],
                    fields2: vec![node2.loc],
                }));
            }
        }
        if let (Some(a), Some(b)) = (d1.def, d2.def) {
            if self.do_types_conflict(schema, &a.ty, &b.ty)? {
                return Ok(Some(Conflict {
                    name,
                    reason: format!(
                        "they return conflicting types \"{}\" and \"{}\"",
                        type_str(schema, &a.ty),
                        type_str(schema, &b.ty)
                    ),
                    fields1: vec![node1.loc],
                    fields2: vec![node2.loc],
                }));
            }
        }
        if let (Some(set1), Some(set2)) = (&node1.selection_set, &node2.selection_set) {
            let p1 = self.info(&d1).named;
            let p2 = self.info(&d2).named;
            let conflicts =
                self.find_conflicts_between_sub_selection_sets(cx, exclusive, p1, set1, p2, set2)?;
            return Ok(subfield_conflicts(conflicts, name, node1, node2));
        }
        Ok(None)
    }

    fn same_arguments(&mut self, a1: Option<&ArgInfo<'a>>, a2: Option<&ArgInfo<'a>>) -> Res<bool> {
        let a1 = match a1 {
            None => return Ok(a2.is_none()),
            Some(a) => a,
        };
        let a2 = match a2 {
            Some(a) if a.nodes.len() == a1.nodes.len() => a,
            _ => return Ok(false),
        };
        for arg1 in a1.nodes {
            self.spend(1)?;
            let v2 = match a2.values.get(&arg1.name.value[..]) {
                Some(v) => *v,
                None => return Ok(false),
            };
            if self.stringify(&arg1.value) != self.stringify(v2) {
                return Ok(false);
            }
        }
        Ok(true)
    }

    /// graphql-js' stringifyValue (an encoding with the same equality)
    fn stringify(&mut self, v: &Value) -> Rc<str> {
        let id = v.loc().id;
        if let Some(s) = self.stringified.get(&id) {
            return s.clone();
        }
        let mut out = String::new();
        stringify_into(v, &mut out);
        let out: Rc<str> = Rc::from(out);
        self.stringified.insert(id, out.clone());
        out
    }

    fn do_types_conflict(&mut self, schema: &Schema, t1: &TypeRef, t2: &TypeRef) -> Res<bool> {
        if same_type(t1, t2) {
            return Ok(false);
        }
        self.spend(1)?;
        Ok(match (t1, t2) {
            (TypeRef::List(a), TypeRef::List(b)) => self.do_types_conflict(schema, a, b)?,
            (TypeRef::List(_), _) | (_, TypeRef::List(_)) => true,
            (TypeRef::NonNull(a), TypeRef::NonNull(b)) => self.do_types_conflict(schema, a, b)?,
            (TypeRef::NonNull(_), _) | (_, TypeRef::NonNull(_)) => true,
            (TypeRef::Named(a), TypeRef::Named(b)) => {
                (schema.ty(*a).is_leaf() || schema.ty(*b).is_leaf()) && a != b
            }
        })
    }

    fn collect_fragment_fields(&mut self, schema: &'a Schema, f: &'a FragmentDefinition) -> usize {
        let ty = schema.type_named(&f.type_condition.name.value);
        self.collect_fields(schema, ty, &f.selection_set)
    }

    /// graphql-js' collectFields (cached by parent type and selection set)
    fn collect_fields(
        &mut self,
        schema: &'a Schema,
        parent: Option<u32>,
        set: &'a SelectionSet,
    ) -> usize {
        if let Some(&r) = self.cache.get(&(parent, set.loc.id)) {
            return r;
        }
        let mut grouped: Vec<(&'a [u8], Vec<FieldDetail<'a>>)> = Vec::new();
        let mut index = HashMap::default();
        let mut names: Vec<&'a [u8]> = Vec::new();
        self.collect_fields_impl(schema, parent, set, &mut grouped, &mut index, &mut names);
        let r = self.results.len();
        self.results.push(Collected {
            grouped: grouped.into_iter().map(|(n, g)| (n, Rc::from(g))).collect(),
            index,
            fragment_names: Rc::from(names),
            compared_fragments: HashMap::default(),
            overlapping: HashMap::default(),
        });
        self.cache.insert((parent, set.loc.id), r);
        r
    }

    fn collect_fields_impl(
        &mut self,
        schema: &'a Schema,
        parent: Option<u32>,
        set: &'a SelectionSet,
        grouped: &mut Vec<(&'a [u8], Vec<FieldDetail<'a>>)>,
        index: &mut HashMap<&'a [u8], usize>,
        names: &mut Vec<&'a [u8]>,
    ) {
        for sel in &set.selections {
            match sel {
                Selection::Field(f) => {
                    let def = parent
                        .filter(|&p| schema.ty(p).has_fields())
                        .and_then(|p| schema.ty(p).field(&f.name.value))
                        .filter(|d| !d.meta);
                    let key = &f.response_key()[..];
                    let id = self.next_id;
                    self.next_id += 1;
                    let detail = FieldDetail {
                        parent,
                        node: f,
                        def,
                        simple_leaf: f.arguments.is_empty() && f.selection_set.is_none(),
                        id,
                    };
                    match index.get(key) {
                        Some(&i) => grouped[i].1.push(detail),
                        None => {
                            index.insert(key, grouped.len());
                            grouped.push((key, vec![detail]));
                        }
                    }
                }
                Selection::FragmentSpread(sp) => {
                    let name = &sp.name.value[..];
                    if !names.contains(&name) {
                        names.push(name);
                    }
                }
                Selection::InlineFragment(fr) => {
                    let ty = match &fr.type_condition {
                        Some(c) => schema.type_named(&c.name.value),
                        None => parent,
                    };
                    self.collect_fields_impl(schema, ty, &fr.selection_set, grouped, index, names);
                }
            }
        }
    }
}

/// graphql-js' subfieldConflicts
fn subfield_conflicts<'a>(
    conflicts: Vec<Conflict<'a>>,
    name: &'a [u8],
    node1: &'a Field,
    node2: &'a Field,
) -> Option<Conflict<'a>> {
    if conflicts.is_empty() {
        return None;
    }
    let mut message = String::new();
    for c in &conflicts {
        if !message.is_empty() {
            message.push_str(" and ");
        }
        message.push_str(&format!(
            "subfields \"{}\" conflict because {}",
            abbreviate(&s(c.name)),
            c.reason
        ));
        if message.len() > MAX_CONFLICT_DETAIL_LENGTH {
            break;
        }
    }
    Some(Conflict {
        name,
        reason: abbreviate(&message),
        fields1: conflict_nodes(node1, &conflicts, true),
        fields2: conflict_nodes(node2, &conflicts, false),
    })
}

/// graphql-js' collectConflictNodes
fn conflict_nodes(node: &Field, conflicts: &[Conflict], first: bool) -> Vec<Loc> {
    let mut nodes = vec![node.loc];
    for c in conflicts {
        let remaining = MAX_CONFLICT_NODES - nodes.len();
        let f = if first { &c.fields1 } else { &c.fields2 };
        let start = f.len().saturating_sub(remaining);
        nodes.extend_from_slice(&f[start..]);
        if nodes.len() == MAX_CONFLICT_NODES {
            break;
        }
    }
    nodes
}

fn push_str_escaped(b: &[u8], out: &mut String) {
    out.push('"');
    for &c in b {
        match c {
            b'"' => out.push_str("\\\""),
            b'\\' => out.push_str("\\\\"),
            0x20..=0x7e => out.push(c as char),
            _ => out.push_str(&format!("\\x{c:02x}")),
        }
    }
    out.push('"');
}

fn stringify_into(v: &Value, out: &mut String) {
    match v {
        Value::Variable(var) => {
            out.push_str("[\"Variable\",");
            push_str_escaped(&var.name.value, out);
            out.push(']');
        }
        Value::Object(fields, _) => {
            out.push_str("[\"ObjectValue\",[");
            let mut sorted: Vec<&ObjectField> = fields.iter().collect();
            sorted.sort_by(|a, b| a.name.value.cmp(&b.name.value));
            for (i, f) in sorted.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push('[');
                push_str_escaped(&f.name.value, out);
                out.push(',');
                stringify_into(&f.value, out);
                out.push(']');
            }
            out.push_str("]]");
        }
        Value::List(items, _) => {
            out.push_str("[\"ListValue\",[");
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                stringify_into(item, out);
            }
            out.push_str("]]");
        }
        Value::String(sv) => {
            out.push_str("[\"StringValue\",");
            push_str_escaped(&sv.value, out);
            out.push_str(if sv.block { ",true]" } else { ",false]" });
        }
        Value::Int(t, _) => {
            out.push_str("[\"IntValue\",");
            push_str_escaped(t, out);
            out.push(']');
        }
        Value::Float(t, _) => {
            out.push_str("[\"FloatValue\",");
            push_str_escaped(t, out);
            out.push(']');
        }
        Value::Enum(t, _) => {
            out.push_str("[\"EnumValue\",");
            push_str_escaped(t, out);
            out.push(']');
        }
        Value::Boolean(b, _) => out.push_str(if *b {
            "[\"BooleanValue\",true]"
        } else {
            "[\"BooleanValue\",false]"
        }),
        Value::Null(_) => out.push_str("[\"NullValue\",null]"),
    }
}
