//! The executor: runs an operation like graphql-js' `execute` – the same fields in the same
//! order, the same resolver calls, null propagation and errors – on a result tree of slots.
//!
//! goatly's own resolvers run here (`Resolver::FindOne` …, on values held here); every other
//! resolver is a call into JS (`Op::Resolve`). A resolver that returns a promise leaves its slot
//! pending: JS resumes it when the promise settles (`resume`), possibly much later, after other
//! fields ran. A query blocked on views JS must materialize is retried the same way (`retry`).
//! When no slot is pending, the result is written as JSON (page queries) or GV (API callers).

use crate::fx::{Map as HashMap, Set as HashSet};
use crate::gql::{ast, values};
use crate::gv::{self, Reader, Writer};
use crate::host::{self, Op};
use crate::json::{escape_str, number_to_string};
use crate::jsv;
use crate::query::{self, Deps, Outcome, Query, Request};
use crate::schema::{Agg, Kind, ResolveType, Resolver, Scalar, Schema, TypeRef};
use crate::store::Store;
use crate::val::{paginate_slice, s, Conn, Handle, NodeRec, Obj, Str, Val};
use std::cell::{Cell, RefCell};
use std::rc::Rc;

// ---- documents ------------------------------------------------------------------------------

#[derive(Debug)]
pub enum Sel {
    Field {
        node: u32,
        key: Str,
        name: Str,
        sel: Option<u32>,
        cond: Option<u32>,
    },
    Inline {
        ty: Option<u32>,
        sel: u32,
        cond: Option<u32>,
    },
    Spread {
        frag: Option<u32>,
        cond: Option<u32>,
    },
}

/// the fields of a response key on a type (graphql-js' collected field nodes)
#[derive(Debug)]
pub struct Group {
    pub id: u32,
    pub key: Str,
    /// the field's index in the parent type (None: `__typename`)
    pub field: Option<u32>,
    pub parent: u32,
    pub nodes: Vec<u32>,
    /// the selection sets of the field nodes
    pub subs: Vec<u32>,
    /// the fields of `subs` by runtime type (documents without variable conditions)
    sub_fields: RefCell<Vec<(u32, Collected)>>,
}

type Collected = Rc<[Rc<Group>]>;

pub struct Doc {
    pub id: u32,
    /// the parsed document and the operation it executes
    pub ast: Rc<ast::Document>,
    pub op: Rc<ast::OperationDefinition>,
    pub root: u32,
    pub sels: Vec<Vec<Sel>>,
    pub frags: Vec<(Option<u32>, u32)>,
    /// the field nodes, by the index `Sel::Field` and groups refer to them by
    pub fields: Vec<Rc<ast::Field>>,
    /// whether a field node's arguments use no variables (the same in every execution)
    fixed_args: Vec<bool>,
    /// the @skip / @include directives of selections whose conditions use variables:
    /// evaluated per execution
    pub cond_dirs: Vec<Vec<ast::Directive>>,
    /// `cond_dirs.len()`
    pub conds: u32,
    groups: RefCell<HashMap<(u32, Vec<u32>), Rc<Group>>>,
    /// arguments without variables, by group: the same in every execution
    args: RefCell<HashMap<u32, Val>>,
    collected: RefCell<HashMap<(u32, Vec<u32>, Vec<bool>), Collected>>,
    next_group: Cell<u32>,
}

fn uses_variables(v: &ast::Value) -> bool {
    match v {
        ast::Value::Variable(_) => true,
        ast::Value::List(items, _) => items.iter().any(uses_variables),
        ast::Value::Object(fields, _) => fields.iter().any(|f| uses_variables(&f.value)),
        _ => false,
    }
}

/// graphql-js' shouldIncludeNode: `@skip(if: true)` excludes, `@include(if: false)` excludes
pub fn should_include(schema: &Schema, dirs: &[ast::Directive], vars: Option<&Obj>) -> bool {
    let arg_if = |name: &[u8]| match values::directive_values(schema, name, dirs, vars) {
        Ok(Some(o)) => o.get(b"if").cloned(),
        _ => None,
    };
    if matches!(arg_if(b"skip"), Some(Val::Bool(true))) {
        return false;
    }
    !matches!(arg_if(b"include"), Some(Val::Bool(false)))
}

struct Compiler<'a> {
    schema: &'a Schema,
    frag_index: HashMap<Str, u32>,
    sels: Vec<Vec<Sel>>,
    fields: Vec<Rc<ast::Field>>,
    fixed_args: Vec<bool>,
    cond_dirs: Vec<Vec<ast::Directive>>,
}

impl Compiler<'_> {
    /// None: the selection is never included (literal conditions); Some(None): always
    fn cond(&mut self, dirs: &[ast::Directive]) -> Option<Option<u32>> {
        let cond: Vec<ast::Directive> = dirs
            .iter()
            .filter(|d| &d.name.value[..] == b"skip" || &d.name.value[..] == b"include")
            .cloned()
            .collect();
        if cond.is_empty() {
            return Some(None);
        }
        if !cond
            .iter()
            .any(|d| d.arguments.iter().any(|a| uses_variables(&a.value)))
        {
            return if should_include(self.schema, &cond, None) {
                Some(None)
            } else {
                None
            };
        }
        self.cond_dirs.push(cond);
        Some(Some((self.cond_dirs.len() - 1) as u32))
    }

    fn set(&mut self, set: &ast::SelectionSet) -> u32 {
        let at = self.sels.len() as u32;
        self.sels.push(Vec::new());
        let mut out = Vec::new();
        for s in &set.selections {
            let cond = match self.cond(s.directives()) {
                Some(c) => c,
                None => continue,
            };
            match s {
                ast::Selection::Field(f) => {
                    let node = self.fields.len() as u32;
                    self.fields.push(f.clone());
                    self.fixed_args
                        .push(!f.arguments.iter().any(|a| uses_variables(&a.value)));
                    let sub = f.selection_set.as_ref().map(|ss| self.set(ss));
                    out.push(Sel::Field {
                        node,
                        key: f.response_key().clone(),
                        name: f.name.value.clone(),
                        sel: sub,
                        cond,
                    });
                }
                ast::Selection::InlineFragment(f) => {
                    let ty = match &f.type_condition {
                        None => None,
                        Some(t) => match self.schema.type_named(&t.name.value) {
                            Some(i) => Some(i),
                            // (an unknown type never matches)
                            None => continue,
                        },
                    };
                    let sel = self.set(&f.selection_set);
                    out.push(Sel::Inline { ty, sel, cond });
                }
                ast::Selection::FragmentSpread(f) => {
                    let frag = match self.frag_index.get(&f.name.value) {
                        Some(&i) => Some(i),
                        None => continue,
                    };
                    out.push(Sel::Spread { frag, cond });
                }
            }
        }
        self.sels[at as usize] = out;
        at
    }
}

