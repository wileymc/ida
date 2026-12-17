// ============================================================================
// Shared Types (Tauri Client <-> Server <-> Webapp)
// ============================================================================
//
// Single source of truth for domain types used across all Ida targets.
// This crate is intentionally dependency-light so the Tauri client, server,
// and webapp sync layer can all depend on it.
//
// The `sync` crate handles wire-protocol types (mutations, SyncMessage).
// This crate handles shared domain / API response types.
// ============================================================================

pub mod acronyms;
pub mod calendar;
pub mod recommendations;
pub mod transcript_speakers;
pub mod types;
pub mod vocabulary;
