//! Times the store build natively on a fixture-like directory (store.json, plans.json, data.bin):
//!   cargo run --release -p lg-data --example bench_build -- <dir>
use lg_data::{abi, io};
use serde_json::Value;
use std::time::Instant;

fn main() {
    let dir = std::path::PathBuf::from(std::env::args().nth(1).expect("dir"));
    let store: Value =
        serde_json::from_slice(&std::fs::read(dir.join("store.json")).unwrap()).unwrap();
    let plans: Value =
        serde_json::from_slice(&std::fs::read(dir.join("plans.json")).unwrap()).unwrap();
    io::set_native_file(&dir.join("data.bin")).unwrap();
    let t = Instant::now();
    abi::init(&serde_json::to_vec(&store["config"]).unwrap()).unwrap();
    abi::set_structures(&serde_json::to_vec(&store["structures"]).unwrap()).unwrap();
    for t in store["types"].as_array().unwrap() {
        let addrs: Vec<f64> = t["addresses"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| a.as_f64().unwrap())
            .collect();
        abi::ingest_type(t["index"].as_u64().unwrap() as u32, &addrs).unwrap();
    }
    let ingest = t.elapsed();
    for (i, p) in plans.as_array().unwrap().iter().enumerate() {
        let _ = abi::register_plan(i as u32, &serde_json::to_vec(&p["ir"]).unwrap());
    }
    let stats: Value = serde_json::from_slice(&abi::finish().unwrap()).unwrap();
    println!(
        "ingest {:?} total {:?} {}",
        ingest,
        t.elapsed(),
        stats["ms"]
    );
}
