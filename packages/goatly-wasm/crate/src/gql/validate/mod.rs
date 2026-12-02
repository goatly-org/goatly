//! graphql-js 16.15's `validate(schema, document, rules)` with its `specifiedRules`: the same
//! errors (messages, nodes, order) as
//! `validate(schema, document, specifiedRules.filter((r) => r !== NoUnusedFragmentsRule))`
//! (or with NoUnusedFragmentsRule, `Options::no_unused_fragments == false`).
//!
//! The structure follows graphql-js': one traversal of the document (`walk`, graphql-js' `visit`
//! with the validation keys: descriptions are not visited) with a `TypeInfo` (`typeinfo.rs`,
//! graphql-js' `visitWithTypeInfo`) and the rules run in parallel in `specifiedRules`' order
//! (graphql-js' `visitInParallel`: a rule's `false` from `enter` skips the subtree for that rule
//! only). `Cx` is graphql-js' ValidationContext, with its caches and its fragment work budget
//! (graphql-js 16.15 aborts with "Validation aborted." when a document makes the validation
//! spend too much work on fragments, as does OverlappingFieldsCanBeMergedRule with its own
//! budget).
//!
//! What graphql-js throws out of `validate` (SingleFieldSubscriptionsRule evaluates
//! `@skip` / `@include` like the executor does, with no variables: `@skip(if: $var)` on a
//! subscription's field throws a GraphQLError) is `Err` of `try_validate`.

mod overlap;
mod rules;
mod subscriptions;
mod typeinfo;
mod values;

#[cfg(test)]
mod tests;

use super::ast::*;
use super::Error;
use crate::fx::Map as HashMap;
use crate::schema::{Schema, TypeRef};
use std::rc::Rc;
use typeinfo::TypeInfo;

pub struct Options {
    /// leave out NoUnusedFragmentsRule (goatly validates queries without it)
    pub no_unused_fragments: bool,
    /// graphql-js' `maxErrors` (100)
    pub max_errors: usize,
}

impl Default for Options {
    fn default() -> Self {
        Options {
            no_unused_fragments: true,
            max_errors: 100,
        }
    }
}

/// the errors of the document, in graphql-js' order (an error graphql-js' `validate` throws, see
/// `try_validate`, is the one error)
pub fn validate(schema: &Schema, doc: &Document, options: &Options) -> Vec<Error> {
    try_validate(schema, doc, options).unwrap_or_else(|e| vec![e])
}

/// the errors of the document, in graphql-js' order; Err: the GraphQLError graphql-js'
/// `validate` throws (SingleFieldSubscriptionsRule's evaluation of `@skip` / `@include`)
pub fn try_validate(
    schema: &Schema,
    doc: &Document,
    options: &Options,
) -> Result<Vec<Error>, Error> {
    let mut cx = Cx::new(schema, doc, options.max_errors);
    let mut rules = rules::specified(&cx, !options.no_unused_fragments);
    let n = rules.len();
    let mut par = Parallel {
        cx: &mut cx,
        rules: &mut rules,
        skipping: vec![None; n],
    };
    let r = walk(&mut par, Node::Document(doc), &mut Vec::new());
    match r {
        Ok(()) | Err(Stop::Abort) => {}
        Err(Stop::Aborted) => cx.errors.push(Error::new("Validation aborted.", vec![])),
        Err(Stop::Thrown(e)) => return Err(e),
    }
    Ok(std::mem::take(&mut cx.errors))
}

/// why the traversal stops
pub(crate) enum Stop {
    /// too many errors (the error saying so is reported)
    Abort,
    /// graphql-js' validationAbortedError (too much work)
    Aborted,
    /// a GraphQLError graphql-js throws out of `validate`
    Thrown(Error),
}

pub(crate) type Res<T> = Result<T, Stop>;

