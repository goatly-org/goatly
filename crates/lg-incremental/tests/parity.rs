//! Native parity tests: the Rust state vs a string-based reference model that transliterates
//! build/incremental.ts classifyPages/applyNodeChanges/serializeDependencies and the build/index.ts
//! unchanged-page loop and deleted-page cleanup. (The JS parity check against the real TS build is
//! packages/little-gatsby-wasm/bench/incremental-parity.mjs.)
use lg_incremental::state::*;
use std::collections::{BTreeSet, HashMap, HashSet};

// ---- batch encoders (as the JS shim writes them) -------------------------------------------------

fn s32(out: &mut Vec<u8>, s: &str) {
    out.extend_from_slice(&(s.len() as u32).to_le_bytes());
    out.extend_from_slice(s.as_bytes());
}
fn packed(strs: &[&str]) -> Vec<u8> {
    let mut v = (strs.len() as u32).to_le_bytes().to_vec();
    for s in strs {
        s32(&mut v, s);
    }
    v
}

#[derive(Clone, Debug)]
struct Page {
    path: String,
    comp: u16,
    ctx: String,
}

#[derive(Clone, Debug)]
struct Rec {
    r: u64,
    n: Vec<String>,
    c: Vec<String>,
}

const COMPS: [(&str, &str, &str); 4] = [
    ("/src/templates/post.js", "component---src-templates-post-js", "query Post($id: String!) { post(id: { eq: $id }) { title } }"),
    ("/src/templates/list.js", "component---src-templates-list-js", "query List($skip: Int!) { allPost { nodes { id } } }"),
    ("/src/templates/tag.js", "component---src-templates-tag-js", "query Tag($tag: String) { allPost { nodes { id } } }"),
    ("/src/pages/404.js", "component---src-pages-404-js", ""),
];

struct Site {
    pages: Vec<Page>,
    /// id -> (digest, type)
    nodes: Vec<(String, String, String)>,
    queries: [String; 4],
}

fn uuid(i: u64) -> String {
    let h = lg_incremental::hash::hash128(&i.to_le_bytes());
    let x = format!("{:016x}{:016x}", h[0], h[1]);
    format!("{}-{}-{}-{}-{}", &x[0..8], &x[8..12], &x[12..16], &x[16..20], &x[20..32])
}

fn site(posts: usize) -> Site {
    let mut nodes = Vec::new();
    for i in 0..posts {
        nodes.push((uuid(i as u64), format!("{:016x}", i * 7919 + 1), "Post".to_string()));
    }
    nodes.push(("Site".into(), "00000000000000aa".into(), "Site".into()));
    nodes.push(("not-a-uuid-node".into(), "00000000000000bb".into(), "Other".into()));
    let mut pages = Vec::new();
    for i in 0..posts {
        pages.push(Page { path: format!("/posts/post-{i}/"), comp: 0, ctx: format!("{{\"id\":\"{}\"}}", nodes[i].0) });
    }
    for i in 0..posts.div_ceil(20) {
        let path = if i == 0 { "/".to_string() } else { format!("/page/{}/", i + 1) };
        pages.push(Page { path, comp: 1, ctx: format!("{{\"limit\":20,\"skip\":{}}}", i * 20) });
    }
    for t in 0..20 {
        pages.push(Page { path: format!("/tags/tag-{t}/"), comp: 2, ctx: format!("{{\"tag\":\"tag-{t}\"}}") });
    }
    pages.push(Page { path: "/404.html".into(), comp: 3, ctx: "{}".into() });
    pages.push(Page { path: "/404/".into(), comp: 3, ctx: "{}".into() });
    pages.push(Page { path: "/everything/".into(), comp: 3, ctx: "{\"all\":1}".into() });
    pages.push(Page { path: "/big/".into(), comp: 3, ctx: "{\"big\":1}".into() });
    pages.push(Page { path: "/missing-dep/".into(), comp: 3, ctx: "{\"m\":1}".into() });
    let queries = [COMPS[0].2.to_string(), COMPS[1].2.to_string(), COMPS[2].2.to_string(), COMPS[3].2.to_string()];
    Site { pages, nodes, queries }
}