impl Doc {
    /// compiles operation `op` of a (validated) document
    pub fn compile(
        id: u32,
        schema: &Schema,
        doc: Rc<ast::Document>,
        op: Rc<ast::OperationDefinition>,
    ) -> Doc {
        let mut frag_defs: Vec<Rc<ast::FragmentDefinition>> = Vec::new();
        let mut frag_index = HashMap::default();
        for d in &doc.definitions {
            if let ast::Definition::Fragment(f) = d {
                // (graphql-js keeps the last fragment of a name)
                match frag_index.get(&f.name.value) {
                    Some(&i) => frag_defs[i as usize] = f.clone(),
                    None => {
                        frag_index.insert(f.name.value.clone(), frag_defs.len() as u32);
                        frag_defs.push(f.clone());
                    }
                }
            }
        }
        let mut c = Compiler {
            schema,
            frag_index,
            sels: Vec::new(),
            fields: Vec::new(),
            fixed_args: Vec::new(),
            cond_dirs: Vec::new(),
        };
        let root = c.set(&op.selection_set);
        let frags = frag_defs
            .iter()
            .map(|f| {
                // (an unknown type condition never matches: u32::MAX is no type)
                let ty = schema
                    .type_named(&f.type_condition.name.value)
                    .unwrap_or(u32::MAX);
                (Some(ty), c.set(&f.selection_set))
            })
            .collect();
        Doc {
            id,
            ast: doc,
            op,
            root,
            sels: c.sels,
            frags,
            fields: c.fields,
            fixed_args: c.fixed_args,
            conds: c.cond_dirs.len() as u32,
            cond_dirs: c.cond_dirs,
            groups: RefCell::new(HashMap::default()),
            args: RefCell::new(HashMap::default()),
            collected: RefCell::new(HashMap::default()),
            next_group: Cell::new(0),
        }
    }

    fn group(
        &self,
        schema: &Schema,
        ty: u32,
        key: Str,
        name: &[u8],
        nodes: Vec<u32>,
        subs: Vec<u32>,
    ) -> Option<Rc<Group>> {
        let field = if name == b"__typename" {
            None
        } else {
            Some(*schema.ty(ty).by_name.get(name)?)
        };
        let k = (ty, nodes.clone());
        if let Some(g) = self.groups.borrow().get(&k) {
            return Some(g.clone());
        }
        let id = self.next_group.get();
        self.next_group.set(id + 1);
        let g = Rc::new(Group {
            id,
            key,
            field,
            parent: ty,
            nodes,
            subs,
            sub_fields: RefCell::new(Vec::new()),
        });
        let mut w = Writer::new();
        w.num(self.id as f64).num(id as f64).num(ty as f64);
        w.num(field.map(|f| f as f64).unwrap_or(-1.0));
        w.list(g.nodes.len());
        for &x in &g.nodes {
            w.num(self.fields[x as usize].loc.id as f64);
        }
        host::call(Op::RegisterGroup, &w.b);
        self.groups.borrow_mut().insert(k, g.clone());
        Some(g)
    }
}

// ---- the result tree ------------------------------------------------------------------------

const NONE: u32 = u32::MAX;

#[derive(Debug)]
enum SV {
    Pending,
    Null,
    /// a serialized leaf (string, number or boolean)
    Leaf(Val),
    /// JSON text of a custom scalar (JSON mode)
    Json(Vec<u8>),
    /// a key JSON.stringify leaves out
    Omit,
    /// a serialized leaf JS holds (object mode)
    Js(Rc<Handle>),
    Obj(Vec<(Str, u32)>),
    List(Vec<u32>),
}

struct Slot {
    parent: u32,
    nullable: bool,
    nulled: bool,
    v: SV,
}

#[derive(Clone)]
enum PKey {
    Key(Str),
    Index(u32),
}

/// a segment of a response path, in the execution's arena (`Exec::paths`)
struct Path {
    /// the previous segment (NONE: the first)
    prev: u32,
    key: PKey,
    /// the parent type of a field segment
    typename: Option<u32>,
}

/// where a value inside a node came from (so JS can hand resolvers the real object)
struct Prov {
    node: Rc<NodeRec>,
    path: Option<Rc<PSeg>>,
}

struct PSeg {
    prev: Option<Rc<PSeg>>,
    key: PKey,
}

#[derive(Clone)]
struct Src {
    v: Val,
    prov: Option<Rc<Prov>>,
}

impl Src {
    fn plain(v: Val) -> Src {
        Src { v, prov: None }
    }
    /// the provenance of `self.v[key]`
    fn child(&self, key: PKey) -> Option<Rc<Prov>> {
        match (&self.v, &self.prov) {
            (Val::Node(n), _) => Some(Rc::new(Prov {
                node: n.clone(),
                path: Some(Rc::new(PSeg { prev: None, key })),
            })),
            (_, Some(p)) => Some(Rc::new(Prov {
                node: p.node.clone(),
                path: Some(Rc::new(PSeg {
                    prev: p.path.clone(),
                    key,
                })),
            })),
            _ => None,
        }
    }
}

#[derive(Clone)]
struct Ctx {
    group: Rc<Group>,
    /// its path (an index into `Exec::paths`)
    path: u32,
}

enum Task {
    /// a resolver's (or list item's) promise: complete its value as `ty`
    Complete {
        slot: u32,
        ty: TypeRef,
        ctx: Ctx,
        src_prov: Option<Rc<Prov>>,
    },
    /// a field blocked on views: resolve it again
    Retry {
        slot: u32,
        ty: TypeRef,
        ctx: Ctx,
        src: Src,
    },
}

enum ErrMsg {
    Text(String),
    Js(Rc<Handle>),
    /// a GraphQLError with its own nodes (an argument that isn't valid): message, node ids
    Located(String, Vec<u32>),
}

struct ErrRec {
    msg: ErrMsg,
    path: u32,
    group: u32,
}

/// what resolving a field gave
enum Resolved {
    Value(Src),
    Promise(u32),
    Blocked(Request),
    Error(ErrMsg),
}

pub struct Exec {
    pub id: u32,
    pub doc: Rc<Doc>,
    pub schema: Rc<Schema>,
    pub json: bool,
    /// every resolver in JS, as graphql-js calls it (a query with errors runs again so)
    pub strict: bool,
    conds: Vec<bool>,
    slots: Vec<Slot>,
    paths: Vec<Path>,
    tasks: HashMap<u32, Task>,
    retries: HashMap<u32, Task>,
    /// requests to hand to JS after this call
    pub requests: Vec<Request>,
    errors: Vec<ErrRec>,
    deps_nodes: HashSet<Str>,
    deps_conns: HashSet<Str>,
    args: HashMap<u32, Val>,
    /// the coerced variables
    pub vars: Rc<Obj>,
}

/// the engine state an execution reads
pub struct Env<'a> {
    pub store: &'a mut Store,
    pub q: &'a mut query::Engine,
}

fn type_name(schema: &Schema, t: u32) -> Str {
    schema.ty(t).name.clone()
}

impl Exec {
    pub fn new(
        id: u32,
        doc: Rc<Doc>,
        schema: Rc<Schema>,
        json: bool,
        strict: bool,
        vars: Rc<Obj>,
    ) -> Exec {
        let conds = doc
            .cond_dirs
            .iter()
            .map(|dirs| should_include(&schema, dirs, Some(&vars)))
            .collect();
        Exec {
            vars,
            id,
            doc,
            schema,
            json,
            strict,
            conds,
            slots: {
                let mut v = Vec::with_capacity(256);
                v.push(Slot {
                    parent: NONE,
                    nullable: true,
                    nulled: false,
                    v: SV::Pending,
                });
                v
            },
            paths: Vec::with_capacity(256),
            tasks: HashMap::default(),
            retries: HashMap::default(),
            requests: Vec::new(),
            errors: Vec::new(),
            deps_nodes: HashSet::default(),
            deps_conns: HashSet::default(),
            args: HashMap::default(),
        }
    }

    pub fn pending(&self) -> usize {
        self.tasks.len() + self.retries.len()
    }

