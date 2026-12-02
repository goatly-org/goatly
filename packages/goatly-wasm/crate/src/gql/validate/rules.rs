//! The rules of graphql-js' `specifiedRules` (`validation/rules/*.js`) but the long ones
//! (`subscriptions.rs`, `values.rs`, `overlap.rs`), in `specifiedRules`' order.

use super::typeinfo::*;
use super::{s, Cx, Node, Res, Rule};
use crate::fx::{Map as HashMap, Set as HashSet};
use crate::gql::ast::*;
use crate::gql::util::{did_you_mean, natural_compare, suggestion_list};
use crate::schema::{Kind, Schema, TypeRef};
use std::cmp::Ordering;

/// the rules, in graphql-js' `specifiedRules` order (NoUnusedFragmentsRule with
/// `with_no_unused_fragments`)
pub(crate) fn specified<'a>(
    cx: &Cx<'a>,
    with_no_unused_fragments: bool,
) -> Vec<Box<dyn Rule<'a> + 'a>> {
    let (schema, doc) = (cx.schema, cx.doc);
    let mut rules: Vec<Box<dyn Rule<'a> + 'a>> = vec![
        Box::new(ExecutableDefinitions),
        Box::new(UniqueOperationNames::default()),
        Box::new(LoneAnonymousOperation { count: 0 }),
        Box::new(super::subscriptions::SingleFieldSubscriptions::default()),
        Box::new(KnownTypeNames::new(schema, doc)),
        Box::new(FragmentsOnCompositeTypes),
        Box::new(VariablesAreInputTypes),
        Box::new(ScalarLeafs),
        Box::new(FieldsOnCorrectType),
        Box::new(UniqueFragmentNames::default()),
        Box::new(KnownFragmentNames),
    ];
    if with_no_unused_fragments {
        rules.push(Box::new(NoUnusedFragments::default()));
    }
    rules.push(Box::new(PossibleFragmentSpreads));
    rules.push(Box::new(NoFragmentCycles::default()));
    rules.push(Box::new(UniqueVariableNames));
    rules.push(Box::new(NoUndefinedVariables::default()));
    rules.push(Box::new(NoUnusedVariables::default()));
    rules.push(Box::new(KnownDirectives::new(schema, doc)));
    rules.push(Box::new(UniqueDirectivesPerLocation::new(schema, doc)));
    rules.push(Box::new(KnownArgumentNames::new(schema, doc)));
    rules.push(Box::new(UniqueArgumentNames));
    rules.push(Box::new(super::values::ValuesOfCorrectType));
    rules.push(Box::new(ProvidedRequiredArguments::new(schema, doc)));
    rules.push(Box::new(VariablesInAllowedPosition::default()));
    rules.push(Box::new(super::overlap::OverlappingFieldsCanBeMerged::new()));
    rules.push(Box::new(UniqueInputFieldNames::default()));
    rules.push(Box::new(MaxIntrospectionDepth::default()));
    rules
}

fn definition_name(d: &Definition) -> Option<&Name> {
    match d {
        Definition::Operation(d) => d.name.as_ref(),
        Definition::Fragment(d) => Some(&d.name),
        Definition::Schema(_) | Definition::SchemaExtension(_) => None,
        Definition::Type(d) => Some(&d.name),
        Definition::Directive(d) => Some(&d.name),
        Definition::TypeExtension(d) => Some(&d.name),
        Definition::DirectiveExtension(d) => Some(&d.name),
    }
}

fn is_executable(d: &Definition) -> bool {
    matches!(d, Definition::Operation(_) | Definition::Fragment(_))
}

/// graphql-js' groupBy (in the order of the groups' first items)
fn group_by<'a, T>(items: &'a [T], key: impl Fn(&'a T) -> &'a [u8]) -> Vec<(&'a [u8], Vec<&'a T>)> {
    let mut out: Vec<(&'a [u8], Vec<&'a T>)> = Vec::new();
    let mut index: HashMap<&'a [u8], usize> = HashMap::default();
    for item in items {
        let k = key(item);
        match index.get(k) {
            Some(&i) => out[i].1.push(item),
            None => {
                index.insert(k, out.len());
                out.push((k, vec![item]));
            }
        }
    }
    out
}

// ---- ExecutableDefinitionsRule --------------------------------------------------------------

struct ExecutableDefinitions;

impl<'a> Rule<'a> for ExecutableDefinitions {
    fn enter(&mut self, cx: &mut Cx<'a>, n: Node<'a>, _: &[Node<'a>]) -> Res<bool> {
        if let Node::Document(d) = n {
            for def in &d.definitions {
                if !is_executable(def) {
                    let name = match definition_name(def) {
                        Some(n) => format!("\"{}\"", s(&n.value)),
                        None => "schema".to_string(),
                    };
                    cx.report(
                        format!("The {name} definition is not executable."),
                        vec![def.loc()],
                    )?;
                }
            }
            return Ok(false);
        }
        Ok(true)
    }
}

// ---- UniqueOperationNamesRule ---------------------------------------------------------------

#[derive(Default)]
struct UniqueOperationNames<'a> {
    known: HashMap<&'a [u8], Loc>,
}

impl<'a> Rule<'a> for UniqueOperationNames<'a> {
    fn enter(&mut self, cx: &mut Cx<'a>, n: Node<'a>, _: &[Node<'a>]) -> Res<bool> {
        match n {
            Node::Operation(o) => {
                if let Some(name) = &o.name {
                    match self.known.get(&name.value[..]) {
                        Some(&first) => cx.report(
                            format!(
                                "There can be only one operation named \"{}\".",
                                s(&name.value)
                            ),
                            vec![first, name.loc],
                        )?,
                        None => {
                            self.known.insert(&name.value, name.loc);
                        }
                    }
                }
                Ok(false)
            }
            Node::Fragment(_) => Ok(false),
            _ => Ok(true),
        }
    }
}