/// a node of the document (graphql-js' ASTNode), as the traversal visits it
#[derive(Clone, Copy)]
pub(crate) enum Node<'a> {
    Document(&'a Document),
    Operation(&'a OperationDefinition),
    VariableDefinition(&'a VariableDefinition),
    Variable(&'a Variable),
    SelectionSet(&'a SelectionSet),
    Field(&'a Field),
    Argument(&'a Argument),
    FragmentSpread(&'a FragmentSpread),
    InlineFragment(&'a InlineFragment),
    Fragment(&'a FragmentDefinition),
    /// a value other than a variable
    Value(&'a Value),
    ObjectField(&'a ObjectField),
    Directive(&'a Directive),
    NamedType(&'a NamedType),
    /// a ListType or NonNullType
    WrapType(&'a Type),
    SchemaDefinition(&'a SchemaDefinition),
    OperationTypeDefinition(&'a OperationTypeDefinition),
    TypeDefinition(&'a TypeDefinition),
    TypeExtension(&'a TypeExtension),
    FieldDefinition(&'a FieldDefinition),
    InputValueDefinition(&'a InputValueDefinition),
    EnumValueDefinition(&'a EnumValueDefinition),
    DirectiveDefinition(&'a DirectiveDefinition),
    SchemaExtension(&'a SchemaExtension),
    DirectiveExtension(&'a DirectiveExtension),
}

impl<'a> Node<'a> {
    pub fn loc(&self) -> Loc {
        match *self {
            Node::Document(n) => n.loc,
            Node::Operation(n) => n.loc,
            Node::VariableDefinition(n) => n.loc,
            Node::Variable(n) => n.loc,
            Node::SelectionSet(n) => n.loc,
            Node::Field(n) => n.loc,
            Node::Argument(n) => n.loc,
            Node::FragmentSpread(n) => n.loc,
            Node::InlineFragment(n) => n.loc,
            Node::Fragment(n) => n.loc,
            Node::Value(n) => n.loc(),
            Node::ObjectField(n) => n.loc,
            Node::Directive(n) => n.loc,
            Node::NamedType(n) => n.loc,
            Node::WrapType(n) => n.loc(),
            Node::SchemaDefinition(n) => n.loc,
            Node::OperationTypeDefinition(n) => n.loc,
            Node::TypeDefinition(n) => n.loc,
            Node::TypeExtension(n) => n.loc,
            Node::FieldDefinition(n) => n.loc,
            Node::InputValueDefinition(n) => n.loc,
            Node::EnumValueDefinition(n) => n.loc,
            Node::DirectiveDefinition(n) => n.loc,
            Node::SchemaExtension(n) => n.loc,
            Node::DirectiveExtension(n) => n.loc,
        }
    }
    pub fn id(&self) -> u32 {
        self.loc().id
    }
    /// the node's `directives` (graphql-js' `'directives' in node`)
    pub fn directives(&self) -> Option<&'a [Directive]> {
        Some(match *self {
            Node::Operation(n) => &n.directives,
            Node::VariableDefinition(n) => &n.directives,
            Node::Field(n) => &n.directives,
            Node::FragmentSpread(n) => &n.directives,
            Node::InlineFragment(n) => &n.directives,
            Node::Fragment(n) => &n.directives,
            Node::SchemaDefinition(n) => &n.directives,
            Node::TypeDefinition(n) => &n.directives,
            Node::TypeExtension(n) => &n.directives,
            Node::FieldDefinition(n) => &n.directives,
            Node::InputValueDefinition(n) => &n.directives,
            Node::EnumValueDefinition(n) => &n.directives,
            Node::DirectiveDefinition(n) => &n.directives,
            Node::SchemaExtension(n) => &n.directives,
            Node::DirectiveExtension(n) => &n.directives,
            _ => return None,
        })
    }
}

pub(crate) fn definition_node(d: &Definition) -> Node<'_> {
    match d {
        Definition::Operation(n) => Node::Operation(n),
        Definition::Fragment(n) => Node::Fragment(n),
        Definition::Schema(n) => Node::SchemaDefinition(n),
        Definition::Type(n) => Node::TypeDefinition(n),
        Definition::Directive(n) => Node::DirectiveDefinition(n),
        Definition::SchemaExtension(n) => Node::SchemaExtension(n),
        Definition::TypeExtension(n) => Node::TypeExtension(n),
        Definition::DirectiveExtension(n) => Node::DirectiveExtension(n),
    }
}

pub(crate) fn value_node(v: &Value) -> Node<'_> {
    match v {
        Value::Variable(var) => Node::Variable(var),
        _ => Node::Value(v),
    }
}

pub(crate) fn type_node(t: &Type) -> Node<'_> {
    match t {
        Type::Named(n) => Node::NamedType(n),
        _ => Node::WrapType(t),
    }
}

/// graphql-js' visitor (with the validation keys); `enter` → false: the node's subtree and its
/// `leave` are skipped
pub(crate) trait Visitor<'a> {
    fn enter(&mut self, n: Node<'a>, anc: &[Node<'a>]) -> Res<bool>;
    fn leave(&mut self, n: Node<'a>, anc: &[Node<'a>]) -> Res<()>;
}

/// graphql-js' `visit(node, visitor, QueryDocumentKeysToValidate)` (Name nodes, which no rule
/// visits, left out); `anc`: the node's ancestors (graphql-js' `ancestors` without the arrays)
pub(crate) fn walk<'a, V: Visitor<'a>>(v: &mut V, n: Node<'a>, anc: &mut Vec<Node<'a>>) -> Res<()> {
    if !v.enter(n, anc)? {
        return Ok(());
    }
    anc.push(n);
    fn dirs<'a, V: Visitor<'a>>(v: &mut V, d: &'a [Directive], anc: &mut Vec<Node<'a>>) -> Res<()> {
        for d in d {
            walk(v, Node::Directive(d), anc)?;
        }
        Ok(())
    }
    fn args<'a, V: Visitor<'a>>(v: &mut V, a: &'a [Argument], anc: &mut Vec<Node<'a>>) -> Res<()> {
        for a in a {
            walk(v, Node::Argument(a), anc)?;
        }
        Ok(())
    }
    fn input_values<'a, V: Visitor<'a>>(
        v: &mut V,
        a: &'a [InputValueDefinition],
        anc: &mut Vec<Node<'a>>,
    ) -> Res<()> {
        for a in a {
            walk(v, Node::InputValueDefinition(a), anc)?;
        }
        Ok(())
    }
    fn named<'a, V: Visitor<'a>>(
        v: &mut V,
        a: &'a [NamedType],
        anc: &mut Vec<Node<'a>>,
    ) -> Res<()> {
        for a in a {
            walk(v, Node::NamedType(a), anc)?;
        }
        Ok(())
    }
    fn selections<'a, V: Visitor<'a>>(
        v: &mut V,
        s: &'a SelectionSet,
        anc: &mut Vec<Node<'a>>,
    ) -> Res<()> {
        walk(v, Node::SelectionSet(s), anc)
    }
    // the parts of a type definition / extension, in graphql-js' keys' order
    #[allow(clippy::too_many_arguments)]
    fn type_parts<'a, V: Visitor<'a>>(
        v: &mut V,
        kind: TypeKind,
        interfaces: &'a [NamedType],
        directives: &'a [Directive],
        fields: &'a [FieldDefinition],
        types: &'a [NamedType],
        values: &'a [EnumValueDefinition],
        input_fields: &'a [InputValueDefinition],
        anc: &mut Vec<Node<'a>>,
    ) -> Res<()> {
        match kind {
            TypeKind::Object | TypeKind::Interface => {
                named(v, interfaces, anc)?;
                dirs(v, directives, anc)?;
                for f in fields {
                    walk(v, Node::FieldDefinition(f), anc)?;
                }
            }
            TypeKind::Union => {
                dirs(v, directives, anc)?;
                named(v, types, anc)?;
            }
            TypeKind::Enum => {
                dirs(v, directives, anc)?;
                for e in values {
                    walk(v, Node::EnumValueDefinition(e), anc)?;
                }
            }
            TypeKind::InputObject => {
                dirs(v, directives, anc)?;
                input_values(v, input_fields, anc)?;
            }
            TypeKind::Scalar => dirs(v, directives, anc)?,
        }
        Ok(())
    }
    match n {
        Node::Document(d) => {
            for def in &d.definitions {
                walk(v, definition_node(def), anc)?;
            }
        }
        Node::Operation(o) => {
            for vd in &o.variable_definitions {
                walk(v, Node::VariableDefinition(vd), anc)?;
            }
            dirs(v, &o.directives, anc)?;
            selections(v, &o.selection_set, anc)?;
        }
        Node::VariableDefinition(vd) => {
            walk(v, Node::Variable(&vd.variable), anc)?;
            walk(v, type_node(&vd.ty), anc)?;
            if let Some(dv) = &vd.default_value {
                walk(v, value_node(dv), anc)?;
            }
            dirs(v, &vd.directives, anc)?;
        }
        Node::Variable(_) | Node::NamedType(_) => {}
        Node::SelectionSet(s) => {
            for sel in &s.selections {
                let child = match sel {
                    Selection::Field(f) => Node::Field(f),
                    Selection::FragmentSpread(f) => Node::FragmentSpread(f),
                    Selection::InlineFragment(f) => Node::InlineFragment(f),
                };
                walk(v, child, anc)?;
            }
        }
        Node::Field(f) => {
            args(v, &f.arguments, anc)?;
            dirs(v, &f.directives, anc)?;
            if let Some(s) = &f.selection_set {
                selections(v, s, anc)?;
            }
        }
        Node::Argument(a) => walk(v, value_node(&a.value), anc)?,
        Node::FragmentSpread(f) => dirs(v, &f.directives, anc)?,
        Node::InlineFragment(f) => {
            if let Some(t) = &f.type_condition {
                walk(v, Node::NamedType(t), anc)?;
            }
            dirs(v, &f.directives, anc)?;
            selections(v, &f.selection_set, anc)?;
        }
        Node::Fragment(f) => {
            walk(v, Node::NamedType(&f.type_condition), anc)?;
            dirs(v, &f.directives, anc)?;
            selections(v, &f.selection_set, anc)?;
        }
        Node::Value(val) => match val {
            Value::List(items, _) => {
                for i in items {
                    walk(v, value_node(i), anc)?;
                }
            }
            Value::Object(fields, _) => {
                for f in fields {
                    walk(v, Node::ObjectField(f), anc)?;
                }
            }
            _ => {}
        },
        Node::ObjectField(f) => walk(v, value_node(&f.value), anc)?,
        Node::Directive(d) => args(v, &d.arguments, anc)?,
        Node::WrapType(t) => match t {
            Type::List(i, _) | Type::NonNull(i, _) => walk(v, type_node(i), anc)?,
            Type::Named(_) => {}
        },
        Node::SchemaDefinition(s) => {
            dirs(v, &s.directives, anc)?;
            for o in &s.operation_types {
                walk(v, Node::OperationTypeDefinition(o), anc)?;
            }
        }
        Node::SchemaExtension(s) => {
            dirs(v, &s.directives, anc)?;
            for o in &s.operation_types {
                walk(v, Node::OperationTypeDefinition(o), anc)?;
            }
        }
        Node::OperationTypeDefinition(o) => walk(v, Node::NamedType(&o.ty), anc)?,
        Node::TypeDefinition(t) => type_parts(
            v,
            t.kind,
            &t.interfaces,
            &t.directives,
            &t.fields,
            &t.types,
            &t.values,
            &t.input_fields,
            anc,
        )?,
        Node::TypeExtension(t) => type_parts(
            v,
            t.kind,
            &t.interfaces,
            &t.directives,
            &t.fields,
            &t.types,
            &t.values,
            &t.input_fields,
            anc,
        )?,
        Node::FieldDefinition(f) => {
            input_values(v, &f.arguments, anc)?;
            walk(v, type_node(&f.ty), anc)?;
            dirs(v, &f.directives, anc)?;
        }
        Node::InputValueDefinition(i) => {
            walk(v, type_node(&i.ty), anc)?;
            if let Some(dv) = &i.default_value {
                walk(v, value_node(dv), anc)?;
            }
            dirs(v, &i.directives, anc)?;
        }
        Node::EnumValueDefinition(e) => dirs(v, &e.directives, anc)?,
        Node::DirectiveDefinition(d) => {
            input_values(v, &d.arguments, anc)?;
            dirs(v, &d.directives, anc)?;
        }
        Node::DirectiveExtension(d) => dirs(v, &d.directives, anc)?,
    }
    anc.pop();
    v.leave(n, anc)
}

/// a validation rule (graphql-js' rule visitor): `enter` → false skips the node's subtree (and
/// its `leave`) for this rule
pub(crate) trait Rule<'a> {
    fn enter(&mut self, _cx: &mut Cx<'a>, _n: Node<'a>, _anc: &[Node<'a>]) -> Res<bool> {
        Ok(true)
    }
    fn leave(&mut self, _cx: &mut Cx<'a>, _n: Node<'a>, _anc: &[Node<'a>]) -> Res<()> {
        Ok(())
    }
}

/// graphql-js' `visitWithTypeInfo(typeInfo, visitInParallel(rules))`
struct Parallel<'a, 'c> {
    cx: &'c mut Cx<'a>,
    rules: &'c mut Vec<Box<dyn Rule<'a> + 'a>>,
    /// the node each rule skips (graphql-js' `skipping`)
    skipping: Vec<Option<u32>>,
}

impl<'a, 'c> Visitor<'a> for Parallel<'a, 'c> {
    fn enter(&mut self, n: Node<'a>, anc: &[Node<'a>]) -> Res<bool> {
        self.cx.ti.enter(n);
        for (i, rule) in self.rules.iter_mut().enumerate() {
            if self.skipping[i].is_none() && !rule.enter(self.cx, n, anc)? {
                self.skipping[i] = Some(n.id());
            }
        }
        Ok(true)
    }
    fn leave(&mut self, n: Node<'a>, anc: &[Node<'a>]) -> Res<()> {
        for (i, rule) in self.rules.iter_mut().enumerate() {
            match self.skipping[i] {
                None => rule.leave(self.cx, n, anc)?,
                Some(id) if id == n.id() => self.skipping[i] = None,
                Some(_) => {}
            }
        }
        self.cx.ti.leave(n);
        Ok(())
    }
}

/// a variable's use (graphql-js' VariableUsage)
#[derive(Clone)]
pub(crate) struct Usage<'a> {
    pub node: &'a Variable,
    pub ty: Option<TypeRef>,
    /// whether the position has a default value (`defaultValue !== undefined`)
    pub has_default: bool,
    pub parent_ty: Option<TypeRef>,
}

/// graphql-js' ValidationContext
pub(crate) struct Cx<'a> {
    pub schema: &'a Schema,
    pub doc: &'a Document,
    pub ti: TypeInfo<'a>,
    pub errors: Vec<Error>,
    max_errors: usize,
    /// graphql-js' `getFragment` (the last fragment of a name)
    fragments: HashMap<&'a [u8], &'a FragmentDefinition>,
    /// graphql-js' `_fragmentSpreads`, by selection set
    fragment_spreads: HashMap<u32, Rc<Vec<&'a FragmentSpread>>>,
    /// graphql-js' `_recursivelyReferencedFragments` (a SetMap of fragment names)
    rec_fragments: HashMap<Vec<u32>, Rc<Vec<&'a FragmentDefinition>>>,
    set_member_ids: HashMap<&'a [u8], u32>,
    /// graphql-js' `_variableUsages`, by operation / fragment
    var_usages: HashMap<u32, Rc<Vec<Usage<'a>>>>,
    /// graphql-js' `_recursiveVariableUsages` of operations
    rec_var_usages: HashMap<u32, Rc<Vec<Usage<'a>>>>,
    /// … and of lists of fragments (by their SetMap key)
    rec_var_usages_frags: HashMap<Vec<u32>, Rc<Vec<Usage<'a>>>>,
    remaining_fragment_work: i64,
}

impl<'a> Cx<'a> {
    fn new(schema: &'a Schema, doc: &'a Document, max_errors: usize) -> Cx<'a> {
        let mut fragments = HashMap::default();
        for d in &doc.definitions {
            if let Definition::Fragment(f) = d {
                fragments.insert(&f.name.value[..], &**f);
            }
        }
        Cx {
            schema,
            doc,
            ti: TypeInfo::new(schema),
            errors: Vec::new(),
            max_errors,
            fragments,
            fragment_spreads: HashMap::default(),
            rec_fragments: HashMap::default(),
            set_member_ids: HashMap::default(),
            var_usages: HashMap::default(),
            rec_var_usages: HashMap::default(),
            rec_var_usages_frags: HashMap::default(),
            remaining_fragment_work: 50000,
        }
    }

    /// graphql-js' `reportError` (with validate's `maxErrors`)
    pub fn report(&mut self, message: impl Into<String>, locs: Vec<Loc>) -> Res<()> {
        if self.errors.len() >= self.max_errors {
            self.errors.push(Error::new(
                "Too many validation errors, error limit reached. Validation aborted.",
                vec![],
            ));
            return Err(Stop::Abort);
        }
        self.errors.push(Error::new(message, locs));
        Ok(())
    }

    pub fn fragment(&self, name: &[u8]) -> Option<&'a FragmentDefinition> {
        self.fragments.get(name).copied()
    }

    /// graphql-js' `spendFragmentWork`
    pub fn spend_fragment_work(&mut self, cost: usize) -> Res<()> {
        self.remaining_fragment_work -= cost as i64;
        if self.remaining_fragment_work < 0 {
            return Err(Stop::Aborted);
        }
        Ok(())
    }

    /// graphql-js' `getFragmentSpreads(selectionSet)`
    pub fn fragment_spreads(&mut self, set: &'a SelectionSet) -> Rc<Vec<&'a FragmentSpread>> {
        if let Some(s) = self.fragment_spreads.get(&set.loc.id) {
            return s.clone();
        }
        let mut spreads = Vec::new();
        let mut to_visit = vec![set];
        while let Some(set) = to_visit.pop() {
            for sel in &set.selections {
                match sel {
                    Selection::FragmentSpread(s) => spreads.push(s),
                    Selection::Field(f) => {
                        if let Some(s) = &f.selection_set {
                            to_visit.push(s);
                        }
                    }
                    Selection::InlineFragment(f) => to_visit.push(&f.selection_set),
                }
            }
        }
        let spreads = Rc::new(spreads);
        self.fragment_spreads.insert(set.loc.id, spreads.clone());
        spreads
    }

    fn set_key(&mut self, names: &[&'a [u8]]) -> Vec<u32> {
        let mut ids: Vec<u32> = names
            .iter()
            .map(|n| {
                let next = self.set_member_ids.len() as u32;
                *self.set_member_ids.entry(n).or_insert(next)
            })
            .collect();
        ids.sort_unstable();
        ids
    }

    /// graphql-js' `getRecursivelyReferencedFragmentsForOperations(operations)`, with the
    /// fragments' SetMap key
    pub fn recursively_referenced_fragments(
        &mut self,
        operations: &[&'a OperationDefinition],
    ) -> Res<(Vec<u32>, Rc<Vec<&'a FragmentDefinition>>)> {
        let mut names: Vec<&'a [u8]> = Vec::new();
        let mut seen: crate::fx::Set<&'a [u8]> = Default::default();
        for op in operations {
            for s in self.fragment_spreads(&op.selection_set).iter() {
                if seen.insert(&s.name.value) {
                    names.push(&s.name.value);
                }
            }
        }
        let key = self.set_key(&names);
        if let Some(f) = self.rec_fragments.get(&key) {
            return Ok((key, f.clone()));
        }
        let mut fragments = Vec::new();
        self.spend_fragment_work(names.len())?;
        let mut i = 0;
        while i < names.len() {
            if let Some(fragment) = self.fragment(names[i]) {
                fragments.push(fragment);
                let spreads = self.fragment_spreads(&fragment.selection_set);
                self.spend_fragment_work(spreads.len())?;
                for s in spreads.iter() {
                    if seen.insert(&s.name.value) {
                        names.push(&s.name.value);
                    }
                }
            }
            i += 1;
        }
        let fragments = Rc::new(fragments);
        self.rec_fragments.insert(key.clone(), fragments.clone());
        Ok((key, fragments))
    }

    /// graphql-js' `getVariableUsages(node)` (an operation or a fragment)
    pub fn variable_usages(&mut self, node: Node<'a>) -> Res<Rc<Vec<Usage<'a>>>> {
        if let Some(u) = self.var_usages.get(&node.id()) {
            return Ok(u.clone());
        }
        let mut c = UsageCollector {
            ti: TypeInfo::new(self.schema),
            out: Vec::new(),
        };
        walk(&mut c, node, &mut Vec::new())?;
        let u = Rc::new(c.out);
        self.var_usages.insert(node.id(), u.clone());
        Ok(u)
    }

    /// graphql-js' `getRecursiveVariableUsages(operation)`
    pub fn recursive_variable_usages(
        &mut self,
        op: &'a OperationDefinition,
    ) -> Res<Rc<Vec<Usage<'a>>>> {
        if let Some(u) = self.rec_var_usages.get(&op.loc.id) {
            return Ok(u.clone());
        }
        let (key, fragments) = self.recursively_referenced_fragments(&[op])?;
        let frag_usages = match self.rec_var_usages_frags.get(&key) {
            Some(u) => u.clone(),
            None => {
                self.spend_fragment_work(fragments.len())?;
                let mut all = Vec::new();
                for f in fragments.iter() {
                    let local = self.variable_usages(Node::Fragment(f))?;
                    self.spend_fragment_work(local.len())?;
                    all.extend(local.iter().cloned());
                }
                let all = Rc::new(all);
                self.rec_var_usages_frags.insert(key, all.clone());
                all
            }
        };
        self.spend_fragment_work(frag_usages.len())?;
        let mut usages: Vec<Usage<'a>> = (*self.variable_usages(Node::Operation(op))?).clone();
        usages.extend(frag_usages.iter().cloned());
        let usages = Rc::new(usages);
        self.rec_var_usages.insert(op.loc.id, usages.clone());
        Ok(usages)
    }
}

/// graphql-js' getVariableUsages visitor
struct UsageCollector<'a> {
    ti: TypeInfo<'a>,
    out: Vec<Usage<'a>>,
}

impl<'a> Visitor<'a> for UsageCollector<'a> {
    fn enter(&mut self, n: Node<'a>, _anc: &[Node<'a>]) -> Res<bool> {
        self.ti.enter(n);
        match n {
            Node::VariableDefinition(_) => {
                self.ti.leave(n);
                return Ok(false);
            }
            Node::Variable(v) => self.out.push(Usage {
                node: v,
                ty: self.ti.input_type().cloned(),
                has_default: self.ti.default_value(),
                parent_ty: self.ti.parent_input_type().cloned(),
            }),
            _ => {}
        }
        Ok(true)
    }
    fn leave(&mut self, n: Node<'a>, _anc: &[Node<'a>]) -> Res<()> {
        self.ti.leave(n);
        Ok(())
    }
}

/// a name (ASCII) as text
pub(crate) fn s(b: &[u8]) -> std::borrow::Cow<'_, str> {
    String::from_utf8_lossy(b)
}