    pub fn start(&mut self, env: &mut Env) {
        let root = self.doc.root;
        let q = self.schema.query;
        let groups = self.collect(q, &[root]);
        self.exec_fields(env, 0, q, &Src::plain(Val::Undef), groups, NONE);
    }

    // ---- field collection ------------------------------------------------------------------

    fn cond(&self, c: Option<u32>) -> bool {
        match c {
            Some(i) => self.conds.get(i as usize).copied().unwrap_or(true),
            None => true,
        }
    }

    fn condition_matches(&self, cond: Option<u32>, ty: u32) -> bool {
        match cond {
            None => true,
            Some(u32::MAX) => false,
            Some(c) => {
                c == ty || (self.schema.ty(c).is_abstract() && self.schema.is_possible(c, ty))
            }
        }
    }

    fn collect_into(
        &self,
        ty: u32,
        set: u32,
        fields: &mut Vec<(Str, Str, Vec<u32>, Vec<u32>)>,
        visited: &mut HashSet<u32>,
    ) {
        let doc = self.doc.clone();
        let sels = match doc.sels.get(set as usize) {
            Some(s) => s,
            None => return,
        };
        for sel in sels {
            match sel {
                Sel::Field {
                    node,
                    key,
                    name,
                    sel,
                    cond,
                } => {
                    if !self.cond(*cond) {
                        continue;
                    }
                    match fields.iter_mut().find(|f| f.0 == *key) {
                        Some(f) => {
                            f.2.push(*node);
                            if let Some(s) = sel {
                                f.3.push(*s);
                            }
                        }
                        None => fields.push((
                            key.clone(),
                            name.clone(),
                            vec![*node],
                            sel.iter().copied().collect(),
                        )),
                    }
                }
                Sel::Inline { ty: c, sel, cond } => {
                    if !self.cond(*cond) || !self.condition_matches(*c, ty) {
                        continue;
                    }
                    self.collect_into(ty, *sel, fields, visited);
                }
                Sel::Spread { frag, cond } => {
                    let f = match frag {
                        Some(f) => *f,
                        None => continue,
                    };
                    if visited.contains(&f) || !self.cond(*cond) {
                        continue;
                    }
                    visited.insert(f);
                    let (c, sel) = match doc.frags.get(f as usize) {
                        Some(x) => *x,
                        None => continue,
                    };
                    if !self.condition_matches(c, ty) {
                        continue;
                    }
                    self.collect_into(ty, sel, fields, visited);
                }
            }
        }
    }

    /// the fields of a group's selection sets on a runtime type (cached on the group)
    fn collect_sub(&self, g: &Group, ty: u32) -> Collected {
        if self.doc.conds == 0 {
            if let Some((_, c)) = g.sub_fields.borrow().iter().find(|(t, _)| *t == ty) {
                return c.clone();
            }
            let c = self.collect(ty, &g.subs);
            g.sub_fields.borrow_mut().push((ty, c.clone()));
            return c;
        }
        self.collect(ty, &g.subs)
    }

    fn collect(&self, ty: u32, sets: &[u32]) -> Collected {
        let key = (ty, sets.to_vec(), self.conds.clone());
        if let Some(c) = self.doc.collected.borrow().get(&key) {
            return c.clone();
        }
        let mut fields = Vec::new();
        let mut visited = HashSet::default();
        for &set in sets {
            self.collect_into(ty, set, &mut fields, &mut visited);
        }
        let groups: Collected = fields
            .into_iter()
            .filter_map(|(key, name, nodes, subs)| {
                self.doc.group(&self.schema, ty, key, &name, nodes, subs)
            })
            .collect();
        let mut c = self.doc.collected.borrow_mut();
        if c.len() > 10_000 {
            c.clear();
        }
        c.insert(key, groups.clone());
        groups
    }

    // ---- slots -----------------------------------------------------------------------------

    fn new_slot(&mut self, parent: u32, nullable: bool) -> u32 {
        self.slots.push(Slot {
            parent,
            nullable,
            nulled: false,
            v: SV::Pending,
        });
        (self.slots.len() - 1) as u32
    }

    fn set(&mut self, slot: u32, v: SV) {
        self.slots[slot as usize].v = v;
    }

    /// whether the slot or one of its parents was nulled by an error
    fn dead(&self, mut slot: u32) -> bool {
        while slot != NONE {
            let s = &self.slots[slot as usize];
            if s.nulled {
                return true;
            }
            slot = s.parent;
        }
        false
    }

    /// Records a field error and propagates null up to the nearest nullable slot. The error of a
    /// non-null field whose null lands where an earlier error's already did (that slot or one
    /// above it is null) is not recorded: in graphql-js only the first error that reaches a
    /// nullable field is (the later ones end in a settled promise). A nullable field's error is
    /// always recorded – graphql-js drops one that comes after an earlier error nulled a field
    /// above it, but which comes first depends on when its resolvers' promises settle, and the
    /// engine resolves goatly's own resolvers at once where graphql-js waits for their promises.
    fn fail(&mut self, slot: u32, msg: ErrMsg, ctx: &Ctx) {
        if !self.slots[slot as usize].nullable {
            let mut target = self.slots[slot as usize].parent;
            while target != NONE && !self.slots[target as usize].nullable {
                target = self.slots[target as usize].parent;
            }
            if target != NONE && self.dead(target) {
                return;
            }
        }
        self.errors.push(ErrRec {
            msg,
            path: ctx.path,
            group: ctx.group.id,
        });
        let mut s = slot;
        while s != NONE {
            let sl = &mut self.slots[s as usize];
            sl.v = SV::Null;
            sl.nulled = true;
            if sl.nullable {
                break;
            }
            s = sl.parent;
        }
    }

    // ---- execution -------------------------------------------------------------------------

    fn exec_fields(
        &mut self,
        env: &mut Env,
        slot: u32,
        ty: u32,
        src: &Src,
        groups: Collected,
        path: u32,
    ) {
        self.set(slot, SV::Obj(Vec::with_capacity(groups.len())));
        for g in groups.iter() {
            let nullable = match g.field {
                None => false,
                Some(f) => !self.schema.ty(ty).fields[f as usize].ty.is_non_null(),
            };
            let child = self.new_slot(slot, nullable);
            if let SV::Obj(v) = &mut self.slots[slot as usize].v {
                v.push((g.key.clone(), child));
            }
            self.exec_field(env, child, ty, src, g, path);
            if self.dead(slot) {
                break;
            }
        }
    }

    fn exec_field(
        &mut self,
        env: &mut Env,
        slot: u32,
        ty: u32,
        src: &Src,
        g: &Rc<Group>,
        path: u32,
    ) {
        let fi = match g.field {
            None => {
                let name = type_name(&self.schema, ty);
                self.set(slot, SV::Leaf(Val::Str(name)));
                return;
            }
            Some(f) => f,
        };
        let ctx = Ctx {
            group: g.clone(),
            path: self.push_path(path, PKey::Key(g.key.clone()), Some(ty)),
        };
        let schema = self.schema.clone();
        let fty = schema.ty(ty).fields[fi as usize].ty.clone();
        let r = self.resolve(env, ty, fi, src, &ctx);
        self.handle_resolved(env, slot, fty, ctx, src, r);
    }