// ---- LoneAnonymousOperationRule -------------------------------------------------------------

struct LoneAnonymousOperation {
    count: usize,
}

impl<'a> Rule<'a> for LoneAnonymousOperation {
    fn enter(&mut self, cx: &mut Cx<'a>, n: Node<'a>, _: &[Node<'a>]) -> Res<bool> {
        match n {
            Node::Document(d) => {
                self.count = d
                    .definitions
                    .iter()
                    .filter(|d| matches!(d, Definition::Operation(_)))
                    .count();
            }
            Node::Operation(o) if o.name.is_none() && self.count > 1 => {
                cx.report(
                    "This anonymous operation must be the only defined operation.",
                    vec![o.loc],
                )?;
            }
            _ => {}
        }
        Ok(true)
    }
}

// ---- KnownTypeNamesRule ---------------------------------------------------------------------

const STANDARD_TYPE_NAMES: [&str; 13] = [
    "String",
    "Int",
    "Float",
    "Boolean",
    "ID",
    "__Schema",
    "__Directive",
    "__DirectiveLocation",
    "__Type",
    "__Field",
    "__InputValue",
    "__EnumValue",
    "__TypeKind",
];

struct KnownTypeNames<'a> {
    defined: HashSet<&'a [u8]>,
    type_names: Vec<&'a [u8]>,
}

impl<'a> KnownTypeNames<'a> {
    fn new(schema: &'a Schema, doc: &'a Document) -> Self {
        let mut defined = HashSet::default();
        let mut type_names: Vec<&'a [u8]> = schema.types.iter().map(|t| &t.name[..]).collect();
        for d in &doc.definitions {
            if let Definition::Type(t) = d {
                if defined.insert(&t.name.value[..]) {
                    type_names.push(&t.name.value);
                }
            }
        }
        KnownTypeNames {
            defined,
            type_names,
        }
    }
}

impl<'a> Rule<'a> for KnownTypeNames<'a> {
    fn enter(&mut self, cx: &mut Cx<'a>, n: Node<'a>, anc: &[Node<'a>]) -> Res<bool> {
        if let Node::NamedType(t) = n {
            let name = &t.name.value[..];
            if cx.schema.type_named(name).is_none() && !self.defined.contains(name) {
                // (the definition the type is in: graphql-js' `ancestors[2] ?? parent`)
                let is_sdl = !matches!(
                    anc.get(1),
                    Some(Node::Operation(_) | Node::Fragment(_)) | None
                );
                if is_sdl && STANDARD_TYPE_NAMES.iter().any(|s| s.as_bytes() == name) {
                    return Ok(true);
                }
                let suggestions = if is_sdl {
                    let all: Vec<&[u8]> = STANDARD_TYPE_NAMES
                        .iter()
                        .map(|s| s.as_bytes())
                        .chain(self.type_names.iter().copied())
                        .collect();
                    suggestion_list(name, &all)
                } else {
                    suggestion_list(name, &self.type_names)
                };
                cx.report(
                    format!(
                        "Unknown type \"{}\".{}",
                        s(name),
                        did_you_mean(None, &suggestions)
                    ),
                    vec![t.loc],
                )?;
            }
        }
        Ok(true)
    }
}

// ---- FragmentsOnCompositeTypesRule ----------------------------------------------------------

struct FragmentsOnCompositeTypes;

impl<'a> Rule<'a> for FragmentsOnCompositeTypes {
    fn enter(&mut self, cx: &mut Cx<'a>, n: Node<'a>, _: &[Node<'a>]) -> Res<bool> {
        let non_composite = |cx: &Cx<'a>, t: &NamedType| {
            cx.schema
                .type_named(&t.name.value)
                .is_some_and(|i| !cx.schema.ty(i).is_composite())
        };
        match n {
            Node::InlineFragment(f) => {
                if let Some(t) = &f.type_condition {
                    if non_composite(cx, t) {
                        cx.report(
                            format!(
                                "Fragment cannot condition on non composite type \"{}\".",
                                s(&t.name.value)
                            ),
                            vec![t.loc],
                        )?;
                    }
                }
            }
            Node::Fragment(f) => {
                let t = &f.type_condition;
                if non_composite(cx, t) {
                    cx.report(
                        format!(
                            "Fragment \"{}\" cannot condition on non composite type \"{}\".",
                            s(&f.name.value),
                            s(&t.name.value)
                        ),
                        vec![t.loc],
                    )?;
                }
            }
            _ => {}
        }
        Ok(true)
    }
}

// ---- VariablesAreInputTypesRule -------------------------------------------------------------

struct VariablesAreInputTypes;

