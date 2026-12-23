//! Shared client services for Openmi CLI and Openmi Desktop:
//! device-code authentication, credential storage, merged settings, session persistence,
//! workspace trust, local skills discovery, session construction, and checkpoint diffs.

pub mod agents;
pub mod auth;
pub mod claude_import;
pub mod diff;
pub mod session;
pub mod session_store;
pub mod settings;
pub mod skills;
pub mod trust;