    fn handle_resolved(
        &mut self,
        env: &mut Env,
        slot: u32,
        fty: TypeRef,
        ctx: Ctx,
        src: &Src,
        r: Resolved,
    ) {
        match r {
            Resolved::Value(v) => {
                self.complete(env, slot, &fty, v, &ctx);
            }
            Resolved::Promise(h) => {
                self.tasks.insert(
                    h,
                    Task::Complete {
                        slot,
                        ty: fty,
                        ctx,
                        src_prov: None,
                    },
                );
            }
            Resolved::Blocked(req) => {
                self.retries.insert(
                    req.id,
                    Task::Retry {
                        slot,
                        ty: fty,
                        ctx,
                        src: src.clone(),
                    },
                );
                self.requests.push(req);
            }
            Resolved::Error(e) => self.fail(slot, e, &ctx),
        }
    }

    /// a promise settled: complete its slot
    pub fn resume(&mut self, env: &mut Env, promise: u32, ok: bool, v: Val) {
        let task = match self.tasks.remove(&promise) {
            Some(t) => t,
            None => return,
        };
        if let Task::Complete {
            slot,
            ty,
            ctx,
            src_prov,
        } = task
        {
            if !ok {
                let msg = match v {
                    Val::Js(h) | Val::Error(h) => ErrMsg::Js(h),
                    _ => ErrMsg::Text("Unexpected error value".into()),
                };
                self.fail(slot, msg, &ctx);
                return;
            }
            let v = match v {
                Val::Error(h) => {
                    self.fail(slot, ErrMsg::Js(h), &ctx);
                    return;
                }
                v => v,
            };
            self.complete(env, slot, &ty, Src { v, prov: src_prov }, &ctx);
        }
    }

    /// views a blocked field waited for are there: resolve it again
    pub fn retry(&mut self, env: &mut Env, req: u32) {
        let task = match self.retries.remove(&req) {
            Some(t) => t,
            None => return,
        };
        if let Task::Retry { slot, ty, ctx, src } = task {
            let parent = ctx.group.parent;
            let fi = match ctx.group.field {
                Some(f) => f,
                None => return,
            };
            let r = self.resolve(env, parent, fi, &src, &ctx);
            self.handle_resolved(env, slot, ty, ctx, &src, r);
        }
    }

    // ---- resolvers -------------------------------------------------------------------------

    fn push_path(&mut self, prev: u32, key: PKey, typename: Option<u32>) -> u32 {
        self.paths.push(Path {
            prev,
            key,
            typename,
        });
        (self.paths.len() - 1) as u32
    }

    fn write_path(&self, w: &mut Writer, path: u32) {
        let schema = &self.schema;
        let mut segs = Vec::new();
        let mut p = path;
        while p != NONE {
            let x = &self.paths[p as usize];
            segs.push(x);
            p = x.prev;
        }
        w.list(segs.len() * 2);
        for x in segs.iter().rev() {
            match &x.key {
                PKey::Key(k) => w.str(k),
                PKey::Index(i) => w.num(*i as f64),
            };
            match x.typename {
                Some(t) => w.str(&schema.ty(t).name),
                None => w.tag(gv::UNDEF),
            };
        }
    }

    fn write_src(w: &mut Writer, src: &Src) {
        match (&src.v, &src.prov) {
            (Val::Node(_), _) | (Val::Js(_), _) => w.val(&src.v),
            (v, Some(p)) if v.is_object_like() => {
                w.tag(gv::SUB).str(&p.node.id);
                let mut segs = Vec::new();
                let mut s = p.path.clone();
                while let Some(x) = s {
                    segs.push(x.key.clone());
                    s = x.prev.clone();
                }
                w.u32(segs.len() as u32);
                for k in segs.iter().rev() {
                    match k {
                        PKey::Key(k) => w.str(k),
                        PKey::Index(i) => w.num(*i as f64),
                    };
                }
            }
            (v, _) => w.val(v),
        }
    }

    /// a JS resolver's (or JS value's) answer
    fn js_answer(out: &[u8]) -> Resolved {
        let mut r = Reader::new(out);
        match r.val() {
            Ok(Val::Promise(p)) => Resolved::Promise(p),
            Ok(Val::Error(h)) => Resolved::Error(ErrMsg::Js(h)),
            Ok(v) => Resolved::Value(Src::plain(v)),
            Err(_) => Resolved::Error(ErrMsg::Text("goatly engine: a bad answer from JS".into())),
        }
    }

    /// a resolver in JS (`Op::Resolve`) or `source[fieldName]` of a JS value (`Op::Get`), with the
    /// field's arguments (graphql-js coerces them first: they may fail)
    fn call_js(&mut self, op: Op, ctx: &Ctx, src: &Src) -> Resolved {
        let has_args = match ctx.group.field {
            Some(f) => !self.schema.ty(ctx.group.parent).fields[f as usize]
                .args
                .is_empty(),
            None => false,
        };
        let args = if has_args {
            match self.args(&ctx.group) {
                Ok(a) => a,
                Err(e) => return Resolved::Error(e),
            }
        } else {
            Val::Undef
        };
        let mut w = Writer::new();
        w.num(self.id as f64).num(ctx.group.id as f64);
        Self::write_src(&mut w, src);
        self.write_path(&mut w, ctx.path);
        w.val(&args);
        host::call_with(op, &w.b, |out| Self::js_answer(out))
    }

    /// a group's arguments (graphql-js' getArgumentValues), the same object for every call in an
    /// execution (or every execution: arguments without variables)
    fn args(&mut self, g: &Group) -> Result<Val, ErrMsg> {
        if let Some(a) = self.args.get(&g.id) {
            return Ok(a.clone());
        }
        if let Some(a) = self.doc.args.borrow().get(&g.id) {
            return Ok(a.clone());
        }
        let schema = self.schema.clone();
        let def = match g.field {
            Some(f) => &schema.ty(g.parent).fields[f as usize],
            None => return Ok(Val::Obj(Rc::new(Obj::default()))),
        };
        let node = g.nodes[0] as usize;
        let field = self.doc.fields[node].clone();
        let a =
            match values::argument_values(&schema, &def.args, &field.arguments, Some(&self.vars)) {
                Ok(o) => Val::Obj(Rc::new(o)),
                Err(e) => {
                    return Err(ErrMsg::Located(
                        e.message,
                        e.locs.iter().map(|l| l.id).collect(),
                    ))
                }
            };
        if self.doc.fixed_args[node] {
            self.doc.args.borrow_mut().insert(g.id, a.clone());
        } else {
            self.args.insert(g.id, a.clone());
        }
        Ok(a)
    }

    /// reports a read of SitePage nodes (types including SitePage, or a `SitePage …` id) before it
    fn reading(&mut self, env: &mut Env, what: &Val) {
        let report = match what {
            Val::Str(id) => id.starts_with(b"SitePage "),
            Val::List(types) => types.iter().any(|t| t.as_str() == Some(b"SitePage")),
            _ => false,
        };
        if !report {
            return;
        }
        let mut w = Writer::new();
        w.val(what);
        if let Val::Num(tick) = host::call_val(Op::Reading, &w) {
            env.store.enter(tick);
        }
    }

    fn reading_types(&mut self, env: &mut Env, types: &[Str]) {
        if types.iter().any(|t| &t[..] == b"SitePage") {
            let v = Val::List(types.iter().map(|t| Val::Str(t.clone())).collect());
            self.reading(env, &v);
        }
    }

    fn add_node(&mut self, id: &Val) {
        if let Val::Str(s) = id {
            if !s.is_empty() {
                self.deps_nodes.insert(s.clone());
            }
        }
    }

    fn add_deps(&mut self, d: &Option<Rc<Deps>>) {
        if let Some(d) = d {
            for n in &d.nodes {
                self.deps_nodes.insert(n.clone());
            }
            for c in &d.conns {
                self.deps_conns.insert(c.clone());
            }
        }
    }

