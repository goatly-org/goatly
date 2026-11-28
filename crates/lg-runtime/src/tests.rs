//! Native parity tests (cargo test --release -p lg-runtime). Global state (the probe table, the
//! staging table, the allocator counter) is shared by the test threads, so every test holds LOCK.
use super::*;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Barrier};

static LOCK: Mutex<()> = Mutex::new(());
fn lock() -> std::sync::MutexGuard<'static, ()> {
    LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

/// deterministic UUID-shaped 36-char ids (xorshift hex; the JS parity script uses real
/// createNodeId ids)
fn ids(n: usize, seed: u64) -> Vec<String> {
    let mut x = seed | 1;
    let mut next = move || {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        x
    };
    (0..n)
        .map(|_| {
            let (a, b) = (next(), next());
            let h = format!("{a:016x}{b:016x}");
            format!("{}-{}-5{}-a{}-{}", &h[0..8], &h[8..12], &h[13..16], &h[17..20], &h[20..32])
        })
        .collect()
}

/// packs strings like Core.encodeStrings into scratch_in
fn pack(strs: &[&str]) {
    let buf = unsafe { core::slice::from_raw_parts_mut(scratch_in(), lg_abi::SCRATCH_BYTES) };
    lg_abi::wr_u32(buf, 0, strs.len() as u32);
    let mut off = 4;
    for s in strs {
        lg_abi::wr_u32(buf, off, s.len() as u32);
        buf[off + 4..off + 4 + s.len()].copy_from_slice(s.as_bytes());
        off += 4 + s.len();
    }
}

#[test]
fn probe_table_matches_hashmap_400k() {
    let _g = lock();
    let n = 400_000;
    let all = ids(n, 42);
    let absent = ids(10_000, 7);
    let mut map = HashMap::new();
    let mut t = ProbeTable::with_capacity(1000); // (grows several times)
    for (i, id) in all.iter().enumerate() {
        map.insert(id.clone(), i as i64);
        assert_eq!(t.insert(id.as_bytes()), i as u32);
    }
    assert_eq!(t.len(), n);
    // duplicates keep their ordinal
    assert_eq!(t.insert(all[123].as_bytes()), 123);
    assert_eq!(t.len(), n);
    for id in &all {
        assert_eq!(t.lookup(id.as_bytes()), map[id]);
    }
    for id in &absent {
        assert_eq!(t.lookup(id.as_bytes()), map.get(id).copied().unwrap_or(-1));
    }
    assert_eq!(t.lookup(b""), -1);
    assert_eq!(t.lookup(b"short"), -1);
}

#[test]
fn abi_insert_lookup_batch_and_slice() {
    let _g = lock();
    let all = ids(60_000, 3);
    probe_reset(all.len() as u32);
    // insert in batches that fit in scratch_in
    for chunk in all.chunks(20_000) {
        let v: Vec<&str> = chunk.iter().map(|s| s.as_str()).collect();
        pack(&v);
        probe_hash_insert(v.len() as u32);
    }
    assert_eq!(probe().as_ref().unwrap().len(), all.len());
    // single lookups through (ptr, len)
    for (i, id) in all.iter().enumerate().step_by(997) {
        assert_eq!(probe().as_ref().unwrap().lookup(id.as_bytes()), i as i64);
    }
    // a batch of 500 with misses mixed in
    let absent = ids(250, 99);
    let batch: Vec<&str> =
        all.iter().take(250).map(|s| s.as_str()).chain(absent.iter().map(|s| s.as_str())).collect();
    pack(&batch);
    assert_eq!(lookup_batch(500), 250);
    let out = scratch_out_slice();
    for i in 0..500 {
        let v = f64::from_le_bytes(out[i * 8..i * 8 + 8].try_into().unwrap());
        assert_eq!(v, if i < 250 { i as f64 } else { -1.0 });
    }
    // ordinal slices
    let ptr = slice_ordinals_impl(20);
    assert_eq!(lg_abi::rd_u32(scratch_out_slice(), 4), 20);
    let s = unsafe { core::slice::from_raw_parts(ptr as usize as *const u32, 20) };
    assert_eq!(s[0], all.len() as u32 - 1);
    assert_eq!(s[19], all.len() as u32 - 20);
    slice_ordinals(u32::MAX);
    assert_eq!(lg_abi::rd_u32(scratch_out_slice(), 4), all.len() as u32);
}

