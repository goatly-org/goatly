//! graphql-js 16.15's SingleFieldSubscriptionsRule: the executor's `collectFields` of the
//! subscription's root selection set with no variables (`@skip` / `@include` are evaluated like
//! the executor does: graphql-js' `getDirectiveValues` throws for an `if` that can't be had, and
//! the error leaves `validate`), metering the work with the fragment work budget.

use super::{s, Cx, Node, Res, Rule, Stop};
use crate::fx::{Map as HashMap, Set as HashSet};
use crate::gql::ast::*;
use crate::gql::Error;
use crate::schema::Schema;

#[derive(Default)]
pub(crate) struct SingleFieldSubscriptions<'a> {
    fragments: Option<HashMap<&'a [u8], &'a FragmentDefinition>>,
}

type Fields<'a> = Vec<(&'a [u8], Vec<&'a Field>)>;

impl<'a> Rule<'a> for SingleFieldSubscriptions<'a> {
    fn enter(&mut self, cx: &mut Cx<'a>, n: Node<'a>, _: &[Node<'a>]) -> Res<bool> {
        let op = match n {
            Node::Operation(o) if o.operation == OperationType::Subscription => o,
            _ => return Ok(true),
        };
        let sub = match cx.schema.subscription {
            Some(t) => t,
            None => return Ok(true),
        };
        if self.fragments.is_none() {
            let defs = &cx.doc.definitions;
            cx.spend_fragment_work(defs.len())?;
            let mut map = HashMap::default();
            for d in defs {
                if let Definition::Fragment(f) = d {
                    map.insert(&f.name.value[..], &**f);
                }
            }
            self.fragments = Some(map);
        }
        let mut fields: Fields<'a> = Vec::new();
        let mut visited = HashSet::default();
        let fragments = self.fragments.as_ref().unwrap();
        collect(
            cx,
            fragments,
            sub,
            &op.selection_set,
            &mut fields,
            &mut visited,
        )?;
        let name = op.name.as_ref().map(|n| s(&n.value).into_owned());
        if fields.len() > 1 {
            let extra: Vec<Loc> = fields[1..]
                .iter()
                .flat_map(|(_, f)| f.iter().map(|f| f.loc))
                .collect();
            cx.report(
                match &name {
                    Some(n) => {
                        format!("Subscription \"{n}\" must select only one top level field.")
                    }
                    None => {
                        "Anonymous Subscription must select only one top level field.".to_string()
                    }
                },
                extra,
            )?;
        }
        for (_, nodes) in &fields {
            if nodes[0].name.value.starts_with(b"__") {
                cx.report(
                    match &name {
                        Some(n) => format!(
                            "Subscription \"{n}\" must not select an introspection top level field."
                        ),
                        None => "Anonymous Subscription must not select an introspection top level field."
                            .to_string(),
                    },
                    nodes.iter().map(|f| f.loc).collect(),
                )?;
            }
        }
        Ok(true)
    }
}

/// the rule's `reserveSelectionSetWork`
fn reserve(cx: &mut Cx, set: &SelectionSet) -> Res<()> {
    cx.spend_fragment_work(set.selections.len())?;
    for sel in &set.selections {
        let directives = sel.directives();
        cx.spend_fragment_work(directives.len())?;
        for d in directives {
            if &d.name.value[..] == b"skip" || &d.name.value[..] == b"include" {
                cx.spend_fragment_work(d.arguments.len())?;
            }
        }
    }
    Ok(())
}

/// graphql-js' collectFieldsImpl (with `onSelectionSet`)
fn collect<'a>(
    cx: &mut Cx<'a>,
    fragments: &HashMap<&'a [u8], &'a FragmentDefinition>,
    runtime: u32,
    set: &'a SelectionSet,
    fields: &mut Fields<'a>,
    visited: &mut HashSet<&'a [u8]>,
) -> Res<()> {
    reserve(cx, set)?;
    for sel in &set.selections {
        match sel {
            Selection::Field(f) => {
                if !should_include(&f.directives)? {
                    continue;
                }
                let key = &f.response_key()[..];
                match fields.iter_mut().find(|(k, _)| *k == key) {
                    Some(e) => e.1.push(f),
                    None => fields.push((key, vec![f])),
                }
            }
            Selection::InlineFragment(f) => {
                if !should_include(&f.directives)?
                    || !condition_matches(cx.schema, f.type_condition.as_ref(), runtime)
                {
                    continue;
                }
                collect(cx, fragments, runtime, &f.selection_set, fields, visited)?;
            }
            Selection::FragmentSpread(sp) => {
                let name = &sp.name.value[..];
                if visited.contains(name) || !should_include(&sp.directives)? {
                    continue;
                }
                visited.insert(name);
                let fragment = match fragments.get(name) {
                    Some(f) => *f,
                    None => continue,
                };
                if !condition_matches(cx.schema, Some(&fragment.type_condition), runtime) {
                    continue;
                }
                collect(
                    cx,
                    fragments,
                    runtime,
                    &fragment.selection_set,
                    fields,
                    visited,
                )?;
            }
        }
    }
    Ok(())
}

/// graphql-js' doesFragmentConditionMatch
fn condition_matches(schema: &Schema, cond: Option<&NamedType>, ty: u32) -> bool {
    let cond = match cond {
        None => return true,
        Some(c) => match schema.type_named(&c.name.value) {
            Some(t) => t,
            None => return false,
        },
    };
    if cond == ty {
        return true;
    }
    schema.ty(cond).is_abstract() && schema.is_sub_type(cond, ty)
}

/// graphql-js' shouldIncludeNode with empty variables
fn should_include(directives: &[Directive]) -> Res<bool> {
    if let Some(d) = directives.iter().find(|d| &d.name.value[..] == b"skip") {
        if if_argument(d)? {
            return Ok(false);
        }
    }
    if let Some(d) = directives.iter().find(|d| &d.name.value[..] == b"include") {
        if !if_argument(d)? {
            return Ok(false);
        }
    }
    Ok(true)
}

/// graphql-js' `getArgumentValues(GraphQLSkipDirective / GraphQLIncludeDirective, node, {}).if`
fn if_argument(d: &Directive) -> Res<bool> {
    let thrown = |message: String, loc: Loc| Err(Stop::Thrown(Error::new(message, vec![loc])));
    let arg = match d
        .arguments
        .iter()
        .rev()
        .find(|a| &a.name.value[..] == b"if")
    {
        Some(a) => a,
        None => {
            return thrown(
                "Argument \"if\" of required type \"Boolean!\" was not provided.".to_string(),
                d.loc,
            )
        }
    };
    match &arg.value {
        Value::Variable(v) => thrown(
            format!(
                "Argument \"if\" of required type \"Boolean!\" was provided the variable \"${}\" which was not provided a runtime value.",
                s(&v.name.value)
            ),
            v.loc,
        ),
        Value::Null(l) => thrown(
            "Argument \"if\" of non-null type \"Boolean!\" must not be null.".to_string(),
            *l,
        ),
        Value::Boolean(b, _) => Ok(*b),
        v => thrown(
            format!(
                "Argument \"if\" has invalid value {}.",
                crate::gql::printer::print_value(v)
            ),
            v.loc(),
        ),
    }
}