/// the query record of a page (deps like the API site's: post pages 1-4 ids, lists the connection)
fn record(site: &Site, i: usize, salt: &HashMap<String, u64>) -> Rec {
    let p = &site.pages[i];
    let posts = site.nodes.len() - 2;
    let mut rec = Rec { r: 0, n: vec![], c: vec![] };
    match p.comp {
        0 => {
            for k in 0..=(i % 4) {
                rec.n.push(site.nodes[(i + k * 37) % posts].0.clone());
            }
        }
        1 | 2 => rec.c.push("Post".into()),
        _ => match p.path.as_str() {
            "/everything/" => rec.c.push("*".into()),
            "/big/" => {
                for k in 0..250 {
                    rec.n.push(site.nodes[k % posts].0.clone());
                }
                rec.n.push("ghost-node".into());
                rec.n.push("Site".into());
            }
            "/missing-dep/" => rec.n.push("does-not-exist-yet".into()),
            _ => {}
        },
    }
    // the result: depends on the dependencies' digests (an edited post changes its pages' result)
    let mut h = lg_incremental::hash::hash64(p.path.as_bytes());
    for id in &rec.n {
        h ^= salt.get(id).copied().unwrap_or(0).wrapping_mul(0x9e37);
    }
    rec.r = h | 1;
    rec
}

fn enc_pages(pages: &[Page]) -> Vec<u8> {
    let mut v = (pages.len() as u32).to_le_bytes().to_vec();
    for p in pages {
        v.extend_from_slice(&p.comp.to_le_bytes());
        s32(&mut v, &p.path);
        s32(&mut v, "");
        s32(&mut v, &p.ctx);
    }
    v
}

fn enc_records(recs: &[(u32, Rec)]) -> Vec<u8> {
    let mut v = (recs.len() as u32).to_le_bytes().to_vec();
    for (o, r) in recs {
        v.extend_from_slice(&o.to_le_bytes());
        v.extend_from_slice(&r.r.to_le_bytes());
        v.extend_from_slice(&(r.n.len() as u32).to_le_bytes());
        for id in &r.n {
            s32(&mut v, id);
        }
        v.extend_from_slice(&(r.c.len() as u32).to_le_bytes());
        for t in &r.c {
            s32(&mut v, t);
        }
    }
    v
}

fn enc_nodes(st: &mut State, changes: &[(String, Option<(String, String)>)]) -> Vec<u8> {
    let mut v = (changes.len() as u32).to_le_bytes().to_vec();
    for (id, c) in changes {
        match c {
            Some((d, t)) => {
                v.push(1);
                s32(&mut v, id);
                let ti = st.intern_type(t.as_bytes());
                v.extend_from_slice(&ti.to_le_bytes());
                v.push(d.len() as u8);
                v.extend_from_slice(d.as_bytes());
            }
            None => {
                v.push(0);
                s32(&mut v, id);
            }
        }
    }
    v
}

fn listing(site_pages: &[Page], drop: &HashSet<String>) -> Vec<u8> {
    let mut keys = Vec::new();
    let mut k = Vec::new();
    for p in site_pages {
        if html_key(p.path.as_bytes(), &mut k) {
            let s = String::from_utf8(k.clone()).unwrap();
            if !drop.contains(&s) {
                keys.push(s);
            }
        }
        if pd_key(p.path.as_bytes(), &mut k) {
            let s = String::from_utf8(k.clone()).unwrap();
            if !drop.contains(&s) {
                keys.push(s);
            }
        }
    }
    keys.push("chunk-map.json".into());
    keys.push("assets/app.js".into());
    let refs: Vec<&str> = keys.iter().map(|s| s.as_str()).collect();
    packed(&refs)
}

// ---- reference model (TS semantics over strings) -------------------------------------------------

#[derive(Clone, Default)]
struct RefState {
    schema: String,
    nodes: HashMap<String, (String, String)>,
    pages: HashMap<String, (String, u64, Vec<String>, Vec<String>)>,
    html: HashMap<String, String>,
    ssr: String,
}

fn ref_q(site: &Site, p: &Page) -> String {
    format!("{}\0{}\0\0{}\0{}", site.queries[p.comp as usize], p.path, COMPS[p.comp as usize].0, p.ctx)
}

