//! Shared synchronization: domain rules, wire types, server persistence, and browser transport.
//! Enable `server` for PostgreSQL/Axum or `browser` for IndexedDB/WASM.
mod engine;
pub mod protocol;
pub use engine::*;
pub use protocol::{Mutation, MutationAction};

#[cfg(feature = "browser")]
pub mod browser;
#[cfg(all(feature = "server", not(target_arch = "wasm32")))]
mod postgres;
#[cfg(all(feature = "server", not(target_arch = "wasm32")))]
pub mod server;