    /// `getNodeById({ id, type })`
    fn node_by_id(&mut self, env: &mut Env, id: &Val, types: Option<&[Str]>) -> Val {
        if !jsv::truthy(id) {
            return Val::Null;
        }
        self.add_node(id);
        self.reading(env, id);
        let node = match id {
            Val::Str(s) => env.store.node(s),
            _ => None,
        };
        match node {
            Some(n) if types.is_none_or(|t| t.contains(&n.ty)) => Val::Node(n),
            _ => Val::Null,
        }
    }

    /// `getNodesByIds({ ids, type })`
    fn nodes_by_ids(
        &mut self,
        env: &mut Env,
        ids: &Val,
        types: Option<&[Str]>,
    ) -> Vec<Rc<NodeRec>> {
        let ids = match ids {
            Val::List(l) => l.clone(),
            _ => return Vec::new(),
        };
        let mut out = Vec::new();
        for id in ids.iter() {
            self.add_node(id);
            self.reading(env, id);
            if let Val::Str(s) = id {
                if let Some(n) = env.store.node(s) {
                    if types.is_none_or(|t| t.contains(&n.ty)) {
                        out.push(n);
                    }
                }
            }
        }
        out
    }

    fn run_query(&mut self, env: &mut Env, q: &Query) -> Result<query::Found, Request> {
        match env.q.run(env.store, &self.schema, q) {
            Outcome::Found(f) => Ok(f),
            Outcome::Blocked(r) => Err(r),
        }
    }

    /// A field's value. A store or filter call into JS that threw while a resolver here ran fails
    /// the field with that error (`host::failed`), and the nodes and caches read with it go.
    fn resolve(&mut self, env: &mut Env, ty: u32, fi: u32, src: &Src, ctx: &Ctx) -> Resolved {
        crate::host::take_failure();
        let r = self.resolve_value(env, ty, fi, src, ctx);
        match crate::host::take_failure() {
            Some(Val::Error(h)) => {
                env.store.forget_nodes();
                env.q.clear();
                Resolved::Error(ErrMsg::Js(h))
            }
            _ => r,
        }
    }

    fn resolve_value(&mut self, env: &mut Env, ty: u32, fi: u32, src: &Src, ctx: &Ctx) -> Resolved {
        let schema = self.schema.clone();
        let field = &schema.ty(ty).fields[fi as usize];
        // (goatly's own resolvers run here on values held here; on JS values JS runs them)
        if matches!(src.v, Val::Js(_)) || (self.strict && field.r.has_js()) {
            return match field.r {
                Resolver::Prop => self.call_js(Op::Get, ctx, src),
                _ => self.call_js(Op::Resolve, ctx, src),
            };
        }
        match &field.r {
            Resolver::Prop => {
                let key = PKey::Key(field.name.clone());
                let v = crate::val::get_own(&src.v, &field.name).unwrap_or(Val::Undef);
                let prov = if v.is_object_like() && !matches!(v, Val::Node(_)) {
                    src.child(key)
                } else {
                    None
                };
                Resolved::Value(Src { v, prov })
            }
            Resolver::Js => self.call_js(Op::Resolve, ctx, src),
            Resolver::Intro => {
                let args = match self.args(&ctx.group) {
                    Ok(a) => a,
                    Err(e) => return Resolved::Error(e),
                };
                let empty = Obj::default();
                let args = match &args {
                    Val::Obj(o) => &**o,
                    _ => &empty,
                };
                match crate::gql::introspect::resolve(&schema, ty, field, &src.v, args) {
                    Ok(v) => Resolved::Value(Src::plain(v)),
                    Err(m) => Resolved::Error(ErrMsg::Text(m)),
                }
            }
            Resolver::FindOne { ty: qt, types } => {
                let args = match self.args(&ctx.group) {
                    Ok(a) => a,
                    Err(e) => return Resolved::Error(e),
                };
                let filter = match &args {
                    Val::Obj(o) if !o.keys.is_empty() => args.clone(),
                    _ => Val::Undef,
                };
                self.reading_types(env, types);
                let q = Query {
                    ty: qt.clone(),
                    types: types.clone(),
                    filter,
                    sort: Val::Undef,
                    first_only: true,
                };
                match self.run_query(env, &q) {
                    Err(r) => Resolved::Blocked(r),
                    Ok(f) => {
                        self.add_deps(&f.deps);
                        let node = f.nodes.first().cloned();
                        match &node {
                            Some(n) if !f.sorted => {
                                self.deps_nodes.insert(n.id.clone());
                            }
                            _ => {
                                for t in types.iter() {
                                    self.deps_conns.insert(t.clone());
                                }
                            }
                        }
                        Resolved::Value(Src::plain(node.map(Val::Node).unwrap_or(Val::Null)))
                    }
                }
            }
            Resolver::FindMany { ty: qt, types } => {
                let args = match self.args(&ctx.group) {
                    Ok(a) => a,
                    Err(e) => return Resolved::Error(e),
                };
                let get = |k: &[u8]| query::prop(&args, k);
                self.reading_types(env, types);
                let q = Query {
                    ty: qt.clone(),
                    types: types.clone(),
                    filter: get(b"filter"),
                    sort: get(b"sort"),
                    first_only: false,
                };
                match self.run_query(env, &q) {
                    Err(r) => Resolved::Blocked(r),
                    Ok(f) => {
                        self.add_deps(&f.deps);
                        for t in types.iter() {
                            self.deps_conns.insert(t.clone());
                        }
                        let skip = match get(b"skip") {
                            Val::Num(x) => x,
                            _ => 0.0,
                        };
                        let limit = get(b"limit");
                        let items = paginate_slice(&f.nodes, skip, &limit);
                        Resolved::Value(Src::plain(Val::Conn(Rc::new(Conn {
                            items,
                            total: f.nodes.len(),
                            skip,
                            limit,
                            group: None,
                        }))))
                    }
                }
            }
            Resolver::Link { types } => {
                let v = crate::val::get_own(&src.v, &field.name).unwrap_or(Val::Undef);
                if v.is_nil() {
                    return Resolved::Value(Src::plain(Val::Null));
                }
                let out = match &v {
                    Val::List(_) => Val::List(
                        self.nodes_by_ids(env, &v, Some(types))
                            .into_iter()
                            .map(Val::Node)
                            .collect(),
                    ),
                    _ => self.node_by_id(env, &v, Some(types)),
                };
                Resolved::Value(Src::plain(out))
            }
            Resolver::Parent => {
                let p = query::prop(&src.v, b"parent");
                let out = if jsv::truthy(&p) {
                    self.node_by_id(env, &p, None)
                } else {
                    Val::Null
                };
                Resolved::Value(Src::plain(out))
            }
            Resolver::Child { types } => {
                let c = query::prop(&src.v, b"children");
                let out = self.nodes_by_ids(env, &c, Some(types));
                Resolved::Value(Src::plain(
                    out.into_iter().next().map(Val::Node).unwrap_or(Val::Null),
                ))
            }
            Resolver::Children | Resolver::ChildrenOf { .. } => {
                let types = match &field.r {
                    Resolver::ChildrenOf { types } => Some(&types[..]),
                    _ => None,
                };
                let c = query::prop(&src.v, b"children");
                let out = self.nodes_by_ids(env, &c, types);
                Resolved::Value(Src::plain(Val::List(
                    out.into_iter().map(Val::Node).collect(),
                )))
            }
            Resolver::Date => {
                let v = crate::val::get_own(&src.v, &field.name).unwrap_or(Val::Undef);
                match self.date(env, v, ctx) {
                    Some(out) => Resolved::Value(Src::plain(out)),
                    None => self.call_js(Op::Resolve, ctx, src),
                }
            }
            Resolver::Agg(op) => match &src.v {
                Val::Conn(c) => {
                    let c = c.clone();
                    match self.aggregate(env, *op, &c, ctx) {
                        Some(v) => Resolved::Value(Src::plain(v)),
                        None => self.call_js(Op::Resolve, ctx, src),
                    }
                }
                _ => self.call_js(Op::Resolve, ctx, src),
            },
        }
    }