/// serializeDependencies
fn ref_deps(rec: &Rec, nodes: &HashMap<String, (String, String)>) -> (Vec<String>, Vec<String>) {
    let mut n: Vec<String> = rec.n.iter().cloned().collect::<BTreeSet<_>>().into_iter().collect();
    let mut c: BTreeSet<String> = rec.c.iter().cloned().collect();
    if n.len() > 200 {
        let mut missing = vec![];
        for id in n {
            match nodes.get(&id) {
                Some((_, t)) => {
                    c.insert(t.clone());
                }
                None => missing.push(id),
            }
        }
        n = missing;
    }
    (n, c.into_iter().collect())
}

/// classifyPages (+ diff of node states) -> dirty paths
fn ref_classify(site: &Site, prev: Option<&RefState>, nodes: &HashMap<String, (String, String)>, schema: &str, outputs: &HashSet<String>) -> BTreeSet<String> {
    let all: BTreeSet<String> = site.pages.iter().map(|p| p.path.clone()).collect();
    let Some(prev) = prev else { return all };
    if prev.schema != schema {
        return all;
    }
    let mut changed_nodes = HashSet::new();
    let mut changed_types = HashSet::new();
    for (id, (d, t)) in nodes {
        match prev.nodes.get(id) {
            Some((pd, pt)) if pd == d && pt == t => {}
            before => {
                changed_nodes.insert(id.clone());
                changed_types.insert(t.clone());
                if let Some((_, pt)) = before {
                    changed_types.insert(pt.clone());
                }
            }
        }
    }
    for (id, (_, t)) in &prev.nodes {
        if !nodes.contains_key(id) {
            changed_nodes.insert(id.clone());
            changed_types.insert(t.clone());
        }
    }
    let mut dirty = BTreeSet::new();
    let mut k = Vec::new();
    for p in &site.pages {
        let d = match prev.pages.get(&p.path) {
            None => true,
            Some((q, _, n, c)) => {
                *q != ref_q(site, p)
                    || n.iter().any(|id| changed_nodes.contains(id))
                    || c.iter().any(|t| if t == "*" { !changed_nodes.is_empty() } else { changed_types.contains(t) })
                    || {
                        pd_key(p.path.as_bytes(), &mut k);
                        !outputs.contains(std::str::from_utf8(&k).unwrap())
                    }
            }
        };
        if d {
            dirty.insert(p.path.clone());
        }
    }
    dirty
}

fn ref_html_digest(_site: &Site, p: &Page, r: u64) -> String {
    format!("{}||{:x}", COMPS[p.comp as usize].1, r)
}

// ---- driving a build through the Rust state -------------------------------------------------------

struct Build {
    state: State,
}

fn nodes_map(site: &Site) -> HashMap<String, (String, String)> {
    site.nodes.iter().map(|(i, d, t)| (i.clone(), (d.clone(), t.clone()))).collect()
}