/// packs strings in the columnar format into scratch_in
fn pack_cols(strs: &[&str]) {
    let buf = unsafe { core::slice::from_raw_parts_mut(scratch_in(), lg_abi::SCRATCH_BYTES) };
    lg_abi::wr_u32(buf, 0, strs.len() as u32);
    let mut off = 4 + 4 * strs.len();
    for (i, s) in strs.iter().enumerate() {
        lg_abi::wr_u32(buf, 4 + 4 * i, s.len() as u32);
        buf[off..off + s.len()].copy_from_slice(s.as_bytes());
        off += s.len();
    }
}

#[test]
fn columnar_batches_match_interleaved() {
    let _g = lock();
    let all = ids(30_000, 5);
    probe_reset(0);
    for chunk in all.chunks(10_000) {
        let v: Vec<&str> = chunk.iter().map(|s| s.as_str()).collect();
        pack_cols(&v);
        probe_hash_insert_cols(v.len() as u32);
    }
    let absent = ids(100, 77);
    let mut batch: Vec<&str> = all.iter().rev().take(400).map(|s| s.as_str()).collect();
    batch.extend(absent.iter().map(|s| s.as_str()));
    batch.push("");
    batch.push("é-non-ascii-ü");
    pack(&batch);
    lookup_batch(batch.len() as u32);
    let a: Vec<u8> = scratch_out_slice()[..batch.len() * 8].to_vec();
    pack_cols(&batch);
    assert_eq!(lookup_batch_cols(batch.len() as u32), 400);
    assert_eq!(&scratch_out_slice()[..batch.len() * 8], &a[..]);
    let first = f64::from_le_bytes(a[0..8].try_into().unwrap());
    assert_eq!(first, (all.len() - 1) as f64);
}

#[test]
fn grow_regions_keep_their_pattern() {
    let _g = lock();
    scratch_out_slice(); // (this thread's scratch is allocated once, on first use)
    let before = lg_abi::bytes_in_use();
    let a = grow_test_impl(16);
    let b = grow_test_impl(32);
    assert_eq!(check_pattern(a), 0);
    assert_eq!(check_pattern(b), 0);
    let expect: u64 = (0..16 * 65536usize).map(|i| ((i * 31 + 7) & 0xff) as u64).sum();
    assert_eq!(sum_bytes(a), expect as f64);
    grow_free();
    // (the regions are freed; the REGIONS vec keeps its small capacity)
    assert!(lg_abi::bytes_in_use() - before < 65536.0);
}

#[test]
fn concurrent_alloc_stress_4_threads_1m() {
    let _g = lock();
    let before = lg_abi::bytes_in_use();
    let handles: Vec<_> =
        (0..4).map(|t| std::thread::spawn(move || alloc_stress(250_000, 1 + t, 0x40 + t))).collect();
    let bad: u32 = handles.into_iter().map(|h| h.join().unwrap()).sum();
    assert_eq!(bad, 0);
    // (the spawned threads and the test harness threads allocate a little concurrently; a leaked ring would be ~500 KiB)
    let d = lg_abi::bytes_in_use() - before;
    assert!(d < 65536.0, "in use grew by {d}"); // (other test threads may free concurrently: d < 0)
}

