//! lg-incremental: the incremental build state of little-gatsby in Rust (see README.md).
//!
//! Compact page rows (previous image + current build), node digests, classify, the worker record
//! merge, the unchanged-HTML decision, deleted paths, and the binary state image (single file or
//! content-addressed partitions). The exports below are the raw ABI the JS shim
//! (packages/little-gatsby-wasm/src/incremental.mjs) calls; all logic is in `state` and `image`.
#[cfg(target_arch = "wasm32")]
lg_abi::export_abi!();

pub mod hash;
pub mod image;
pub mod intern;
pub mod state;

pub use state::State;

#[cfg(target_arch = "wasm32")]
mod ffi {
    use crate::state::{packed_strings, State};
    use lg_abi::{slice, SCRATCH_BYTES};

    static mut STATE: Option<State> = None;

    /// The instance's state. A wasm32-unknown-unknown instance is single-threaded and the exports
    /// never re-enter each other, so there is never more than one live reference.
    #[allow(static_mut_refs)]
    fn st() -> &'static mut State {
        // SAFETY: see above (single thread, no re-entrancy).
        unsafe { STATE.get_or_insert_with(State::new) }
    }
    fn input(len: u32) -> &'static [u8] {
        // SAFETY: JS wrote `len` bytes to the fixed scratch-in region.
        unsafe { slice(super::lg_scratch_in(), len.min(SCRATCH_BYTES as u32)) }
    }
    fn buf(ptr: u32, len: u32) -> &'static [u8] {
        // SAFETY: ptr..ptr+len is a buffer JS allocated with lg_alloc (or scratch) and filled.
        unsafe { slice(ptr, len) }
    }
    fn out() -> &'static mut [u8] {
        // SAFETY: the fixed scratch-out region; JS only reads it between calls.
        unsafe { lg_abi::slice_mut(super::lg_scratch_out(), SCRATCH_BYTES as u32) }
    }
    fn out_u32(vals: &[u32]) {
        let o = out();
        for (i, v) in vals.iter().enumerate() {
            o[i * 4..i * 4 + 4].copy_from_slice(&v.to_le_bytes());
        }
    }
    fn ptr<T>(v: &[T]) -> u32 {
        v.as_ptr() as usize as u32
    }

    #[no_mangle]
    pub extern "C" fn inc_reset() {
        // SAFETY: single thread (see st()).
        unsafe { STATE = Some(State::new()) }
    }

    /// packed type names in scratch-in -> their ordinals (u32 each) in scratch-out
    #[no_mangle]
    pub extern "C" fn inc_intern_types(len: u32) -> u32 {
        let s = st();
        let names = packed_strings(input(len)).unwrap_or_default();
        let ords: Vec<u32> = names.iter().map(|n| s.intern_type(n) as u32).collect();
        out_u32(&ords);
        ords.len() as u32
    }

    /// packed (componentPath, componentChunkName, query)* in scratch-in
    #[no_mangle]
    pub extern "C" fn inc_set_components(len: u32) -> u32 {
        let strs = packed_strings(input(len)).unwrap_or_default();
        st().set_components(&strs)
    }

    /// packed [schemaHash] in scratch-in
    #[no_mangle]
    pub extern "C" fn inc_begin(len: u32) {
        let strs = packed_strings(input(len)).unwrap_or_default();
        st().begin(strs.first().copied().unwrap_or(b""));
    }

    #[no_mangle]
    pub extern "C" fn inc_nodes_begin(full: u32) {
        st().nodes_begin(full != 0)
    }
    #[no_mangle]
    pub extern "C" fn inc_add_node_changes(p: u32, len: u32) -> u32 {
        st().add_node_changes(buf(p, len))
    }
    #[no_mangle]
    pub extern "C" fn inc_nodes_end() -> u32 {
        let s = st();
        let live = s.nodes_end();
        out_u32(&[live, s.changed_count, s.nodes.ids.len() as u32]);
        live
    }

    #[no_mangle]
    pub extern "C" fn inc_reserve_pages(n: u32, path_bytes: u32) {
        st().reserve_pages(n as usize, path_bytes as usize)
    }
    #[no_mangle]
    pub extern "C" fn inc_set_pages(p: u32, len: u32) -> u32 {
        st().set_pages(buf(p, len))
    }

    /// packed output paths (relative to publicDir) in scratch-in, added to the manifest
    #[no_mangle]
    pub extern "C" fn inc_manifest_add(len: u32) -> u32 {
        st().manifest_add(input(len))
    }
    #[no_mangle]
    pub extern "C" fn inc_manifest_clear() {
        st().manifest_clear()
    }

    /// scratch-out: [ptr, len] of the packed directories to list for mode 3
    #[no_mangle]
    pub extern "C" fn inc_output_dirs() -> u32 {
        let s = st();
        let n = s.output_dirs();
        out_u32(&[ptr(&s.out), s.out.len() as u32]);
        n
    }

    /// mode 0: trust the previous output flags; 1: the packed listing at p..p+len; 2: the manifest
    /// of output files built with inc_manifest_add; 3: the manifest of directory entries (see
    /// inc_output_dirs). The manifest is cleared afterwards.
    /// scratch-out: [dirtyPtr, dirtyCount, allReason, new, query, node, type, missing, weird, clean]
    #[no_mangle]
    pub extern "C" fn inc_classify(p: u32, len: u32, mode: u32) -> u32 {
        let s = st();
        let n = match mode {
            1 => s.classify(Some(buf(p, len))),
            2 | 3 => {
                let n = s.classify_with(if mode == 2 { crate::state::M_FILES } else { crate::state::M_DIRS });
                s.manifest_clear();
                n
            }
            _ => s.classify_with(crate::state::M_TRUST),
        };
        let r = s.reasons;
        out_u32(&[ptr(&s.dirty), n, s.all_reason, r[0], r[1], r[2], r[3], r[4], r[5], s.cur.rows.len() as u32 - n]);
        n
    }

    #[no_mangle]
    pub extern "C" fn inc_add_records(p: u32, len: u32) -> u32 {
        st().add_records(buf(p, len))
    }

    /// ssrHash bytes in scratch-in; scratch-out: [renderPtr, renderCount, skipped]
    #[no_mangle]
    pub extern "C" fn inc_unchanged_html(len: u32) -> u32 {
        let s = st();
        let n = s.unchanged_html(input(len));
        out_u32(&[ptr(&s.render), n, s.skipped]);
        n
    }

    /// scratch-out: [ptr, len] of the packed deleted paths
    #[no_mangle]
    pub extern "C" fn inc_deleted_paths() -> u32 {
        let s = st();
        let n = s.deleted_paths();
        out_u32(&[ptr(&s.out), s.out.len() as u32]);
        n
    }

    /// packed [generation, outputGeneration] in scratch-in. scratch-out per part (48 bytes):
    /// [kind, ptr, len, reused] + 32-byte hex name
    #[no_mangle]
    pub extern "C" fn inc_serialize(layout: u32, pending: u32, len: u32) -> u32 {
        let s = st();
        let strs: Vec<Vec<u8>> =
            packed_strings(input(len)).unwrap_or_default().into_iter().map(|x| x.to_vec()).collect();
        let g = strs.first().map_or(&[][..], |v| &v[..]);
        let og = strs.get(1).map_or(&[][..], |v| &v[..]);
        let n = s.serialize(layout, pending != 0, g, og);
        let base = ptr(&s.out);
        let o = out();
        for (i, p) in s.parts.iter().enumerate() {
            let at = i * 48;
            for (j, v) in [p.kind, base + p.off, p.len, p.reused].iter().enumerate() {
                o[at + j * 4..at + j * 4 + 4].copy_from_slice(&v.to_le_bytes());
            }
            o[at + 16..at + 48].copy_from_slice(&p.name);
        }
        n
    }

    #[no_mangle]
    pub extern "C" fn inc_release_output() {
        st().release_output()
    }

    #[no_mangle]
    pub extern "C" fn inc_load(p: u32, len: u32) -> u32 {
        st().load(buf(p, len)) as u32
    }

    /// scratch-out: [nodeChunks, pageChunks] + 32-byte names
    #[no_mangle]
    pub extern "C" fn inc_load_head(p: u32, len: u32) -> u32 {
        match st().load_head(buf(p, len)) {
            Some((n, pg)) => {
                out_u32(&[n.len() as u32, pg.len() as u32]);
                let o = out();
                for (i, name) in n.iter().chain(pg.iter()).enumerate() {
                    o[8 + i * 32..8 + i * 32 + 32].copy_from_slice(name);
                }
                1
            }
            None => 0,
        }
    }
    #[no_mangle]
    pub extern "C" fn inc_load_chunk(idx: u32, p: u32, len: u32) -> u32 {
        st().load_chunk(idx, buf(p, len)) as u32
    }
    #[no_mangle]
    pub extern "C" fn inc_load_finish() -> u32 {
        st().load_finish() as u32
    }

    /// packed [schema, ssr, generation, outputGeneration] of the previous state in scratch-out
    /// (returns 0 without one)
    #[no_mangle]
    pub extern "C" fn inc_prev_meta() -> u32 {
        let s = st();
        let Some(p) = &s.prev else { return 0 };
        let mut v = Vec::new();
        crate::state::write_packed(&mut v, &[&p.meta.schema, &p.meta.ssr, &p.meta.generation, &p.meta.output_gen]);
        out()[..v.len()].copy_from_slice(&v);
        v.len() as u32
    }

    /// scratch-out: [rowsPtr, rowCount] of the current rows (56 bytes each, see state::Row)
    #[no_mangle]
    pub extern "C" fn inc_rows() -> u32 {
        let s = st();
        out_u32(&[ptr(&s.cur.rows), s.cur.rows.len() as u32]);
        s.cur.rows.len() as u32
    }

    /// scratch-out: f64 [nodes, prev table, current table, buffers] bytes
    #[no_mangle]
    pub extern "C" fn inc_heap() -> u32 {
        let h = st().heap_breakdown();
        let o = out();
        for (i, v) in h.iter().enumerate() {
            o[i * 8..i * 8 + 8].copy_from_slice(&v.to_le_bytes());
        }
        4
    }
}
