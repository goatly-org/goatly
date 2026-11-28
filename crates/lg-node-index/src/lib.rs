//! lg-node-index: the compact node index of the logfile datastore, node bookkeeping
//! (nodeChanges/typeTicks/nodesTouched/stale nodes) and its zero-parse image + index log.
//! See README.md for the design, the ABI and the parity status.
#[cfg(target_arch = "wasm32")]
lg_abi::export_abi!();

pub mod col;
pub mod frames;
pub mod hash;
pub mod image;
mod index;

pub use col::{Col, ImageBuf};
pub use index::*;

#[cfg(target_arch = "wasm32")]
mod ffi;