impl<'a> Rule<'a> for VariablesAreInputTypes {
    fn enter(&mut self, cx: &mut Cx<'a>, n: Node<'a>, _: &[Node<'a>]) -> Res<bool> {
        if let Node::VariableDefinition(v) = n {
            if let Some(t) = type_from_ast(cx.schema, &v.ty) {
                if !is_input(cx.schema, &t) {
                    cx.report(
                        format!(
                            "Variable \"${}\" cannot be non-input type \"{}\".",
                            s(&v.variable.name.value),
                            print_type_node(&v.ty)
                        ),
                        vec![v.ty.loc()],
                    )?;
                }
            }
        }
        Ok(true)
    }
}

// ---- ScalarLeafsRule ------------------------------------------------------------------------

struct ScalarLeafs;

impl<'a> Rule<'a> for ScalarLeafs {
    fn enter(&mut self, cx: &mut Cx<'a>, n: Node<'a>, _: &[Node<'a>]) -> Res<bool> {
        if let Node::Field(f) = n {
            if let Some(t) = cx.ti.get_type() {
                let name = s(&f.name.value);
                let leaf = cx.schema.ty(t.named()).is_leaf();
                let ts = type_str(cx.schema, t);
                match &f.selection_set {
                    Some(set) if leaf => cx.report(
                        format!(
                            "Field \"{name}\" must not have a selection since type \"{ts}\" has no subfields."
                        ),
                        vec![set.loc],
                    )?,
                    None if !leaf => cx.report(
                        format!(
                            "Field \"{name}\" of type \"{ts}\" must have a selection of subfields. Did you mean \"{name} {{ ... }}\"?"
                        ),
                        vec![f.loc],
                    )?,
                    Some(set) if set.selections.is_empty() => cx.report(
                        format!("Field \"{name}\" of type \"{ts}\" must have at least one field selected."),
                        vec![f.loc],
                    )?,
                    _ => {}
                }
            }
        }
        Ok(true)
    }
}

// ---- FieldsOnCorrectTypeRule ----------------------------------------------------------------

struct FieldsOnCorrectType;

impl<'a> Rule<'a> for FieldsOnCorrectType {
    fn enter(&mut self, cx: &mut Cx<'a>, n: Node<'a>, _: &[Node<'a>]) -> Res<bool> {
        if let Node::Field(f) = n {
            if let Some(parent) = cx.ti.parent_type() {
                if cx.ti.field_def().is_none() {
                    let name = &f.name.value[..];
                    let types = suggested_type_names(cx.schema, parent, name);
                    let mut suggestion = did_you_mean(Some("to use an inline fragment on"), &types);
                    if suggestion.is_empty() {
                        suggestion =
                            did_you_mean(None, &suggested_field_names(cx.schema, parent, name));
                    }
                    cx.report(
                        format!(
                            "Cannot query field \"{}\" on type \"{}\".{suggestion}",
                            s(name),
                            s(&cx.schema.ty(parent).name)
                        ),
                        vec![f.loc],
                    )?;
                }
            }
        }
        Ok(true)
    }
}

fn suggested_type_names<'a>(schema: &'a Schema, ty: u32, field: &[u8]) -> Vec<&'a [u8]> {
    let t = schema.ty(ty);
    if !t.is_abstract() {
        return Vec::new();
    }
    let mut suggested: Vec<u32> = Vec::new();
    let mut usage: HashMap<u32, i64> = HashMap::default();
    for &p in &t.possible {
        if own_field(schema, p, field).is_none() {
            continue;
        }
        if !suggested.contains(&p) {
            suggested.push(p);
        }
        usage.insert(p, 1);
        for &i in &schema.ty(p).interfaces {
            if own_field(schema, i, field).is_none() {
                continue;
            }
            if !suggested.contains(&i) {
                suggested.push(i);
            }
            *usage.entry(i).or_insert(0) += 1;
        }
    }
    crate::timsort::sort(&mut suggested, |&a, &b| {
        let diff = usage[&b] - usage[&a];
        if diff != 0 {
            return diff.signum() as i32;
        }
        if schema.ty(a).kind == Kind::Interface && schema.is_sub_type(a, b) {
            return -1;
        }
        if schema.ty(b).kind == Kind::Interface && schema.is_sub_type(b, a) {
            return 1;
        }
        match natural_compare(&schema.ty(a).name, &schema.ty(b).name) {
            Ordering::Less => -1,
            Ordering::Equal => 0,
            Ordering::Greater => 1,
        }
    });
    suggested
        .into_iter()
        .map(|i| &schema.ty(i).name[..])
        .collect()
}

fn suggested_field_names(schema: &Schema, ty: u32, field: &[u8]) -> Vec<Vec<u8>> {
    let t = schema.ty(ty);
    if !t.has_fields() {
        return Vec::new();
    }
    let names: Vec<&[u8]> = t.own_fields().map(|f| &f.name[..]).collect();
    suggestion_list(field, &names)
}

// ---- UniqueFragmentNamesRule ----------------------------------------------------------------

#[derive(Default)]
struct UniqueFragmentNames<'a> {
    known: HashMap<&'a [u8], Loc>,
}

impl<'a> Rule<'a> for UniqueFragmentNames<'a> {
    fn enter(&mut self, cx: &mut Cx<'a>, n: Node<'a>, _: &[Node<'a>]) -> Res<bool> {
        match n {
            Node::Operation(_) => Ok(false),
            Node::Fragment(f) => {
                let name = &f.name;
                match self.known.get(&name.value[..]) {
                    Some(&first) => cx.report(
                        format!(
                            "There can be only one fragment named \"{}\".",
                            s(&name.value)
                        ),
                        vec![first, name.loc],
                    )?,
                    None => {
                        self.known.insert(&name.value, name.loc);
                    }
                }
                Ok(false)
            }
            _ => Ok(true),
        }
    }
}

// ---- KnownFragmentNamesRule -----------------------------------------------------------------

struct KnownFragmentNames;

impl<'a> Rule<'a> for KnownFragmentNames {
    fn enter(&mut self, cx: &mut Cx<'a>, n: Node<'a>, _: &[Node<'a>]) -> Res<bool> {
        if let Node::FragmentSpread(f) = n {
            if cx.fragment(&f.name.value).is_none() {
                cx.report(
                    format!("Unknown fragment \"{}\".", s(&f.name.value)),
                    vec![f.name.loc],
                )?;
            }
        }
        Ok(true)
    }
}

// ---- NoUnusedFragmentsRule ------------------------------------------------------------------

#[derive(Default)]
struct NoUnusedFragments<'a> {
    operations: Vec<&'a OperationDefinition>,
    fragments: Vec<&'a FragmentDefinition>,
}

