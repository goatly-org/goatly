//! lg-columns: slim rows → typed columns + sort/filter/in/distinct kernels for the query engine's
//! lazy path (packages/little-gatsby/src/node/schema/query-engine.ts), see README.md.
//!
//! The raw extern "C" ABI (numbers only; data through lg-abi's scratch regions):
//!
//! | export | in | out (scratch_out) |
//! |---|---|---|
//! | `col_set_type(type, ptr, count)` | u32 ordinals in insertion order at ptr | |
//! | `col_invalidate(type)` | | |
//! | `col_plan(len) -> handle` | plan (plan.rs) in scratch_in | |
//! | `col_plan_free(handle)` | | |
//! | `col_require(type, len) -> pending` | u32 count, paths in scratch_in | |
//! | `col_pass_begin(type) -> pending` / `col_pass_feed(len) -> consumed` / `col_pass_end()` | slim row records in scratch_in | |
//! | `col_run(handle, skip, limit) -> status` | | u32 status, u32 ptr, u32 len, _, f64 totalCount |
//! | `col_distinct(handle, pathLen, skip, limit) -> status` | path in scratch_in | u32 status, u32 ptr, u32 len |
//! | `col_aggregate(handle, pathLen, kind, skip, limit) -> status` | path in scratch_in | u32 status, u32 has, _, _, f64 value |
//! | `col_image(type, generation) -> status` | | u32 status, u32 ptr, u32 len |
//! | `col_image_load(type, ptr, len) -> status` | image at ptr | |
//! | `col_bytes() -> f64` | | |
//!
//! Status: 0 ok, 1 need columns (run a pass), 2 unsupported (the JS engine answers), 3 bad handle.
//! `limit` < 0: no limit. `ptr/len` of results point into this instance's memory and stay valid
//! until the next call.

pub mod column;
pub mod engine;
pub mod image;
pub mod js;
pub mod msgpack;
pub mod plan;

#[cfg(target_arch = "wasm32")]
lg_abi::export_abi!();

#[cfg(target_arch = "wasm32")]
mod ffi {
    use crate::engine::{Engine, Status};
    use crate::plan::{parse, parse_path, Path};
    use lg_abi::{slice, SCRATCH_BYTES};

    static mut ENGINE: Option<Engine> = None;