/// a whole build: returns (dirty paths, rendered paths, the final image, the ref state after it)
#[allow(clippy::too_many_arguments)]
fn run_build(
    site: &Site,
    image: Option<&[u8]>,
    refprev: Option<&RefState>,
    changes: &[(String, Option<(String, String)>)],
    schema: &str,
    ssr: &str,
    drop_outputs: &HashSet<String>,
    layout: u32,
) -> (BTreeSet<String>, BTreeSet<String>, Vec<Vec<u8>>, RefState, State) {
    let mut b = Build { state: State::new() };
    let st = &mut b.state;
    if let Some(img) = image {
        assert!(st.load(img), "image loads");
    }
    let comps: Vec<&[u8]> = COMPS.iter().zip(&site.queries).flat_map(|(c, q)| [c.0.as_bytes(), c.1.as_bytes(), q.as_bytes()]).collect();
    st.set_components(&comps);
    st.begin(schema.as_bytes());
    st.nodes_begin(false);
    let batch = enc_nodes(st, changes);
    st.add_node_changes(&batch);
    st.nodes_end();
    st.set_pages(&enc_pages(&site.pages));
    let list = listing(&site.pages, drop_outputs);
    let n = st.classify(Some(&list));
    let dirty: BTreeSet<String> = st.dirty.iter().map(|&i| site.pages[i as usize].path.clone()).collect();
    assert_eq!(n as usize, dirty.len());
    // reference
    let nodes = nodes_map(site);
    let mut outputs: HashSet<String> = HashSet::new();
    {
        let mut r = Rd::new(&list);
        for _ in 0..r.u32() {
            outputs.insert(String::from_utf8(r.str32().to_vec()).unwrap());
        }
    }
    let want = ref_classify(site, refprev, &nodes, schema, &outputs);
    assert_eq!(dirty, want, "dirty set (schema {schema})");
    // records of the dirty pages, in batches of 50 like the workers send them
    let salt: HashMap<String, u64> = site.nodes.iter().map(|(i, d, _)| (i.clone(), lg_incremental::hash::hash64(d.as_bytes()))).collect();
    let dirty_ords: Vec<u32> = st.dirty.clone();
    let mut next = RefState { schema: schema.into(), nodes: nodes.clone(), ssr: ssr.into(), ..Default::default() };
    for chunk in dirty_ords.chunks(50) {
        let recs: Vec<(u32, Rec)> = chunk.iter().map(|&o| (o, record(site, o as usize, &salt))).collect();
        st.add_records(&enc_records(&recs));
    }
    for (i, p) in site.pages.iter().enumerate() {
        if dirty.contains(&p.path) {
            let rec = record(site, i, &salt);
            let (n, c) = ref_deps(&rec, &nodes);
            next.pages.insert(p.path.clone(), (ref_q(site, p), rec.r, n, c));
        } else {
            next.pages.insert(p.path.clone(), refprev.unwrap().pages[&p.path].clone());
        }
    }
    // unchanged html
    st.unchanged_html(ssr.as_bytes());
    let rendered: BTreeSet<String> = st.render.iter().map(|&i| site.pages[i as usize].path.clone()).collect();
    let mut want_render = BTreeSet::new();
    let mut k = Vec::new();
    for p in &site.pages {
        let r = next.pages[&p.path].1;
        let digest = ref_html_digest(site, p, r);
        let both = {
            html_key(p.path.as_bytes(), &mut k);
            let h = outputs.contains(std::str::from_utf8(&k).unwrap());
            pd_key(p.path.as_bytes(), &mut k);
            h && outputs.contains(std::str::from_utf8(&k).unwrap())
        };
        let skip = refprev.is_some_and(|pr| pr.ssr == ssr && pr.html.get(&p.path) == Some(&digest)) && both;
        if !skip {
            want_render.insert(p.path.clone());
        }
        next.html.insert(p.path.clone(), digest);
    }
    assert_eq!(rendered, want_render, "rendered set");
    st.serialize(layout, false, b"gen-1", b"out-1");
    let files: Vec<Vec<u8>> = st.parts.iter().map(|p| st.out[p.off as usize..(p.off + p.len) as usize].to_vec()).collect();
    (dirty, rendered, files, next, b.state)
}

fn none() -> HashSet<String> {
    HashSet::new()
}