    /// `@dateformat` (`formatDate`) of a value: None where JS formats it (another locale,
    /// `fromNow` / `difference`, a string that is not canonical, a time out of range)
    fn date(&mut self, env: &mut Env, v: Val, ctx: &Ctx) -> Option<Val> {
        if v.is_nil() {
            return Some(v);
        }
        // (arguments that aren't valid: JS reports the error)
        let args = self.args(&ctx.group).ok()?;
        let format = query::prop(&args, b"formatString");
        if !jsv::truthy(&format)
            && !jsv::truthy(&query::prop(&args, b"fromNow"))
            && !jsv::truthy(&query::prop(&args, b"difference"))
        {
            fn normalize(v: &Val) -> Val {
                match v {
                    Val::List(l) => Val::List(l.iter().map(normalize).collect()),
                    Val::Date(t) => {
                        let mut b = Vec::new();
                        if t.is_nan() {
                            return Val::Null;
                        }
                        if !crate::date::iso_string(*t, &mut b) {
                            return Val::Undef;
                        }
                        Val::str(&b)
                    }
                    v => v.clone(),
                }
            }
            let out = normalize(&v);
            // (a Date toISOString can't write: JS)
            return if matches!(out, Val::Undef) {
                None
            } else {
                Some(out)
            };
        }
        let format = match &format {
            Val::Str(s) => s.clone(),
            _ => return None,
        };
        let program = env
            .q
            .date_program(&format, &query::prop(&args, b"locale"))?;
        fn run(program: &crate::date::Program, v: &Val) -> Option<Val> {
            let time = match v {
                Val::List(l) => {
                    return l
                        .iter()
                        .map(|x| run(program, x))
                        .collect::<Option<Vec<_>>>()
                        .map(|v| Val::List(v.into()));
                }
                v if v.is_nil() => return Some(v.clone()),
                Val::Date(t) => *t,
                Val::Str(s) => crate::date::parse_canonical(s)?,
                _ => return None,
            };
            if !(time >= crate::date::MIN_TIME && time < crate::date::MAX_TIME) {
                return None;
            }
            let mut out = Vec::new();
            if crate::date::run(program, time, &mut out) {
                Some(Val::str(&out))
            } else {
                None
            }
        }
        run(&program, &v)
    }

    /// `distinct` / `max` / `min` / `sum` / `group` (None: a path with resolvers, JS runs it)
    fn aggregate(&mut self, env: &mut Env, op: Agg, c: &Rc<Conn>, ctx: &Ctx) -> Option<Val> {
        let args = self.args(&ctx.group).ok()?;
        let path = query::selector_path(&query::prop(&args, b"field"));
        let schema = self.schema.clone();
        // (the values must be the nodes' own: a resolver on the path runs in JS)
        let mut tree = query::Tree::default();
        tree.add_path(&path);
        for n in c.items.iter() {
            if let Some(t) = schema.type_named(&n.ty) {
                if query::tree_needs_resolve(&schema, &tree, t, &mut HashSet::default()) {
                    return None;
                }
            }
        }
        let _ = env;
        let values = |n: &Rc<NodeRec>| query::value_at(&Val::Node(n.clone()), &path);
        let flat = |v: Val, deep: bool, out: &mut Vec<Val>| {
            fn rec(v: Val, deep: bool, out: &mut Vec<Val>, top: bool) {
                match v {
                    Val::List(l) if top || deep => {
                        for x in l.iter() {
                            rec(x.clone(), deep, out, false);
                        }
                    }
                    v => out.push(v),
                }
            }
            rec(v, deep, out, true)
        };
        let key_string = |v: &Val| -> Vec<u8> {
            let mut b = Vec::new();
            jsv::to_string(v, &mut b);
            b
        };
        match op {
            Agg::Distinct => {
                let mut set: Vec<Vec<u8>> = Vec::new();
                let mut seen = HashSet::default();
                for n in c.items.iter() {
                    let mut vs = Vec::new();
                    flat(values(n), true, &mut vs);
                    for v in vs {
                        if v.is_nil() {
                            continue;
                        }
                        let k = key_string(&v);
                        if seen.insert(k.clone()) {
                            set.push(k);
                        }
                    }
                }
                set.sort_by(|a, b| crate::json::cmp_utf16(a, b));
                Some(Val::List(
                    set.into_iter().map(|k| Val::Str(k.into())).collect(),
                ))
            }
            Agg::Max | Agg::Min | Agg::Sum => {
                let mut nums = Vec::new();
                for n in c.items.iter() {
                    let mut vs = Vec::new();
                    flat(values(n), false, &mut vs);
                    for x in vs {
                        let v = match x {
                            Val::Num(v) => v,
                            ref x => jsv::to_number(x),
                        };
                        if !x.is_nil() && !v.is_nan() {
                            nums.push(v);
                        }
                    }
                }
                if nums.is_empty() {
                    return Some(Val::Null);
                }
                Some(Val::Num(match op {
                    Agg::Max => nums.iter().copied().fold(f64::NEG_INFINITY, |a, b| {
                        if b > a || (b == 0.0 && a == 0.0 && a.is_sign_negative()) {
                            b
                        } else {
                            a
                        }
                    }),
                    Agg::Min => nums.iter().copied().fold(f64::INFINITY, |a, b| {
                        if b < a || (b == 0.0 && a == 0.0 && b.is_sign_negative()) {
                            b
                        } else {
                            a
                        }
                    }),
                    _ => nums.iter().fold(0.0, |a, b| a + b),
                }))
            }
            Agg::Group => {
                let mut groups: Vec<(Vec<u8>, Vec<Rc<NodeRec>>)> = Vec::new();
                let mut at: HashMap<Vec<u8>, usize> = HashMap::default();
                for n in c.items.iter() {
                    let mut vs = Vec::new();
                    flat(values(n), true, &mut vs);
                    for v in query::dedup(vs) {
                        if v.is_nil() {
                            continue;
                        }
                        let k = key_string(&v);
                        let i = *at.entry(k.clone()).or_insert_with(|| {
                            groups.push((k, Vec::new()));
                            groups.len() - 1
                        });
                        groups[i].1.push(n.clone());
                    }
                }
                groups.sort_by(|a, b| crate::json::cmp_utf16(&a.0, &b.0));
                let skip = match query::prop(&args, b"skip") {
                    Val::Num(x) => x,
                    _ => 0.0,
                };
                let limit = query::prop(&args, b"limit");
                let mut field = Vec::new();
                for (i, p) in path.iter().enumerate() {
                    if i > 0 {
                        field.push(b'.');
                    }
                    field.extend_from_slice(p);
                }
                let field: Str = field.into();
                Some(Val::List(
                    groups
                        .into_iter()
                        .map(|(k, nodes)| {
                            let nodes: Rc<[Rc<NodeRec>]> = nodes.into();
                            Val::Conn(Rc::new(Conn {
                                items: paginate_slice(&nodes, skip, &limit),
                                total: nodes.len(),
                                skip,
                                limit: limit.clone(),
                                group: Some((field.clone(), k.into())),
                            }))
                        })
                        .collect(),
                ))
            }
        }
    }

