//! The exports (raw extern "C", i32/f64 only) and the state behind them.
//!
//! Main thread (in this order): `goatly_init` → `goatly_set_structures` → `goatly_ingest_type` per type →
//! `goatly_register_plan` per plan → `goatly_finish` → `goatly_seal`. Each worker: `goatly_scratch` +
//! `goatly_run_batch`, any number of times, after the seal. See README.md for the byte formats.
//!
//! State: the store being built lives behind a Mutex (main thread only); the sealed store is
//! published through an `AtomicPtr` (Release / Acquire) and never written again. Per-thread
//! buffers (input scratch, output arena) are reached through a thread-local `Cell` holding a raw
//! pointer: no `thread_local!` with a destructor (one hung a worker thread on wasm32-wasip1-threads)
//! and no `static mut`. The main thread can free the buffers of a worker that is gone
//! (`goatly_thread_slot` + `goatly_release_thread_at`).

use crate::exec::{reason, Page};
use crate::store::{self, Store};
use std::cell::Cell;
use std::sync::atomic::{AtomicPtr, Ordering};
use std::sync::Mutex;

static BUILDER: Mutex<Option<Box<Store>>> = Mutex::new(None);
static SEALED: AtomicPtr<Store> = AtomicPtr::new(core::ptr::null_mut());
#[cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]
static LAST_ERROR: Mutex<Vec<u8>> = Mutex::new(Vec::new());

#[derive(Default)]
#[cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]
struct ThreadBufs {
    input: Vec<u8>,
    output: Vec<u8>,
    msg: Vec<u8>,
}

thread_local! {
    static BUFS: Cell<*mut ThreadBufs> = const { Cell::new(core::ptr::null_mut()) };
}

#[cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]
fn bufs() -> &'static mut ThreadBufs {
    BUFS.with(|c| {
        if c.get().is_null() {
            c.set(Box::into_raw(Box::default()));
        }
        // SAFETY: this thread's leaked buffers; only this thread's export calls use them, one at
        // a time (JS is single-threaded per instance).
        unsafe { &mut *c.get() }
    })
}

#[cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]
fn set_error(m: &str) {
    let mut e = LAST_ERROR.lock().unwrap();
    e.clear();
    e.extend_from_slice(m.as_bytes());
}

fn with_builder<T>(f: impl FnOnce(&mut Store) -> Result<T, String>) -> Result<T, String> {
    let mut g = BUILDER.lock().unwrap();
    match g.as_mut() {
        Some(s) => f(s),
        None => Err("goatly_init was not called".into()),
    }
}

#[cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]
fn status(r: Result<(), String>) -> u32 {
    match r {
        Ok(()) => 0,
        Err(e) => {
            set_error(&e);
            1
        }
    }
}

// ---- the safe API (natively: what the tests call) -----------------------------------------------

/// starts a new store from the config JSON (see README.md)
pub fn init(cfg: &[u8]) -> Result<(), String> {
    let (types, cold_min, sample, window) = store::parse_config(cfg)?;
    let mut s = Box::<Store>::default();
    s.configure(types, cold_min, sample, window);
    *BUILDER.lock().unwrap() = Some(s);
    Ok(())
}

pub fn set_structures(json: &[u8]) -> Result<(), String> {
    let st = crate::msgpackr::Structures::from_json(json).map_err(|e| e.0)?;
    with_builder(|s| {
        s.structures = st;
        Ok(())
    })
}

pub fn ingest_type(type_index: u32, addresses: &[f64]) -> Result<(), String> {
    with_builder(|s| s.ingest_type(type_index, addresses))
}

/// parses a plan; Err: rejected now (Rust may still reject it in `finish`)
pub fn register_plan(id: u32, ir: &[u8]) -> Result<(), String> {
    with_builder(|s| {
        let id = id as usize;
        if s.plans.len() <= id {
            s.plans.resize_with(id + 1, || None);
            s.plan_errors.resize(id + 1, None);
        }
        match crate::plan::parse(ir) {
            Ok(p) => {
                s.plans[id] = Some(p);
                s.plan_errors[id] = None;
                Ok(())
            }
            Err(e) => {
                s.plans[id] = None;
                s.plan_errors[id] = Some(e.clone());
                Err(e)
            }
        }
    })
}