#[test]
fn scenarios_match_reference() {
    let site0 = site(3000);
    let create: Vec<_> = site0.nodes.iter().map(|(i, d, t)| (i.clone(), Some((d.clone(), t.clone())))).collect();
    // build 0: cold
    let (d0, r0, img0, ref0, _) = run_build(&site0, None, None, &create, "schema-1", "ssr-1", &none(), 0);
    assert_eq!(d0.len(), site0.pages.len());
    assert_eq!(r0.len(), site0.pages.len());
    let img0 = &img0[0];

    // (a) nothing changed: no queries, nothing rendered
    let (da, ra, imga, refa, _) = run_build(&site0, Some(img0), Some(&ref0), &[], "schema-1", "ssr-1", &none(), 0);
    assert!(da.is_empty() && ra.is_empty());
    // the image of an unchanged build is the same (but the generation)
    let (_, _, imga2, _, _) = run_build(&site0, Some(&imga[0]), Some(&refa), &[], "schema-1", "ssr-1", &none(), 0);
    assert_eq!(imga[0], imga2[0]);

    // (b) one post edited: its node digest changes
    let edited = site0.nodes[5].0.clone();
    let mut site_b = site(3000);
    site_b.nodes[5].1 = "ffffffffffffffff".into();
    let ch_b = vec![(edited.clone(), Some(("ffffffffffffffff".to_string(), "Post".to_string())))];
    let (db, rb, _, _, _) = run_build(&site_b, Some(img0), Some(&ref0), &ch_b, "schema-1", "ssr-1", &none(), 0);
    assert!(db.contains("/posts/post-5/") && db.contains("/") && db.contains("/everything/") && db.contains("/big/"));
    assert!(!db.contains("/404.html"));
    assert!(rb.contains("/posts/post-5/"));

    // (c) one post deleted (node + page) and one page-data file deleted
    let mut site_c = site(3000);
    let gone_node = site_c.nodes.remove(10).0;
    site_c.pages.retain(|p| p.path != "/posts/post-10/");
    let drop: HashSet<String> = ["page-data/posts/post-20/page-data.json".to_string()].into();
    let (dc, rc, _, _, st_c) = run_build(&site_c, Some(img0), Some(&ref0), &[(gone_node, None)], "schema-1", "ssr-1", &drop, 0);
    assert!(dc.contains("/posts/post-20/"));
    assert!(rc.contains("/posts/post-20/"));
    let mut st_c = st_c;
    assert_eq!(st_c.deleted_paths(), 1);
    let mut r = Rd::new(&st_c.out);
    assert_eq!(r.u32(), 1);
    assert_eq!(r.u8(), 3);
    assert_eq!(r.str32(), b"/posts/post-10/");

    // (d) a template's query changed
    let mut site_d = site(3000);
    site_d.queries[2] = "query Tag2 { allPost { totalCount } }".into();
    let (dd, _, _, _, _) = run_build(&site_d, Some(img0), Some(&ref0), &[], "schema-1", "ssr-1", &none(), 0);
    assert_eq!(dd.len(), 20);

    // (e) a page context changed
    let mut site_e = site(3000);
    site_e.pages[7].ctx = "{\"id\":\"other\"}".into();
    let (de, _, _, _, _) = run_build(&site_e, Some(img0), Some(&ref0), &[], "schema-1", "ssr-1", &none(), 0);
    assert_eq!(de.into_iter().collect::<Vec<_>>(), vec!["/posts/post-7/".to_string()]);

    // (f) a node of another type changed: only "*" and type dependents (Site is in /big/'s types)
    let mut site_f = site(3000);
    let other = site_f.nodes.len() - 1;
    site_f.nodes[other].1 = "1111111111111111".into();
    let ch_f = vec![("not-a-uuid-node".to_string(), Some(("1111111111111111".to_string(), "Other".to_string())))];
    let (df, _, _, _, _) = run_build(&site_f, Some(img0), Some(&ref0), &ch_f, "schema-1", "ssr-1", &none(), 0);
    assert_eq!(df.into_iter().collect::<Vec<_>>(), vec!["/everything/".to_string()]);

    // (g) the missing dependency is created
    let mut site_g = site(3000);
    site_g.nodes.push(("does-not-exist-yet".into(), "0000000000000abc".into(), "Other".into()));
    let ch_g = vec![("does-not-exist-yet".to_string(), Some(("0000000000000abc".to_string(), "Other".to_string())))];
    let (dg, _, _, _, _) = run_build(&site_g, Some(img0), Some(&ref0), &ch_g, "schema-1", "ssr-1", &none(), 0);
    assert_eq!(dg.into_iter().collect::<Vec<_>>(), vec!["/everything/".to_string(), "/missing-dep/".to_string()]);

    // (h) the schema changed: everything; (i) the SSR bundle changed: everything renders
    let (dh, _, _, _, _) = run_build(&site0, Some(img0), Some(&ref0), &[], "schema-2", "ssr-1", &none(), 0);
    assert_eq!(dh.len(), site0.pages.len());
    let (di, ri, _, _, _) = run_build(&site0, Some(img0), Some(&ref0), &[], "schema-1", "ssr-2", &none(), 0);
    assert!(di.is_empty());
    assert_eq!(ri.len(), site0.pages.len());
}