impl<'a> Rule<'a> for NoUnusedFragments<'a> {
    fn enter(&mut self, _: &mut Cx<'a>, n: Node<'a>, _: &[Node<'a>]) -> Res<bool> {
        match n {
            Node::Operation(o) => {
                self.operations.push(o);
                Ok(false)
            }
            Node::Fragment(f) => {
                self.fragments.push(f);
                Ok(false)
            }
            _ => Ok(true),
        }
    }
    fn leave(&mut self, cx: &mut Cx<'a>, n: Node<'a>, _: &[Node<'a>]) -> Res<()> {
        if let Node::Document(_) = n {
            let (_, used) = cx.recursively_referenced_fragments(&self.operations)?;
            let used: HashSet<&[u8]> = used.iter().map(|f| &f.name.value[..]).collect();
            for f in &self.fragments {
                if !used.contains(&f.name.value[..]) {
                    cx.report(
                        format!("Fragment \"{}\" is never used.", s(&f.name.value)),
                        vec![f.loc],
                    )?;
                }
            }
        }
        Ok(())
    }
}

// ---- PossibleFragmentSpreadsRule ------------------------------------------------------------

struct PossibleFragmentSpreads;

impl<'a> Rule<'a> for PossibleFragmentSpreads {
    fn enter(&mut self, cx: &mut Cx<'a>, n: Node<'a>, _: &[Node<'a>]) -> Res<bool> {
        let schema = cx.schema;
        match n {
            Node::InlineFragment(f) => {
                let frag = named_of_kind(
                    schema,
                    cx.ti.get_type(),
                    &[Kind::Object, Kind::Interface, Kind::Union],
                );
                if let (Some(frag), Some(parent)) = (frag, cx.ti.parent_type()) {
                    if !do_types_overlap(schema, frag, parent) {
                        cx.report(
                            format!(
                                "Fragment cannot be spread here as objects of type \"{}\" can never be of type \"{}\".",
                                s(&schema.ty(parent).name),
                                s(&schema.ty(frag).name)
                            ),
                            vec![f.loc],
                        )?;
                    }
                }
            }
            Node::FragmentSpread(f) => {
                let name = &f.name.value;
                let frag = cx
                    .fragment(name)
                    .and_then(|d| schema.type_named(&d.type_condition.name.value))
                    .filter(|&t| schema.ty(t).is_composite());
                if let (Some(frag), Some(parent)) = (frag, cx.ti.parent_type()) {
                    if !do_types_overlap(schema, frag, parent) {
                        cx.report(
                            format!(
                                "Fragment \"{}\" cannot be spread here as objects of type \"{}\" can never be of type \"{}\".",
                                s(name),
                                s(&schema.ty(parent).name),
                                s(&schema.ty(frag).name)
                            ),
                            vec![f.loc],
                        )?;
                    }
                }
            }
            _ => {}
        }
        Ok(true)
    }
}

// ---- NoFragmentCyclesRule -------------------------------------------------------------------

#[derive(Default)]
struct NoFragmentCycles<'a> {
    visited: HashSet<&'a [u8]>,
    spread_path: Vec<&'a FragmentSpread>,
    index_by_name: HashMap<&'a [u8], usize>,
}

impl<'a> NoFragmentCycles<'a> {
    fn detect(&mut self, cx: &mut Cx<'a>, fragment: &'a FragmentDefinition) -> Res<()> {
        let name = &fragment.name.value[..];
        if !self.visited.insert(name) {
            return Ok(());
        }
        let spreads = cx.fragment_spreads(&fragment.selection_set);
        if spreads.is_empty() {
            return Ok(());
        }
        self.index_by_name.insert(name, self.spread_path.len());
        for &spread in spreads.iter() {
            let spread_name = &spread.name.value[..];
            let cycle_index = self.index_by_name.get(spread_name).copied();
            self.spread_path.push(spread);
            match cycle_index {
                None => {
                    if let Some(f) = cx.fragment(spread_name) {
                        self.detect(cx, f)?;
                    }
                }
                Some(i) => {
                    let cycle = &self.spread_path[i..];
                    let via: Vec<String> = cycle[..cycle.len() - 1]
                        .iter()
                        .map(|s| format!("\"{}\"", super::s(&s.name.value)))
                        .collect();
                    let via = via.join(", ");
                    let message = format!(
                        "Cannot spread fragment \"{}\" within itself{}",
                        s(spread_name),
                        if via.is_empty() {
                            ".".to_string()
                        } else {
                            format!(" via {via}.")
                        }
                    );
                    let locs = cycle.iter().map(|s| s.loc).collect();
                    cx.report(message, locs)?;
                }
            }
            self.spread_path.pop();
        }
        self.index_by_name.remove(name);
        Ok(())
    }
}

impl<'a> Rule<'a> for NoFragmentCycles<'a> {
    fn enter(&mut self, cx: &mut Cx<'a>, n: Node<'a>, _: &[Node<'a>]) -> Res<bool> {
        match n {
            Node::Operation(_) => Ok(false),
            Node::Fragment(f) => {
                self.detect(cx, f)?;
                Ok(false)
            }
            _ => Ok(true),
        }
    }
}

// ---- UniqueVariableNamesRule ----------------------------------------------------------------

struct UniqueVariableNames;

impl<'a> Rule<'a> for UniqueVariableNames {
    fn enter(&mut self, cx: &mut Cx<'a>, n: Node<'a>, _: &[Node<'a>]) -> Res<bool> {
        if let Node::Operation(o) = n {
            for (name, defs) in group_by(&o.variable_definitions, |d| &d.variable.name.value) {
                if defs.len() > 1 {
                    cx.report(
                        format!("There can be only one variable named \"${}\".", s(name)),
                        defs.iter().map(|d| d.variable.name.loc).collect(),
                    )?;
                }
            }
        }
        Ok(true)
    }
}

// ---- NoUndefinedVariablesRule ---------------------------------------------------------------

#[derive(Default)]
struct NoUndefinedVariables<'a> {
    defined: HashSet<&'a [u8]>,
}

impl<'a> Rule<'a> for NoUndefinedVariables<'a> {
    fn enter(&mut self, _: &mut Cx<'a>, n: Node<'a>, _: &[Node<'a>]) -> Res<bool> {
        match n {
            Node::Operation(_) => self.defined.clear(),
            Node::VariableDefinition(v) => {
                self.defined.insert(&v.variable.name.value);
            }
            _ => {}
        }
        Ok(true)
    }
    fn leave(&mut self, cx: &mut Cx<'a>, n: Node<'a>, _: &[Node<'a>]) -> Res<()> {
        if let Node::Operation(op) = n {
            let usages = cx.recursive_variable_usages(op)?;
            for u in usages.iter() {
                let name = &u.node.name.value[..];
                if !self.defined.contains(name) {
                    let message = match &op.name {
                        Some(o) => format!(
                            "Variable \"${}\" is not defined by operation \"{}\".",
                            s(name),
                            s(&o.value)
                        ),
                        None => format!("Variable \"${}\" is not defined.", s(name)),
                    };
                    cx.report(message, vec![u.node.loc, op.loc])?;
                }
            }
        }
        Ok(())
    }
}

// ---- NoUnusedVariablesRule ------------------------------------------------------------------

#[derive(Default)]
struct NoUnusedVariables<'a> {
    defs: Vec<&'a VariableDefinition>,
}

impl<'a> Rule<'a> for NoUnusedVariables<'a> {
    fn enter(&mut self, _: &mut Cx<'a>, n: Node<'a>, _: &[Node<'a>]) -> Res<bool> {
        match n {
            Node::Operation(_) => self.defs.clear(),
            Node::VariableDefinition(v) => self.defs.push(v),
            _ => {}
        }
        Ok(true)
    }
    fn leave(&mut self, cx: &mut Cx<'a>, n: Node<'a>, _: &[Node<'a>]) -> Res<()> {
        if let Node::Operation(op) = n {
            let usages = cx.recursive_variable_usages(op)?;
            let used: HashSet<&[u8]> = usages.iter().map(|u| &u.node.name.value[..]).collect();
            for d in &self.defs {
                let name = &d.variable.name.value[..];
                if !used.contains(name) {
                    let message = match &op.name {
                        Some(o) => format!(
                            "Variable \"${}\" is never used in operation \"{}\".",
                            s(name),
                            s(&o.value)
                        ),
                        None => format!("Variable \"${}\" is never used.", s(name)),
                    };
                    cx.report(message, vec![d.loc])?;
                }
            }
        }
        Ok(())
    }
}

// ---- KnownDirectivesRule --------------------------------------------------------------------

struct KnownDirectives<'a> {
    locations: HashMap<&'a [u8], Vec<&'a [u8]>>,
}

impl<'a> KnownDirectives<'a> {
    fn new(schema: &'a Schema, doc: &'a Document) -> Self {
        let mut locations: HashMap<&'a [u8], Vec<&'a [u8]>> = HashMap::default();
        for d in &schema.directives {
            locations.insert(&d.name, d.locations.iter().map(|l| &l[..]).collect());
        }
        for d in &doc.definitions {
            if let Definition::Directive(d) = d {
                locations.insert(
                    &d.name.value,
                    d.locations.iter().map(|l| &l.value[..]).collect(),
                );
            }
        }
        KnownDirectives { locations }
    }
}

/// graphql-js' getDirectiveLocationForASTPath (`anc`: the directive's ancestors)
fn directive_location(anc: &[Node]) -> Option<&'static str> {
    let applied_to = anc.last()?;
    Some(match applied_to {
        Node::Operation(o) => match o.operation {
            OperationType::Query => "QUERY",
            OperationType::Mutation => "MUTATION",
            OperationType::Subscription => "SUBSCRIPTION",
        },
        Node::Field(_) => "FIELD",
        Node::FragmentSpread(_) => "FRAGMENT_SPREAD",
        Node::InlineFragment(_) => "INLINE_FRAGMENT",
        Node::Fragment(_) => "FRAGMENT_DEFINITION",
        Node::VariableDefinition(_) => "VARIABLE_DEFINITION",
        Node::SchemaDefinition(_) | Node::SchemaExtension(_) => "SCHEMA",
        Node::TypeDefinition(TypeDefinition { kind, .. })
        | Node::TypeExtension(TypeExtension { kind, .. }) => match kind {
            TypeKind::Scalar => "SCALAR",
            TypeKind::Object => "OBJECT",
            TypeKind::Interface => "INTERFACE",
            TypeKind::Union => "UNION",
            TypeKind::Enum => "ENUM",
            TypeKind::InputObject => "INPUT_OBJECT",
        },
        Node::FieldDefinition(_) => "FIELD_DEFINITION",
        Node::EnumValueDefinition(_) => "ENUM_VALUE",
        Node::InputValueDefinition(_) => {
            let parent = anc.get(anc.len().wrapping_sub(2));
            match parent {
                Some(Node::TypeDefinition(t)) if t.kind == TypeKind::InputObject => {
                    "INPUT_FIELD_DEFINITION"
                }
                _ => "ARGUMENT_DEFINITION",
            }
        }
        Node::DirectiveDefinition(_) | Node::DirectiveExtension(_) => "DIRECTIVE_DEFINITION",
        _ => return None,
    })
}