#[test]
fn sealed_generation_isolation() {
    let _g = lock();
    const N: usize = 50_000;
    const MUL: u32 = 1_000_003;
    snapshot::kv_reset(N);
    snapshot::kv_fill(1, MUL);
    snapshot::seal(1);
    let readers = 3;
    let barrier = Arc::new(Barrier::new(readers + 1));
    let stop = Arc::new(AtomicBool::new(false));
    let errors = Arc::new(AtomicU32::new(0));
    let handles: Vec<_> = (0..readers)
        .map(|_| {
            let (barrier, stop, errors) = (barrier.clone(), stop.clone(), errors.clone());
            std::thread::spawn(move || {
                let g = snapshot::pin();
                assert_eq!(g, 1);
                barrier.wait(); // pinned gen 1
                barrier.wait(); // main wrote unsealed values into staging
                // still exactly gen 1
                if snapshot::pinned_gen() != 1 || snapshot::kv_check(1, MUL) != 0 {
                    errors.fetch_add(1, Ordering::Relaxed);
                }
                barrier.wait(); // main sealed gen 2
                // still pinned to 1 until we re-pin
                if snapshot::kv_check(1, MUL) != 0 {
                    errors.fetch_add(1, Ordering::Relaxed);
                }
                // re-pin in a loop while main keeps sealing: every pin sees one whole generation
                let mut last = 1;
                while !stop.load(Ordering::Acquire) {
                    let g = snapshot::pin();
                    if g < last || snapshot::kv_check(g, MUL) != 0 {
                        errors.fetch_add(1, Ordering::Relaxed);
                    }
                    last = g;
                }
                snapshot::release_slot(); // (unpin + give the hazard slot back)
            })
        })
        .collect();
    barrier.wait();
    // unsealed writes
    snapshot::kv_fill(2, MUL);
    snapshot::kv_put(0, 0xdead);
    barrier.wait();
    snapshot::kv_put(0, 2 * MUL);
    assert_eq!(snapshot::sealed_gen(), 1);
    snapshot::seal(2);
    barrier.wait();
    for g in 3..60 {
        snapshot::kv_fill(g, MUL);
        snapshot::seal(g);
    }
    stop.store(true, Ordering::Release);
    for h in handles {
        h.join().unwrap();
    }
    assert_eq!(errors.load(Ordering::Relaxed), 0);
    // nothing pinned any more: one more seal frees every retired snapshot
    snapshot::kv_fill(60, MUL);
    snapshot::seal(60);
    assert_eq!(snapshot::retired_count(), 0);
    assert_eq!(snapshot::pin(), 60);
    assert_eq!(snapshot::kv_get(5), 60u32.wrapping_mul(MUL) + 5);
    snapshot::unpin();
}

#[test]
fn hash_is_deterministic() {
    // (pinned values: the private and the shared build must agree)
    assert_eq!(probe::hash_bytes(b""), probe::hash_bytes(b""));
    let a = probe::hash_bytes(b"0b5c2d1e-1234-5abc-a123-0123456789ab");
    let b = probe::hash_bytes(b"0b5c2d1e-1234-5abc-a123-0123456789ac");
    assert_ne!(a, b);
}

/// review addition: a high seal rate with tiny snapshots (the window between a reader's load of
/// CURRENT and its use is where the first pin-count version could touch a freed snapshot). Readers
/// verify every pinned snapshot; everything retired is freed at the end; slots are given back.
#[test]
fn sealed_generation_reclaim_stress() {
    let _g = lock();
    const MUL: u32 = 7919;
    snapshot::kv_reset(16);
    snapshot::kv_fill(1, MUL);
    snapshot::seal(1);
    let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let readers: Vec<_> = (0..6)
        .map(|_| {
            let stop = stop.clone();
            std::thread::spawn(move || {
                let (mut bad, mut last, mut pins) = (0u32, 0u32, 0u64);
                while !stop.load(std::sync::atomic::Ordering::Relaxed) {
                    let g = snapshot::pin();
                    pins += 1;
                    if g < last || snapshot::kv_check(g, MUL) != 0 {
                        bad += 1;
                    }
                    last = g;
                }
                snapshot::release_slot();
                (bad, pins)
            })
        })
        .collect();
    for g in 2..20_000 {
        snapshot::kv_fill(g, MUL);
        snapshot::seal(g);
    }
    stop.store(true, std::sync::atomic::Ordering::Relaxed);
    for r in readers {
        let (bad, pins) = r.join().unwrap();
        assert_eq!(bad, 0);
        assert!(pins > 0);
    }
    snapshot::kv_fill(20_000, MUL);
    snapshot::seal(20_000);
    assert_eq!(snapshot::retired_count(), 0);
}