#[test]
fn full_node_listing_finds_deletions() {
    let site0 = site(500);
    let create: Vec<_> = site0.nodes.iter().map(|(i, d, t)| (i.clone(), Some((d.clone(), t.clone())))).collect();
    let (_, _, img, _, _) = run_build(&site0, None, None, &create, "s", "x", &none(), 0);
    let mut st = State::new();
    assert!(st.load(&img[0]));
    st.nodes_begin(true);
    // every node but #3, unchanged
    let all: Vec<_> = site0.nodes.iter().enumerate().filter(|(i, _)| *i != 3).map(|(_, (i, d, t))| (i.clone(), Some((d.clone(), t.clone())))).collect();
    let b = enc_nodes(&mut st, &all);
    st.add_node_changes(&b);
    assert_eq!(st.nodes_end() as usize, site0.nodes.len() - 1);
    assert_eq!(st.changed_count, 1);
}

#[test]
fn partitioned_round_trip_and_byte_stability() {
    let site0 = site(20000);
    let create: Vec<_> = site0.nodes.iter().map(|(i, d, t)| (i.clone(), Some((d.clone(), t.clone())))).collect();
    let (_, _, files0, ref0, _) = run_build(&site0, None, None, &create, "s", "x", &none(), 1);
    let load = |files: &[Vec<u8>]| -> State {
        let mut st = State::new();
        let (n, p) = st.load_head(files.last().unwrap()).expect("head");
        assert_eq!(n.len() + p.len(), files.len() - 1);
        for (i, f) in files[..files.len() - 1].iter().enumerate() {
            assert!(st.load_chunk(i as u32, f), "chunk {i}");
        }
        assert!(st.load_finish());
        st
    };
    let st = load(&files0);
    assert_eq!(st.prev.as_ref().unwrap().t.rows.len(), site0.pages.len());
    assert!(files0.len() > 5, "several partitions: {}", files0.len());
    // build 1 from the partitions, nothing changed
    let mut st1 = load(&files0);
    let comps: Vec<&[u8]> = COMPS.iter().zip(&site0.queries).flat_map(|(c, q)| [c.0.as_bytes(), c.1.as_bytes(), q.as_bytes()]).collect();
    st1.set_components(&comps);
    st1.begin(b"s");
    st1.nodes_begin(false);
    st1.nodes_end();
    st1.set_pages(&enc_pages(&site0.pages));
    assert_eq!(st1.classify(Some(&listing(&site0.pages, &none()))), 0);
    assert_eq!(st1.unchanged_html(b"x"), 0);
    st1.serialize(1, false, b"gen-1", b"out-1");
    let files1: Vec<Vec<u8>> = st1.parts.iter().map(|p| st1.out[p.off as usize..(p.off + p.len) as usize].to_vec()).collect();
    assert_eq!(files0, files1, "byte-stable partitions");
    assert!(st1.parts[..st1.parts.len() - 1].iter().all(|p| p.reused == 1));
    // one post edited: one node chunk + one or two page chunks are new
    let mut site_b = site(20000);
    site_b.nodes[100].1 = "ffffffffffffffff".into();
    let ch = vec![(site_b.nodes[100].0.clone(), Some(("ffffffffffffffff".to_string(), "Post".to_string())))];
    let mut st2 = load(&files0);
    st2.set_components(&comps);
    st2.begin(b"s");
    st2.nodes_begin(false);
    let b = enc_nodes(&mut st2, &ch);
    st2.add_node_changes(&b);
    st2.nodes_end();
    st2.set_pages(&enc_pages(&site_b.pages));
    st2.classify(Some(&listing(&site_b.pages, &none())));
    let salt: HashMap<String, u64> = site_b.nodes.iter().map(|(i, d, _)| (i.clone(), lg_incremental::hash::hash64(d.as_bytes()))).collect();
    let recs: Vec<(u32, Rec)> = st2.dirty.iter().map(|&o| (o, record(&site_b, o as usize, &salt))).collect();
    st2.add_records(&enc_records(&recs));
    st2.unchanged_html(b"x");
    st2.serialize(1, false, b"gen-2", b"out-2");
    let new_chunks = st2.parts.iter().filter(|p| p.kind != 3 && p.reused == 0).count();
    assert!(new_chunks <= 1 + 1 + 2 * recs.len(), "new chunks: {new_chunks}");
    // (the node chunk, the edited post's page chunk, the chunks of the post pages that depend on it)
    assert!(new_chunks <= 4, "few new chunks: {new_chunks} of {}", st2.parts.len());
    let _ = ref0;
}