impl<'a> Rule<'a> for KnownDirectives<'a> {
    fn enter(&mut self, cx: &mut Cx<'a>, n: Node<'a>, anc: &[Node<'a>]) -> Res<bool> {
        if let Node::Directive(d) = n {
            let name = &d.name.value[..];
            match self.locations.get(name) {
                None => cx.report(format!("Unknown directive \"@{}\".", s(name)), vec![d.loc])?,
                Some(locations) => {
                    if let Some(candidate) = directive_location(anc) {
                        if !locations.contains(&candidate.as_bytes()) {
                            cx.report(
                                format!(
                                    "Directive \"@{}\" may not be used on {candidate}.",
                                    s(name)
                                ),
                                vec![d.loc],
                            )?;
                        }
                    }
                }
            }
        }
        Ok(true)
    }
}

// ---- UniqueDirectivesPerLocationRule --------------------------------------------------------

struct UniqueDirectivesPerLocation<'a> {
    unique: HashMap<&'a [u8], bool>,
    schema_directives: HashMap<&'a [u8], Loc>,
    type_directives: HashMap<&'a [u8], HashMap<&'a [u8], Loc>>,
    directive_directives: HashMap<&'a [u8], HashMap<&'a [u8], Loc>>,
}

impl<'a> UniqueDirectivesPerLocation<'a> {
    fn new(schema: &'a Schema, doc: &'a Document) -> Self {
        let mut unique = HashMap::default();
        for d in &schema.directives {
            unique.insert(&d.name[..], !d.repeatable);
        }
        for d in &doc.definitions {
            if let Definition::Directive(d) = d {
                unique.insert(&d.name.value[..], !d.repeatable);
            }
        }
        UniqueDirectivesPerLocation {
            unique,
            schema_directives: HashMap::default(),
            type_directives: HashMap::default(),
            directive_directives: HashMap::default(),
        }
    }
}

