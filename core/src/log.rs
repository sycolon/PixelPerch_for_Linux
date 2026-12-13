//! Debug output: to stderr (so the journal has it) when `PIXELPERCH_DEBUG` is set.
//! Never to a file of its own.

pub fn debug(msg: &str) {
    if std::env::var_os("PIXELPERCH_DEBUG").is_some() {
        eprintln!("pixelperch: {msg}");
    }
}