    /// The engine of this instance. Each instance runs on one thread with its own memory (no
    /// shared memory in this crate), and no export re-enters another: the &mut is unique.
    fn engine() -> &'static mut Engine {
        // SAFETY: single-threaded instance, no reentrancy (see above).
        unsafe {
            let e = &mut *core::ptr::addr_of_mut!(ENGINE);
            e.get_or_insert_with(Engine::new)
        }
    }

    fn scratch_in(len: u32) -> &'static [u8] {
        // SAFETY: lg_scratch_in is a fixed, live 1 MiB region JS wrote `len` bytes to.
        unsafe { slice(super::lg_scratch_in(), len.min(SCRATCH_BYTES as u32)) }
    }

    fn out_u32(i: usize, v: u32) {
        // SAFETY: lg_scratch_out is a fixed 1 MiB region, aligned (a Box<[u8]> of 1 MiB from
        // dlmalloc: 8-aligned), only written here.
        unsafe { *(super::lg_scratch_out() as usize as *mut u32).add(i) = v }
    }
    fn out_f64(i: usize, v: f64) {
        // SAFETY: as out_u32
        unsafe { *(super::lg_scratch_out() as usize as *mut f64).add(i) = v }
    }

    fn lim(limit: i32) -> Option<usize> {
        if limit < 0 {
            None
        } else {
            Some(limit as usize)
        }
    }

    #[no_mangle]
    pub extern "C" fn col_set_type(type_idx: u32, ptr: u32, count: u32) {
        // SAFETY: JS wrote `count` u32s at ptr (scratch or lg_alloc)
        let b = unsafe { slice(ptr, count * 4) };
        let ords = b.chunks_exact(4).map(|c| u32::from_le_bytes(c.try_into().unwrap())).collect();
        engine().set_type(type_idx as usize, ords);
    }

    #[no_mangle]
    pub extern "C" fn col_invalidate(type_idx: u32) {
        engine().invalidate(type_idx as usize);
    }

    #[no_mangle]
    pub extern "C" fn col_plan(len: u32) -> i32 {
        match parse(scratch_in(len)) {
            Some(spec) => engine().plan(spec),
            None => -1,
        }
    }

    #[no_mangle]
    pub extern "C" fn col_plan_free(h: u32) {
        engine().free_plan(h as usize);
    }

    #[no_mangle]
    pub extern "C" fn col_require(type_idx: u32, len: u32) -> i32 {
        let b = scratch_in(len);
        if b.len() < 4 {
            return -1;
        }
        let n = u32::from_le_bytes(b[0..4].try_into().unwrap());
        let mut paths: Vec<Path> = Vec::new();
        let mut p = 4;
        for _ in 0..n {
            let Some(path) = parse_path(&b[p..]) else { return -1 };
            p += 1 + path.iter().map(|s| 2 + s.len()).sum::<usize>();
            paths.push(path);
        }
        engine().require(type_idx as usize, &paths).map_or(-1, |x| x as i32)
    }

    #[no_mangle]
    pub extern "C" fn col_pass_begin(type_idx: u32) -> u32 {
        engine().pass_begin(type_idx as usize) as u32
    }

    #[no_mangle]
    pub extern "C" fn col_pass_feed(len: u32) -> u32 {
        engine().pass_feed(scratch_in(len)) as u32
    }

    #[no_mangle]
    pub extern "C" fn col_pass_end() {
        engine().pass_end();
    }

    #[no_mangle]
    pub extern "C" fn col_run(h: u32, skip: u32, limit: i32) -> u32 {
        let r = engine().run(h as usize, skip as usize, lim(limit));
        let st = r.status as u32;
        out_u32(0, st);
        out_u32(1, r.page.as_ptr() as usize as u32);
        out_u32(2, r.page.len() as u32);
        out_f64(2, r.total as f64);
        st
    }

    #[no_mangle]
    pub extern "C" fn col_distinct(h: u32, path_len: u32, skip: u32, limit: i32) -> u32 {
        let Some(path) = parse_path(scratch_in(path_len)) else { return Status::BadHandle as u32 };
        let e = engine();
        let st = e.distinct(h as usize, &path, skip as usize, lim(limit)) as u32;
        out_u32(0, st);
        out_u32(1, e.out.as_ptr() as usize as u32);
        out_u32(2, e.out.len() as u32);
        st
    }

    #[no_mangle]
    pub extern "C" fn col_aggregate(h: u32, path_len: u32, kind: u32, skip: u32, limit: i32) -> u32 {
        let Some(path) = parse_path(scratch_in(path_len)) else { return Status::BadHandle as u32 };
        let (st, v) = match engine().aggregate(h as usize, &path, kind, skip as usize, lim(limit)) {
            Ok(v) => (Status::Ok, v),
            Err(s) => (s, None),
        };
        out_u32(0, st as u32);
        out_u32(1, v.is_some() as u32);
        out_f64(2, v.unwrap_or(0.0));
        st as u32
    }

    #[no_mangle]
    pub extern "C" fn col_image(type_idx: u32, generation: f64) -> u32 {
        let e = engine();
        let Some(Some(t)) = e.types.get(type_idx as usize) else { return Status::BadHandle as u32 };
        let mut out = core::mem::take(&mut e.out);
        crate::image::serialize(t, generation as u64, &mut out);
        e.out = out;
        out_u32(0, 0);
        out_u32(1, e.out.as_ptr() as usize as u32);
        out_u32(2, e.out.len() as u32);
        0
    }

    #[no_mangle]
    pub extern "C" fn col_image_load(type_idx: u32, ptr: u32, len: u32) -> u32 {
        // SAFETY: JS wrote the image at ptr (lg_alloc)
        let b = unsafe { slice(ptr, len) };
        match crate::image::load(b) {
            Some((t, _gen)) => {
                let e = engine();
                e.set_type(type_idx as usize, Vec::new());
                e.types[type_idx as usize] = Some(t);
                0
            }
            None => Status::BadHandle as u32,
        }
    }

    #[no_mangle]
    pub extern "C" fn col_bytes() -> f64 {
        engine().bytes() as f64
    }
}