impl<'a> Rule<'a> for UniqueDirectivesPerLocation<'a> {
    fn enter(&mut self, cx: &mut Cx<'a>, n: Node<'a>, _: &[Node<'a>]) -> Res<bool> {
        let directives = match n.directives() {
            Some(d) => d,
            None => return Ok(true),
        };
        let mut fresh = HashMap::default();
        let seen: &mut HashMap<&'a [u8], Loc> = match n {
            Node::SchemaDefinition(_) | Node::SchemaExtension(_) => &mut self.schema_directives,
            Node::TypeDefinition(TypeDefinition { name, .. })
            | Node::TypeExtension(TypeExtension { name, .. }) => {
                self.type_directives.entry(&name.value).or_default()
            }
            Node::DirectiveDefinition(DirectiveDefinition { name, .. })
            | Node::DirectiveExtension(DirectiveExtension { name, .. }) => {
                self.directive_directives.entry(&name.value).or_default()
            }
            _ => &mut fresh,
        };
        for d in directives {
            let name = &d.name.value[..];
            if self.unique.get(name).copied().unwrap_or(false) {
                match seen.get(name) {
                    Some(&first) => cx.report(
                        format!(
                            "The directive \"@{}\" can only be used once at this location.",
                            s(name)
                        ),
                        vec![first, d.loc],
                    )?,
                    None => {
                        seen.insert(name, d.loc);
                    }
                }
            }
        }
        Ok(true)
    }
}

// ---- KnownArgumentNamesRule -----------------------------------------------------------------

struct KnownArgumentNames<'a> {
    directive_args: HashMap<&'a [u8], Vec<&'a [u8]>>,
}

impl<'a> KnownArgumentNames<'a> {
    fn new(schema: &'a Schema, doc: &'a Document) -> Self {
        let mut directive_args: HashMap<&'a [u8], Vec<&'a [u8]>> = HashMap::default();
        let dedup = |names: Vec<&'a [u8]>| {
            let mut out: Vec<&'a [u8]> = Vec::new();
            for n in names {
                if !out.contains(&n) {
                    out.push(n);
                }
            }
            out
        };
        for d in &schema.directives {
            directive_args.insert(&d.name, dedup(d.args.iter().map(|a| &a.name[..]).collect()));
        }
        for d in &doc.definitions {
            if let Definition::Directive(d) = d {
                directive_args.insert(
                    &d.name.value,
                    dedup(d.arguments.iter().map(|a| &a.name.value[..]).collect()),
                );
            }
        }
        KnownArgumentNames { directive_args }
    }
}

impl<'a> Rule<'a> for KnownArgumentNames<'a> {
    fn enter(&mut self, cx: &mut Cx<'a>, n: Node<'a>, _: &[Node<'a>]) -> Res<bool> {
        match n {
            Node::Directive(d) => {
                let name = &d.name.value[..];
                if let Some(known) = self.directive_args.get(name) {
                    for a in &d.arguments {
                        let arg = &a.name.value[..];
                        if !known.contains(&arg) {
                            let suggestions = suggestion_list(arg, known);
                            cx.report(
                                format!(
                                    "Unknown argument \"{}\" on directive \"@{}\".{}",
                                    s(arg),
                                    s(name),
                                    did_you_mean(None, &suggestions)
                                ),
                                vec![a.loc],
                            )?;
                        }
                    }
                }
                Ok(false)
            }
            Node::Argument(a) => {
                if let (None, Some(field), Some(parent)) =
                    (cx.ti.argument(), cx.ti.field_def(), cx.ti.parent_type())
                {
                    let arg = &a.name.value[..];
                    let names: Vec<&[u8]> = field.args().iter().map(|a| &a.name[..]).collect();
                    let suggestions = suggestion_list(arg, &names);
                    cx.report(
                        format!(
                            "Unknown argument \"{}\" on field \"{}.{}\".{}",
                            s(arg),
                            s(&cx.schema.ty(parent).name),
                            s(field.name()),
                            did_you_mean(None, &suggestions)
                        ),
                        vec![a.loc],
                    )?;
                }
                Ok(true)
            }
            _ => Ok(true),
        }
    }
}