#[test]
fn pending_image_keeps_gone_paths_and_forces_render() {
    let site0 = site(300);
    let create: Vec<_> = site0.nodes.iter().map(|(i, d, t)| (i.clone(), Some((d.clone(), t.clone())))).collect();
    let (_, _, img, _, _) = run_build(&site0, None, None, &create, "s", "x", &none(), 0);
    // build 1 drops a page and fails after the pending state was written
    let mut site1 = site(300);
    site1.pages.retain(|p| p.path != "/posts/post-1/");
    let mut st = State::new();
    assert!(st.load(&img[0]));
    let comps: Vec<&[u8]> = COMPS.iter().zip(&site1.queries).flat_map(|(c, q)| [c.0.as_bytes(), c.1.as_bytes(), q.as_bytes()]).collect();
    st.set_components(&comps);
    st.begin(b"s");
    st.nodes_begin(false);
    st.nodes_end();
    st.set_pages(&enc_pages(&site1.pages));
    st.classify(Some(&listing(&site1.pages, &none())));
    st.serialize(0, true, b"", b"");
    let pending = st.out.clone();
    // build 2 (same pages as build 0): the gone page is a clean previous page again, all render
    let mut st2 = State::new();
    assert!(st2.load(&pending));
    st2.set_components(&comps);
    st2.begin(b"s");
    st2.nodes_begin(false);
    st2.nodes_end();
    st2.set_pages(&enc_pages(&site0.pages));
    assert_eq!(st2.classify(Some(&listing(&site0.pages, &none()))), 0);
    assert_eq!(st2.unchanged_html(b"x") as usize, site0.pages.len());
    // and a build without that page lists it as deleted
    let mut st3 = State::new();
    assert!(st3.load(&pending));
    st3.begin(b"s");
    st3.set_components(&comps);
    st3.set_pages(&enc_pages(&site1.pages));
    st3.classify(None);
    assert_eq!(st3.deleted_paths(), 1);
}

#[test]
fn damaged_images_are_rejected() {
    let site0 = site(100);
    let create: Vec<_> = site0.nodes.iter().map(|(i, d, t)| (i.clone(), Some((d.clone(), t.clone())))).collect();
    let (_, _, img, _, _) = run_build(&site0, None, None, &create, "s", "x", &none(), 0);
    let mut bad = img[0].clone();
    let mid = bad.len() / 2;
    bad[mid] ^= 0x55;
    assert!(!State::new().load(&bad));
    assert!(!State::new().load(&img[0][..img[0].len() - 3]));
    assert!(!State::new().load(b"LGIM"));
    assert!(State::new().load(&img[0]));
}

#[test]
fn output_paths_match_paths_ts() {
    let mut k = Vec::new();
    let cases = [
        ("/", "index.html", "page-data/index/page-data.json"),
        ("/blog/hello/", "blog/hello/index.html", "page-data/blog/hello/page-data.json"),
        ("/blog/hello", "blog/hello/index.html", "page-data/blog/hello/page-data.json"),
        ("/404.html", "404.html", "page-data/404.html/page-data.json"),
        ("/404/", "404/index.html", "page-data/404/page-data.json"),
    ];
    for (p, h, d) in cases {
        assert!(html_key(p.as_bytes(), &mut k));
        assert_eq!(std::str::from_utf8(&k).unwrap(), h);
        assert!(pd_key(p.as_bytes(), &mut k));
        assert_eq!(std::str::from_utf8(&k).unwrap(), d);
    }
    for weird in ["//a/", "/a/../b/", "/./", "/a.html/", "/.html", "a/"] {
        assert!(!html_key(weird.as_bytes(), &mut k), "{weird}");
    }
    let mut key = Vec::new();
    node_key(b"aada172a-262e-5647-8c81-bc71303164c5", &mut key);
    assert_eq!(key.len(), 17);
    assert_eq!(node_id(&key), b"aada172a-262e-5647-8c81-bc71303164c5");
    node_key(b"AADA172A-262e-5647-8c81-bc71303164c5", &mut key);
    assert_eq!(key[0], 1);
}