    // ---- completion ------------------------------------------------------------------------

    fn field_label(&self, ctx: &Ctx) -> String {
        let g = &ctx.group;
        let pt = self.schema.ty(g.parent);
        let fname = g
            .field
            .map(|f| String::from_utf8_lossy(&pt.fields[f as usize].name).into_owned())
            .unwrap_or_else(|| "__typename".into());
        format!("{}.{}", String::from_utf8_lossy(&pt.name), fname)
    }

    /// completes `src` as `ty` into `slot` (false: an error was recorded)
    fn complete(&mut self, env: &mut Env, slot: u32, ty: &TypeRef, src: Src, ctx: &Ctx) -> bool {
        if let Val::Error(h) = &src.v {
            self.fail(slot, ErrMsg::Js(h.clone()), ctx);
            return false;
        }
        match ty {
            TypeRef::NonNull(inner) => {
                let inner = inner.clone();
                if !self.complete(env, slot, &inner, src, ctx) {
                    return false;
                }
                if matches!(self.slots[slot as usize].v, SV::Null) {
                    let m = format!(
                        "Cannot return null for non-nullable field {}.",
                        self.field_label(ctx)
                    );
                    self.fail(slot, ErrMsg::Text(m), ctx);
                    return false;
                }
                true
            }
            _ if src.v.is_nil() => {
                self.set(slot, SV::Null);
                true
            }
            TypeRef::List(item) => {
                // (a JS iterable: read item by item, each completed as it is read)
                if let Val::Js(_) = &src.v {
                    let mut w = Writer::new();
                    w.val(&src.v);
                    let iter = host::call_val(Op::Items, &w);
                    if let Val::Js(_) = iter {
                        let item: TypeRef = (**item).clone();
                        return self.complete_iter(env, slot, &item, iter, ctx);
                    }
                    let m = format!(
                        "Expected Iterable, but did not find one for field \"{}\".",
                        self.field_label(ctx)
                    );
                    self.fail(slot, ErrMsg::Text(m), ctx);
                    return false;
                }
                let items = match &src.v {
                    Val::List(l) => l.clone(),
                    _ => {
                        let m = format!(
                            "Expected Iterable, but did not find one for field \"{}\".",
                            self.field_label(ctx)
                        );
                        self.fail(slot, ErrMsg::Text(m), ctx);
                        return false;
                    }
                };
                let item: TypeRef = (**item).clone();
                let nullable = !item.is_non_null();
                self.set(slot, SV::List(Vec::with_capacity(items.len())));
                for (i, it) in items.iter().enumerate() {
                    self.complete_item(env, slot, &item, nullable, i, it.clone(), &src, ctx);
                    if self.dead(slot) {
                        return false;
                    }
                }
                true
            }
            TypeRef::Named(t) => {
                let t = *t;
                let kind = self.schema.ty(t).kind;
                match kind {
                    Kind::Scalar | Kind::Enum => self.serialize(slot, t, &src.v, ctx),
                    Kind::Object => self.complete_object(env, slot, t, src, ctx),
                    Kind::Interface | Kind::Union => match self.resolve_type(t, &src, ctx) {
                        Ok(rt) => self.complete_object(env, slot, rt, src, ctx),
                        Err(e) => {
                            self.fail(slot, e, ctx);
                            false
                        }
                    },
                    Kind::Input => {
                        self.set(slot, SV::Null);
                        true
                    }
                }
            }
        }
    }

    /// a list item into a new slot of the list `slot`
    #[allow(clippy::too_many_arguments)]
    fn complete_item(
        &mut self,
        env: &mut Env,
        slot: u32,
        item: &TypeRef,
        nullable: bool,
        i: usize,
        it: Val,
        src: &Src,
        ctx: &Ctx,
    ) {
        let child = self.new_slot(slot, nullable);
        if let SV::List(v) = &mut self.slots[slot as usize].v {
            v.push(child);
        }
        let ictx = Ctx {
            group: ctx.group.clone(),
            path: self.push_path(ctx.path, PKey::Index(i as u32), None),
        };
        if let Val::Promise(p) = it {
            self.tasks.insert(
                p,
                Task::Complete {
                    slot: child,
                    ty: item.clone(),
                    ctx: ictx,
                    src_prov: None,
                },
            );
            return;
        }
        let prov = if it.is_object_like() && !matches!(it, Val::Node(_)) {
            src.child(PKey::Index(i as u32))
        } else {
            None
        };
        self.complete(env, child, item, Src { v: it, prov }, &ictx);
    }

    /// the items of a JS iterator, completed while it is read
    fn complete_iter(
        &mut self,
        env: &mut Env,
        slot: u32,
        item: &TypeRef,
        iter: Val,
        ctx: &Ctx,
    ) -> bool {
        let nullable = !item.is_non_null();
        self.set(slot, SV::List(Vec::new()));
        let src = Src::plain(Val::Undef);
        let mut i = 0;
        loop {
            let mut w = Writer::new();
            w.num(self.id as f64);
            w.val(&iter);
            let next = host::call_val(Op::Next, &w);
            let (done, value) = match next {
                Val::List(l) if l.len() == 2 => (matches!(l[0], Val::Bool(true)), l[1].clone()),
                Val::Error(h) => {
                    self.fail(slot, ErrMsg::Js(h), ctx);
                    return false;
                }
                _ => (true, Val::Undef),
            };
            if done {
                return true;
            }
            self.complete_item(env, slot, item, nullable, i, value, &src, ctx);
            if self.dead(slot) {
                return false;
            }
            i += 1;
        }
    }

    fn resolve_type(&mut self, abs: u32, src: &Src, ctx: &Ctx) -> Result<u32, ErrMsg> {
        let schema = self.schema.clone();
        let at = schema.ty(abs);
        if at.resolve_type == ResolveType::Node {
            let name = match &src.v {
                Val::Node(n) => Some(n.ty.clone()),
                Val::Obj(o) => match o.get(b"internal") {
                    Some(Val::Obj(i)) => i.get(b"type").and_then(|v| v.as_str()).map(s),
                    _ => None,
                },
                _ => None,
            };
            if let Some(name) = name {
                if let Some(t) = schema.type_named(&name) {
                    if schema.ty(t).kind == Kind::Object && schema.is_possible(abs, t) {
                        return Ok(t);
                    }
                }
            }
        }
        let mut w = Writer::new();
        w.num(self.id as f64)
            .num(ctx.group.id as f64)
            .num(abs as f64);
        Self::write_src(&mut w, src);
        self.write_path(&mut w, ctx.path);
        match host::call_val(Op::ResolveType, &w) {
            Val::Num(x) if x >= 0.0 => Ok(x as u32),
            Val::Error(h) | Val::Js(h) => Err(ErrMsg::Js(h)),
            _ => Err(ErrMsg::Text("goatly engine: no runtime type".into())),
        }
    }