// ---- UniqueArgumentNamesRule ----------------------------------------------------------------

struct UniqueArgumentNames;

impl<'a> Rule<'a> for UniqueArgumentNames {
    fn enter(&mut self, cx: &mut Cx<'a>, n: Node<'a>, _: &[Node<'a>]) -> Res<bool> {
        let args = match n {
            Node::Field(f) => &f.arguments,
            Node::Directive(d) => &d.arguments,
            _ => return Ok(true),
        };
        for (name, nodes) in group_by(args, |a| &a.name.value) {
            if nodes.len() > 1 {
                cx.report(
                    format!("There can be only one argument named \"{}\".", s(name)),
                    nodes.iter().map(|a| a.name.loc).collect(),
                )?;
            }
        }
        Ok(true)
    }
}

// ---- ProvidedRequiredArgumentsRule ----------------------------------------------------------

struct ProvidedRequiredArguments<'a> {
    /// a directive's required arguments: (name, type as text)
    required: HashMap<&'a [u8], Vec<(&'a [u8], String)>>,
}

/// graphql-js' keyMap of (name, value) pairs: the last value of a name, at its first position
fn key_map<'a>(pairs: impl Iterator<Item = (&'a [u8], String)>) -> Vec<(&'a [u8], String)> {
    let mut out: Vec<(&'a [u8], String)> = Vec::new();
    for (k, v) in pairs {
        match out.iter_mut().find(|(n, _)| *n == k) {
            Some(e) => e.1 = v,
            None => out.push((k, v)),
        }
    }
    out
}

impl<'a> ProvidedRequiredArguments<'a> {
    fn new(schema: &'a Schema, doc: &'a Document) -> Self {
        let mut required = HashMap::default();
        for d in &schema.directives {
            required.insert(
                &d.name[..],
                key_map(
                    d.args
                        .iter()
                        .filter(|a| a.is_required())
                        .map(|a| (&a.name[..], type_str(schema, &a.ty))),
                ),
            );
        }
        for d in &doc.definitions {
            if let Definition::Directive(d) = d {
                required.insert(
                    &d.name.value[..],
                    key_map(
                        d.arguments
                            .iter()
                            .filter(|a| {
                                matches!(a.ty, Type::NonNull(..)) && a.default_value.is_none()
                            })
                            .map(|a| (&a.name.value[..], print_type_node(&a.ty))),
                    ),
                );
            }
        }
        ProvidedRequiredArguments { required }
    }
}

impl<'a> Rule<'a> for ProvidedRequiredArguments<'a> {
    fn leave(&mut self, cx: &mut Cx<'a>, n: Node<'a>, _: &[Node<'a>]) -> Res<()> {
        match n {
            Node::Directive(d) => {
                let name = &d.name.value[..];
                if let Some(required) = self.required.get(name) {
                    for (arg, ty) in required {
                        if !d.arguments.iter().any(|a| a.name.value[..] == **arg) {
                            cx.report(
                                format!(
                                    "Directive \"@{}\" argument \"{}\" of type \"{ty}\" is required, but it was not provided.",
                                    s(name),
                                    s(arg)
                                ),
                                vec![d.loc],
                            )?;
                        }
                    }
                }
            }
            Node::Field(f) => {
                if let Some(def) = cx.ti.field_def() {
                    for a in def.args() {
                        if a.is_required()
                            && !f.arguments.iter().any(|x| x.name.value[..] == a.name[..])
                        {
                            cx.report(
                                format!(
                                    "Field \"{}\" argument \"{}\" of type \"{}\" is required, but it was not provided.",
                                    s(def.name()),
                                    s(&a.name),
                                    type_str(cx.schema, &a.ty)
                                ),
                                vec![f.loc],
                            )?;
                        }
                    }
                }
            }
            _ => {}
        }
        Ok(())
    }
}

// ---- VariablesInAllowedPositionRule ---------------------------------------------------------

#[derive(Default)]
struct VariablesInAllowedPosition<'a> {
    defs: HashMap<&'a [u8], &'a VariableDefinition>,
}

/// graphql-js' allowedVariableUsage
fn allowed_variable_usage(
    schema: &Schema,
    var_ty: &TypeRef,
    var_default: Option<&Value>,
    location_ty: &TypeRef,
    location_has_default: bool,
) -> bool {
    if let TypeRef::NonNull(inner) = location_ty {
        if !var_ty.is_non_null() {
            let non_null_default = var_default.is_some_and(|d| !matches!(d, Value::Null(_)));
            if !non_null_default && !location_has_default {
                return false;
            }
            return is_type_sub_type_of(schema, var_ty, inner);
        }
    }
    is_type_sub_type_of(schema, var_ty, location_ty)
}