/// resolves the plans and builds their indexes; the stats JSON
pub fn finish() -> Result<Vec<u8>, String> {
    with_builder(|s| {
        let t = store::now();
        for i in 0..s.plans.len() {
            let Some(mut p) = s.plans[i].take() else {
                continue;
            };
            match crate::index::prepare(s, &mut p) {
                Ok(()) => s.plans[i] = Some(p),
                Err(e) => s.plan_errors[i] = Some(e),
            }
        }
        s.stats.index_ms = store::now() - t;
        Ok(stats_json(s))
    })
}

fn stats_json(s: &Store) -> Vec<u8> {
    use serde_json::json;
    let types: Vec<_> = s
        .types
        .iter()
        .map(|t| {
            let fields: Vec<String> =
                t.fields.iter().flatten().map(|f| String::from_utf8_lossy(f).into_owned()).collect();
            let pick = |flags: &[bool]| -> Vec<String> {
                fields.iter().zip(flags).filter(|(_, &c)| c).map(|(f, _)| f.clone()).collect()
            };
            json!({
                "name": t.name, "index": t.index, "count": t.count, "projected": t.fields.is_some(),
                "fields": fields, "cold": pick(&t.cold), "unrenderable": pick(&t.unrend), "error": t.error,
            })
        })
        .collect();
    let plans: Vec<_> = (0..s.plans.len().max(s.plan_errors.len()))
        .map(|i| {
            let ok = s.plans.get(i).is_some_and(|p| p.is_some());
            json!({ "id": i, "ok": ok, "reason": s.plan_errors.get(i).cloned().flatten() })
        })
        .collect();
    let v = json!({
        "types": types,
        "plans": plans,
        "nodes": s.ids.len(),
        "bytes": {
            "rows": s.row_bytes(), "ids": s.ids.bytes(), "index": s.index.bytes(), "shapes": s.shapes.bytes(),
            "inUse": crate::IN_USE.load(Ordering::Relaxed), "committed": bytes_committed(),
        },
        "ms": {
            "read": s.stats.read_ms, "decode": s.stats.decode_ms, "index": s.stats.index_ms,
            "orders": s.stats.order_ms, "postings": s.stats.postings_ms, "refs": s.stats.refs_ms,
        },
        "readBytes": s.stats.read_bytes,
        "records": s.stats.records,
        "orders": s.index.orders.len(), "postings": s.index.postings.len(), "refs": s.index.refs.len(),
    });
    serde_json::to_vec(&v).unwrap()
}

/// publishes the store to every thread (nothing writes it afterwards)
pub fn seal() -> Result<(), String> {
    let s = BUILDER.lock().unwrap().take().ok_or("nothing to seal")?;
    let old = SEALED.swap(Box::into_raw(s), Ordering::AcqRel);
    // (a previous generation: kept, a worker may still read it – one per build in practice)
    let _ = old;
    Ok(())
}

pub fn sealed() -> Option<&'static Store> {
    let p = SEALED.load(Ordering::Acquire);
    // SAFETY: a sealed store is never freed or written.
    (!p.is_null()).then(|| unsafe { &*p })
}

