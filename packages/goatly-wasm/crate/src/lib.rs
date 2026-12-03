//! goatly-engine: goatly's GraphQL engine in WASM (see ../README.md and
//! docs/architecture-engine.md in the repository).
//!
//! It executes every GraphQL operation of a goatly site – page, static and API queries, in builds
//! and in develop – from a schema description and documents goatly compiles (graphql-js parses
//! and validates them): field collection, goatly's own resolvers, the node query engine (filters,
//! sorts, indexes, caches), completion with graphql-js' errors and null propagation, the result
//! JSON and the query's data dependencies. Resolvers written in JS (plugins, `createResolvers`,
//! introspection) are calls into JS; a resolver's promise suspends its field until JS resumes it.
//! Nodes are loaded from goatly's datastore through JS and kept per type.
//!
//! Built as a cdylib for wasm32-wasip1-threads (../scripts/build-wasm.mjs): every engine of a
//! process can run on one shared memory, each with a stack, TLS block and heap of its own
//! (`threads.rs`). Natively for `cargo test`.

pub mod abi;
pub mod alloc;
pub mod date;
pub mod exec;
pub mod fx;
pub mod gv;
pub mod host;
pub mod json;
pub mod jsv;
pub mod lru;
pub mod msgpackr;
pub mod query;
pub mod schema;
pub mod shared;
pub mod store;
pub mod threads;
pub mod timsort;
pub mod val;

/// A thread-local's value: never dropped. On wasm32-wasip1-threads, the first use of a
/// thread-local that needs dropping registers its destructor through wasi-libc's pthread keys,
/// whose lock hangs in an engine's thread (JS starts it, not wasi-libc). An engine's state goes
/// with its thread's heap (`threads.rs`), and threads don't exit through Rust.
pub type NoDrop<T> = std::mem::ManuallyDrop<T>;

#[global_allocator]
static GOATLY_ALLOC: alloc::EngineAlloc = alloc::EngineAlloc;