#[test]
fn directory_manifest_mode() {
    let site0 = site(400);
    let create: Vec<_> = site0.nodes.iter().map(|(i, d, t)| (i.clone(), Some((d.clone(), t.clone())))).collect();
    let (_, _, img, _, _) = run_build(&site0, None, None, &create, "s", "x", &none(), 0);
    let comps: Vec<&[u8]> = COMPS.iter().zip(&site0.queries).flat_map(|(c, q)| [c.0.as_bytes(), c.1.as_bytes(), q.as_bytes()]).collect();
    let mut st = State::new();
    assert!(st.load(&img[0]));
    st.set_components(&comps);
    st.begin(b"s");
    st.nodes_begin(false);
    st.nodes_end();
    st.set_pages(&enc_pages(&site0.pages));
    let nd = st.output_dirs();
    let dirs: Vec<String> = packed_strings(&st.out).unwrap().iter().map(|d| String::from_utf8(d.to_vec()).unwrap()).collect();
    assert_eq!(nd as usize, dirs.len());
    for d in ["", "posts", "page-data/posts", "page", "tags", "page-data"] {
        assert!(dirs.contains(&d.to_string()), "{d} in {dirs:?}");
    }
    // the directory entries a readdir of each would give, without the page dir of post 7
    let mut entries = Vec::new();
    let mut k = Vec::new();
    for p in &site0.pages {
        for html in [true, false] {
            if html { html_key(p.path.as_bytes(), &mut k) } else { pd_key(p.path.as_bytes(), &mut k) };
            let c = String::from_utf8(check_key(&k).to_vec()).unwrap();
            if c != "page-data/posts/post-7" && c != "posts/post-9" {
                entries.push(c);
            }
        }
    }
    let refs: Vec<&str> = entries.iter().map(|s| s.as_str()).collect();
    st.manifest_add(&packed(&refs));
    // (classify checks the page-data like classifyPages; the HTML check is the unchanged-page loop's)
    assert_eq!(st.classify_with(M_DIRS), 1);
    assert_eq!(site0.pages[st.dirty[0] as usize].path, "/posts/post-7/");
    let salt: HashMap<String, u64> = site0.nodes.iter().map(|(i, d, _)| (i.clone(), lg_incremental::hash::hash64(d.as_bytes()))).collect();
    let recs: Vec<(u32, Rec)> = st.dirty.iter().map(|&o| (o, record(&site0, o as usize, &salt))).collect();
    st.add_records(&enc_records(&recs));
    st.unchanged_html(b"x");
    let render: BTreeSet<String> = st.render.iter().map(|&i| site0.pages[i as usize].path.clone()).collect();
    assert_eq!(render, ["/posts/post-7/".to_string(), "/posts/post-9/".to_string()].into());
}

/// review fixes: a weird current path ("/odd//" writes odd/index.html) must not let Rust delete the
/// outputs of a gone "/odd" (flag 4: JS decides); and node changes of several passes in one build
/// accumulate (currentNodeStates' full-listing fallback after incomplete changes)
#[test]
fn weird_current_path_defers_deletes_and_node_passes_accumulate() {
    let mut st = State::new();
    st.set_components(&[b"/c.js", b"component---c", b"q"]);
    st.begin(b"s");
    st.set_pages(&enc_pages(&[Page { path: "/odd".into(), comp: 0, ctx: "{}".into() }]));
    st.classify(None);
    st.unchanged_html(b"x");
    st.serialize(0, false, b"g", b"o");
    let img = st.out.clone();
    let mut st = State::new();
    assert!(st.load(&img));
    st.set_components(&[b"/c.js", b"component---c", b"q"]);
    st.begin(b"s");
    st.set_pages(&enc_pages(&[Page { path: "/odd//".into(), comp: 0, ctx: "{}".into() }]));
    st.classify(None);
    assert_eq!(st.deleted_paths(), 1);
    assert_eq!(st.out[4] & 4, 4, "deferred to JS");

    let mut st = State::new();
    st.begin(b"s");
    st.nodes_begin(false);
    let b = enc_nodes(&mut st, &[("a".into(), Some(("0000000000000001".into(), "T".into())))]);
    st.add_node_changes(&b);
    st.nodes_end();
    st.nodes_begin(true);
    let b = enc_nodes(&mut st, &[("a".into(), Some(("0000000000000001".into(), "T".into())))]);
    st.add_node_changes(&b);
    st.nodes_end();
    assert_eq!(st.changed_count, 1, "the first pass's change is kept");
    st.begin(b"s");
    assert_eq!(st.changed_count, 0);
}
