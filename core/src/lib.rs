//! The parts of PixelPerch that don't care which desktop they run on: what the
//! original keeps in its Windows-only program, ported to plain Rust + chrono.
//! The island and dock themselves live in the GNOME Shell extension.

pub mod calm;
#[macro_use]
pub mod i18n;
pub mod calendar;
pub mod clips;
pub mod kept;
pub mod log;
pub mod notes;
pub mod paths;
pub mod search;
pub mod sysinfo;
