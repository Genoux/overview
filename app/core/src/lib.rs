//! Overview core: starts coding-agent sessions in holders it owns (`owned`, `hold`) and reads their transcripts into
//! one normalized shape (`sources`, `model`) for the summaries. It never writes to an agent's files and never opens
//! credential files.
pub mod hold;
pub mod journey;
pub mod machines;
pub mod model;
pub mod orca;
pub mod owned;
pub mod procs;
pub mod sources;
pub mod store;
pub mod summary;
pub mod tail;
pub mod tasks;