impl<'a> Rule<'a> for VariablesInAllowedPosition<'a> {
    fn enter(&mut self, _: &mut Cx<'a>, n: Node<'a>, _: &[Node<'a>]) -> Res<bool> {
        match n {
            Node::Operation(_) => self.defs.clear(),
            Node::VariableDefinition(v) => {
                self.defs.insert(&v.variable.name.value, v);
            }
            _ => {}
        }
        Ok(true)
    }
    fn leave(&mut self, cx: &mut Cx<'a>, n: Node<'a>, _: &[Node<'a>]) -> Res<()> {
        if let Node::Operation(op) = n {
            let schema = cx.schema;
            let usages = cx.recursive_variable_usages(op)?;
            for u in usages.iter() {
                let name = &u.node.name.value[..];
                let (def, ty) = match (self.defs.get(name), &u.ty) {
                    (Some(d), Some(t)) => (*d, t),
                    _ => continue,
                };
                let var_ty = type_from_ast(schema, &def.ty);
                if let Some(vt) = &var_ty {
                    if !allowed_variable_usage(
                        schema,
                        vt,
                        def.default_value.as_ref(),
                        ty,
                        u.has_default,
                    ) {
                        cx.report(
                            format!(
                                "Variable \"${}\" of type \"{}\" used in position expecting type \"{}\".",
                                s(name),
                                type_str(schema, vt),
                                type_str(schema, ty)
                            ),
                            vec![def.loc, u.node.loc],
                        )?;
                    }
                }
                if let (Some(parent), Some(vt)) = (
                    named_of_kind(schema, u.parent_ty.as_ref(), &[Kind::Input]),
                    &var_ty,
                ) {
                    if schema.ty(parent).one_of && !vt.is_non_null() {
                        cx.report(
                            format!(
                                "Variable \"${}\" is of type \"{}\" but must be non-nullable to be used for OneOf Input Object \"{}\".",
                                s(name),
                                type_str(schema, vt),
                                s(&schema.ty(parent).name)
                            ),
                            vec![def.loc, u.node.loc],
                        )?;
                    }
                }
            }
        }
        Ok(())
    }
}

// ---- UniqueInputFieldNamesRule --------------------------------------------------------------

#[derive(Default)]
struct UniqueInputFieldNames<'a> {
    stack: Vec<HashMap<&'a [u8], Loc>>,
    known: HashMap<&'a [u8], Loc>,
}

impl<'a> Rule<'a> for UniqueInputFieldNames<'a> {
    fn enter(&mut self, cx: &mut Cx<'a>, n: Node<'a>, _: &[Node<'a>]) -> Res<bool> {
        match n {
            Node::Value(Value::Object(..)) => {
                self.stack.push(std::mem::take(&mut self.known));
            }
            Node::ObjectField(f) => {
                let name = &f.name.value[..];
                match self.known.get(name) {
                    Some(&first) => cx.report(
                        format!("There can be only one input field named \"{}\".", s(name)),
                        vec![first, f.name.loc],
                    )?,
                    None => {
                        self.known.insert(name, f.name.loc);
                    }
                }
            }
            _ => {}
        }
        Ok(true)
    }
    fn leave(&mut self, _: &mut Cx<'a>, n: Node<'a>, _: &[Node<'a>]) -> Res<()> {
        if let Node::Value(Value::Object(..)) = n {
            self.known = self.stack.pop().unwrap_or_default();
        }
        Ok(())
    }
}

// ---- MaxIntrospectionDepthRule --------------------------------------------------------------

const MAX_LISTS_DEPTH: i64 = 3;

#[derive(Default)]
struct MaxIntrospectionDepth<'a> {
    checked: HashMap<&'a [u8], i64>,
    exceeded: HashMap<&'a [u8], i64>,
}

#[derive(Clone, Copy)]
enum Depth<'a> {
    Selection(&'a Selection),
    Fragment(&'a FragmentDefinition),
    Field(&'a Field),
}

impl<'a> MaxIntrospectionDepth<'a> {
    fn check(
        &mut self,
        cx: &Cx<'a>,
        node: Depth<'a>,
        visited: &mut HashMap<&'a [u8], i64>,
        mut depth: i64,
    ) -> bool {
        let node = match node {
            Depth::Selection(Selection::Field(f)) => Depth::Field(f),
            n => n,
        };
        if let Depth::Selection(Selection::FragmentSpread(sp)) = node {
            let name = &sp.name.value[..];
            if let Some(&e) = self.exceeded.get(name) {
                if e <= depth {
                    return true;
                }
            }
            if visited.get(name).is_some_and(|&v| v >= depth)
                || self.checked.get(name).is_some_and(|&c| c >= depth)
            {
                return false;
            }
            let fragment = match cx.fragment(name) {
                Some(f) => f,
                None => return false,
            };
            visited.insert(name, depth);
            if self.check(cx, Depth::Fragment(fragment), visited, depth) {
                self.exceeded.insert(name, depth);
                return true;
            }
            self.checked.insert(name, depth);
            return false;
        }
        let set = match node {
            Depth::Field(f) => {
                if matches!(
                    &f.name.value[..],
                    b"fields" | b"interfaces" | b"possibleTypes" | b"inputFields"
                ) {
                    depth += 1;
                    if depth >= MAX_LISTS_DEPTH {
                        return true;
                    }
                }
                f.selection_set.as_ref()
            }
            Depth::Fragment(f) => Some(&f.selection_set),
            Depth::Selection(Selection::InlineFragment(f)) => Some(&f.selection_set),
            Depth::Selection(_) => None,
        };
        if let Some(set) = set {
            for child in &set.selections {
                if self.check(cx, Depth::Selection(child), visited, depth) {
                    return true;
                }
            }
        }
        false
    }
}

impl<'a> Rule<'a> for MaxIntrospectionDepth<'a> {
    fn enter(&mut self, cx: &mut Cx<'a>, n: Node<'a>, _: &[Node<'a>]) -> Res<bool> {
        if let Node::Field(f) = n {
            if matches!(&f.name.value[..], b"__schema" | b"__type") {
                let mut visited = HashMap::default();
                if self.check(cx, Depth::Field(f), &mut visited, 0) {
                    cx.report("Maximum introspection depth exceeded", vec![f.loc])?;
                    return Ok(false);
                }
            }
        }
        Ok(true)
    }
}