    fn complete_object(&mut self, env: &mut Env, slot: u32, t: u32, src: Src, ctx: &Ctx) -> bool {
        if self.schema.ty(t).is_type_of {
            let mut w = Writer::new();
            w.num(self.id as f64).num(ctx.group.id as f64).num(t as f64);
            Self::write_src(&mut w, &src);
            self.write_path(&mut w, ctx.path);
            match host::call_val(Op::IsTypeOf, &w) {
                Val::Bool(true) => {}
                Val::Error(h) | Val::Js(h) => {
                    self.fail(slot, ErrMsg::Js(h), ctx);
                    return false;
                }
                _ => {
                    self.fail(slot, ErrMsg::Text("goatly engine: isTypeOf".into()), ctx);
                    return false;
                }
            }
        }
        let groups = self.collect_sub(&ctx.group, t);
        self.exec_fields(env, slot, t, &src, groups, ctx.path);
        !self.dead(slot)
    }

    /// a leaf: the built-in scalars' common cases here, the rest by the type's serialize in JS
    fn serialize(&mut self, slot: u32, t: u32, v: &Val, ctx: &Ctx) -> bool {
        let schema = self.schema.clone();
        let ty = schema.ty(t);
        let mut buf = Vec::new();
        let native: Option<Val> = match (ty.kind, ty.scalar, v) {
            (Kind::Enum, _, v) => ty.enum_vals.as_ref().and_then(|vals| {
                vals.iter()
                    .find(|(x, _)| jsv::same_value_zero(x, v))
                    .map(|(_, n)| Val::Str(n.clone()))
            }),
            (_, Scalar::String | Scalar::Date, Val::Str(_)) => Some(v.clone()),
            (_, Scalar::Id, Val::Str(_)) => Some(v.clone()),
            (_, Scalar::String | Scalar::Date, Val::Bool(b)) => {
                Some(Val::str(if *b { b"true" } else { b"false" }))
            }
            (_, Scalar::String | Scalar::Date, Val::Num(x)) if x.is_finite() => {
                number_to_string(*x, &mut buf);
                Some(Val::str(&buf))
            }
            (_, Scalar::Id, Val::Num(x)) if x.fract() == 0.0 && x.is_finite() => {
                number_to_string(*x, &mut buf);
                Some(Val::str(&buf))
            }
            (_, Scalar::Date, Val::Date(time)) => {
                if crate::date::iso_string(*time, &mut buf) {
                    Some(Val::str(&buf))
                } else {
                    None
                }
            }
            (_, Scalar::Int, Val::Num(x))
                if x.fract() == 0.0 && *x <= 2147483647.0 && *x >= -2147483648.0 =>
            {
                Some(v.clone())
            }
            (_, Scalar::Float, Val::Num(x)) if x.is_finite() => Some(v.clone()),
            (_, Scalar::Boolean, Val::Bool(_)) => Some(v.clone()),
            _ => None,
        };
        if let Some(x) = native {
            self.set(slot, SV::Leaf(x));
            return true;
        }
        let mut w = Writer::new();
        w.num(self.id as f64).num(t as f64);
        Self::write_src(&mut w, &Src::plain(v.clone()));
        let out = host::call(Op::Serialize, &w.b);
        let mut r = Reader::new(&out);
        match out.first().copied() {
            Some(gv::JSON) => {
                r.p = 1;
                match r.bytes() {
                    Ok(b) => self.set(slot, SV::Json(b.to_vec())),
                    Err(_) => self.set(slot, SV::Null),
                }
                true
            }
            Some(gv::OMIT) => {
                self.set(slot, SV::Omit);
                true
            }
            _ => match r.val() {
                Ok(Val::Error(h)) => {
                    self.fail(slot, ErrMsg::Js(h), ctx);
                    false
                }
                Ok(Val::Js(h)) => {
                    self.set(slot, SV::Js(h));
                    true
                }
                Ok(Val::Null) | Ok(Val::Undef) => {
                    self.set(slot, SV::Null);
                    true
                }
                Ok(x) => {
                    self.set(slot, SV::Leaf(x));
                    true
                }
                Err(_) => {
                    self.set(slot, SV::Null);
                    true
                }
            },
        }
    }

    // ---- the result ------------------------------------------------------------------------

    fn write_json(&self, slot: u32, out: &mut Vec<u8>) {
        match &self.slots[slot as usize].v {
            SV::Pending | SV::Null | SV::Omit | SV::Js(_) => out.extend_from_slice(b"null"),
            SV::Leaf(v) => match v {
                Val::Str(s) => escape_str(s, out),
                Val::Num(x) if x.is_finite() => number_to_string(*x, out),
                Val::Bool(b) => out.extend_from_slice(if *b { b"true" } else { b"false" }),
                _ => out.extend_from_slice(b"null"),
            },
            SV::Json(b) => out.extend_from_slice(b),
            SV::Obj(fields) => {
                out.push(b'{');
                let mut first = true;
                for (k, c) in fields {
                    if matches!(self.slots[*c as usize].v, SV::Omit) {
                        continue;
                    }
                    if !first {
                        out.push(b',');
                    }
                    first = false;
                    escape_str(k, out);
                    out.push(b':');
                    self.write_json(*c, out);
                }
                out.push(b'}');
            }
            SV::List(items) => {
                out.push(b'[');
                for (i, c) in items.iter().enumerate() {
                    if i > 0 {
                        out.push(b',');
                    }
                    self.write_json(*c, out);
                }
                out.push(b']');
            }
        }
    }

    fn write_gv(&self, slot: u32, w: &mut Writer) {
        match &self.slots[slot as usize].v {
            SV::Pending | SV::Null => {
                w.tag(gv::NULL);
            }
            SV::Omit => {
                w.tag(gv::UNDEF);
            }
            SV::Leaf(v) => w.val(v),
            SV::Json(b) => {
                w.tag(gv::JSON).u32(b.len() as u32);
                w.b.extend_from_slice(b);
            }
            SV::Js(h) => {
                w.tag(gv::HANDLE).u32(h.0);
            }
            SV::Obj(fields) => {
                w.obj(fields.len());
                for (k, c) in fields {
                    w.str(k);
                    self.write_gv(*c, w);
                }
            }
            SV::List(items) => {
                w.list(items.len());
                for c in items {
                    self.write_gv(*c, w);
                }
            }
        }
    }

    /// `[data, errors, nodes, connections]`: data as JSON text (a string) or GV; errors as
    /// `[message | handle, path, group]`
    pub fn finish(&self) -> Vec<u8> {
        let mut w = Writer::new();
        if self.json {
            // (a string of the JSON, written in place: its length patched after)
            w.tag(gv::STR).u32(0);
            let at = w.b.len();
            self.write_json(0, &mut w.b);
            let len = (w.b.len() - at) as u32;
            w.b[at - 4..at].copy_from_slice(&len.to_le_bytes());
        } else {
            self.write_gv(0, &mut w);
        }
        w.list(self.errors.len());
        for e in &self.errors {
            w.list(3);
            match &e.msg {
                ErrMsg::Text(t) => {
                    w.str(t.as_bytes());
                }
                ErrMsg::Js(h) => {
                    w.tag(gv::HANDLE).u32(h.0);
                }
                ErrMsg::Located(m, ids) => {
                    w.list(2);
                    w.str(m.as_bytes());
                    w.list(ids.len());
                    for &id in ids {
                        w.num(id as f64);
                    }
                }
            }
            self.write_path(&mut w, e.path);
            w.num(e.group as f64);
        }
        w.list(self.deps_nodes.len());
        for n in &self.deps_nodes {
            w.str(n);
        }
        w.list(self.deps_conns.len());
        for c in &self.deps_conns {
            w.str(c);
        }
        w.b
    }
}