/// Runs a batch: `input` = u32 count, then per page `u32 planId | u32 varsLen | vars JSON`.
/// Appends to `out`: u32 count, then per page `u8 status | u8 reason | u16 0 | u32 dataLen |
/// u32 nLen | u32 cLen | data | n | c`.
pub fn run_batch(st: Option<&Store>, input: &[u8], out: &mut Vec<u8>) {
    out.clear();
    let rd = |p: usize| -> Option<u32> {
        input
            .get(p..p + 4)
            .map(|b| u32::from_le_bytes(b.try_into().unwrap()))
    };
    let count = rd(0).unwrap_or(0);
    out.extend_from_slice(&count.to_le_bytes());
    let mut p = 4;
    for _ in 0..count {
        let (plan_id, vars) = match (rd(p), rd(p + 4)) {
            (Some(id), Some(len)) if input.len() >= p + 8 + len as usize => {
                let v = &input[p + 8..p + 8 + len as usize];
                p += 8 + len as usize;
                (id, Some(v))
            }
            _ => (u32::MAX, None),
        };
        let result = match (st, vars) {
            (None, _) => Err(reason::NOT_READY),
            (_, None) => Err(reason::INPUT),
            (Some(st), Some(vars)) => match st.plans.get(plan_id as usize).and_then(|p| p.as_ref())
            {
                None => Err(reason::NO_PLAN),
                Some(plan) => Page::new(st, plan).run(vars).map_err(|f| f.0),
            },
        };
        match result {
            Ok(d) => {
                out.extend_from_slice(&[0, 0, 0, 0]);
                for len in [d.data.len(), d.n.len(), d.c.len()] {
                    out.extend_from_slice(&(len as u32).to_le_bytes());
                }
                out.extend_from_slice(&d.data);
                out.extend_from_slice(&d.n);
                out.extend_from_slice(&d.c);
            }
            Err(r) => {
                out.extend_from_slice(&[1, r, 0, 0]);
                out.extend_from_slice(&[0; 12]);
            }
        }
    }
}

pub fn bytes_committed() -> f64 {
    #[cfg(target_arch = "wasm32")]
    {
        (core::arch::wasm32::memory_size(0) * 65536) as f64
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        crate::IN_USE.load(Ordering::Relaxed) as f64
    }
}

// ---- the exports ------------------------------------------------------------------------------------

#[cfg(target_arch = "wasm32")]
mod exports {
    use super::*;

    /// # Safety
    /// ptr..ptr+len is a live region of this memory
    unsafe fn sl<'a>(ptr: u32, len: u32) -> &'a [u8] {
        if len == 0 {
            return &[];
        }
        core::slice::from_raw_parts(ptr as usize as *const u8, len as usize)
    }

    fn ptr_of(v: &[u8]) -> u32 {
        v.as_ptr() as usize as u32
    }

    /// `[u32 len][bytes]` in this thread's message buffer: its address
    fn message(bytes: &[u8]) -> u32 {
        let b = bufs();
        b.msg.clear();
        b.msg.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
        b.msg.extend_from_slice(bytes);
        ptr_of(&b.msg)
    }

    #[no_mangle]
    pub extern "C" fn goatly_init(ptr: u32, len: u32) -> u32 {
        status(init(unsafe { sl(ptr, len) }))
    }

    #[no_mangle]
    pub extern "C" fn goatly_set_structures(ptr: u32, len: u32) -> u32 {
        status(set_structures(unsafe { sl(ptr, len) }))
    }

    /// `count` f64 addresses at `ptr` (list order)
    #[no_mangle]
    pub extern "C" fn goatly_ingest_type(type_index: u32, ptr: u32, count: u32) -> u32 {
        let bytes = unsafe { sl(ptr, count * 8) };
        let addrs: Vec<f64> = bytes
            .chunks_exact(8)
            .map(|c| f64::from_le_bytes(c.try_into().unwrap()))
            .collect();
        status(ingest_type(type_index, &addrs))
    }

    #[no_mangle]
    pub extern "C" fn goatly_register_plan(id: u32, ptr: u32, len: u32) -> u32 {
        status(register_plan(id, unsafe { sl(ptr, len) }))
    }

    /// the stats JSON as `[u32 len][utf8]` (0: an error, see goatly_error)
    #[no_mangle]
    pub extern "C" fn goatly_finish() -> u32 {
        match finish() {
            Ok(j) => message(&j),
            Err(e) => {
                set_error(&e);
                0
            }
        }
    }

    #[no_mangle]
    pub extern "C" fn goatly_seal() -> u32 {
        status(seal())
    }

    /// the last error of a main-thread call as `[u32 len][utf8]`
    #[no_mangle]
    pub extern "C" fn goatly_error() -> u32 {
        let e = LAST_ERROR.lock().unwrap().clone();
        message(&e)
    }

    /// this thread's input buffer of at least `len` bytes (valid until the next goatly_scratch)
    #[no_mangle]
    pub extern "C" fn goatly_scratch(len: u32) -> u32 {
        let b = bufs();
        if b.input.len() < len as usize {
            b.input.resize(len as usize, 0);
        }
        ptr_of(&b.input)
    }

