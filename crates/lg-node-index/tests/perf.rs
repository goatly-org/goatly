//! (ignored) native timing of the hot paths: cargo test --release --test perf -- --ignored --nocapture
use lg_node_index::*;
use std::time::Instant;

#[test]
#[ignore]
fn lookup_timing() {
    let mut ix = NodeIndex::new();
    ix.intern_type("Post");
    let mut s = 0x1234_5678_9abc_def0u64;
    let mut ids = Vec::new();
    for _ in 0..20000 {
        let mut b = [0u8; 16];
        for c in b.chunks_mut(8) {
            s ^= s << 13;
            s ^= s >> 7;
            s ^= s << 17;
            c.copy_from_slice(&s.to_le_bytes());
        }
        let mut v = Vec::new();
        format_uuid(&b, &mut v);
        ix.put(&Put { id: &v, ..Default::default() });
        ids.push(v);
    }
    let t = Instant::now();
    let mut sink = 0u64;
    for i in 0..1_000_000usize {
        sink += ix.lookup(&ids[(i * 7919) % ids.len()]).unwrap() as u64;
    }
    println!("lookup {:.1} ns", t.elapsed().as_nanos() as f64 / 1e6);
    let t = Instant::now();
    for i in 0..1_000_000usize {
        sink += parse_uuid(&ids[(i * 7919) % ids.len()]).unwrap()[0] as u64;
    }
    println!("parse_uuid {:.1} ns", t.elapsed().as_nanos() as f64 / 1e6);
    let t = Instant::now();
    for i in 0..1_000_000usize {
        sink += ids[(i * 7919) % ids.len()][3] as u64;
    }
    println!("loop baseline {:.1} ns", t.elapsed().as_nanos() as f64 / 1e6);
    let keys: Vec<[u8; 16]> = ids.iter().map(|i| parse_uuid(i).unwrap()).collect();
    let t = Instant::now();
    for i in 0..1_000_000usize {
        sink += ix.find(&Key::Uuid(keys[(i * 7919) % keys.len()])).unwrap() as u64;
    }
    println!("find {:.1} ns ({sink})", t.elapsed().as_nanos() as f64 / 1e6);
}