    /// runs a batch (input at ptr..ptr+len, see run_batch); the output's address, valid until
    /// this thread's next call
    #[no_mangle]
    pub extern "C" fn goatly_run_batch(ptr: u32, len: u32) -> u32 {
        let b = bufs();
        let input = unsafe { sl(ptr, len) };
        let mut out = core::mem::take(&mut b.output);
        run_batch(sealed(), input, &mut out);
        b.output = out;
        ptr_of(&b.output)
    }

    /// `len` bytes (align 16) of the shared heap: a worker's stack and TLS block (main thread)
    #[no_mangle]
    pub extern "C" fn goatly_alloc(len: u32) -> u32 {
        let layout = std::alloc::Layout::from_size_align(len.max(1) as usize, 16).unwrap();
        // SAFETY: a non-zero size layout; freed with goatly_free(ptr, len).
        unsafe { std::alloc::alloc(layout) as usize as u32 }
    }

    #[no_mangle]
    pub extern "C" fn goatly_free(ptr: u32, len: u32) {
        let layout = std::alloc::Layout::from_size_align(len.max(1) as usize, 16).unwrap();
        // SAFETY: ptr came from goatly_alloc(len).
        unsafe { std::alloc::dealloc(ptr as usize as *mut u8, layout) }
    }

    #[no_mangle]
    pub extern "C" fn goatly_bytes_in_use() -> f64 {
        crate::IN_USE.load(Ordering::Relaxed) as f64
    }

    /// this thread's private buffers (input, output arena): what a worker reports as its WASM bytes.
    /// Never allocates (0 before the first batch): it is called outside the call gates, where a
    /// thread must not take the allocator's lock (see goatly's wasm-data/host.ts)
    #[no_mangle]
    pub extern "C" fn goatly_thread_bytes() -> f64 {
        BUFS.with(|c| {
            let p = c.get();
            if p.is_null() {
                return 0.0;
            }
            // SAFETY: this thread's buffers (see bufs()), only read here.
            let b = unsafe { &*p };
            (b.input.capacity() + b.output.capacity() + b.msg.capacity()) as f64
        })
    }

    /// frees this thread's buffers (before a worker exits; the next call allocates them again)
    #[no_mangle]
    pub extern "C" fn goatly_thread_release() {
        BUFS.with(|c| {
            let p = c.replace(core::ptr::null_mut());
            if !p.is_null() {
                drop(unsafe { Box::from_raw(p) });
            }
        })
    }

    /// the address of this thread's buffer slot (in its TLS block): minus `__tls_base`, the slot's
    /// offset in every thread's TLS block (`goatly_release_thread_at`)
    #[no_mangle]
    pub extern "C" fn goatly_thread_slot() -> u32 {
        BUFS.with(|c| c as *const Cell<*mut ThreadBufs> as usize as u32)
    }

    /// Frees the buffers of another thread, by the address of its slot (its TLS block plus the
    /// offset `goatly_thread_slot` gives): for a worker that exited or was terminated without
    /// `goatly_thread_release`. The caller guarantees that thread is gone and was not in a call.
    #[no_mangle]
    pub extern "C" fn goatly_release_thread_at(slot: u32) {
        // SAFETY: `slot` is the BUFS cell of a thread that makes no call any more (see above): no
        // one else reads or writes it, and its pointer came from Box::into_raw in bufs().
        unsafe {
            let cell = &*(slot as usize as *const Cell<*mut ThreadBufs>);
            let p = cell.replace(core::ptr::null_mut());
            if !p.is_null() {
                drop(Box::from_raw(p));
            }
        }
    }

    /// shrinks this thread's buffers to `max` bytes each when they grew past it
    #[no_mangle]
    pub extern "C" fn goatly_thread_trim(max: u32) {
        let p = BUFS.with(|c| c.get());
        if p.is_null() {
            return;
        }
        // SAFETY: this thread's buffers (see bufs()).
        let b = unsafe { &mut *p };
        for v in [&mut b.input, &mut b.output] {
            if v.capacity() > max as usize {
                v.clear();
                v.shrink_to(max as usize);
            }
        }
    }
}
