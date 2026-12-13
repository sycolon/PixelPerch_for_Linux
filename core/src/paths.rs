//! Where PixelPerch keeps its files, by the XDG rules.

use std::path::PathBuf;

fn home() -> PathBuf {
    std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(std::env::temp_dir)
}

fn xdg(var: &str, fallback: &str) -> PathBuf {
    std::env::var_os(var).map(PathBuf::from).filter(|p| p.is_absolute()).unwrap_or_else(|| home().join(fallback))
}

/// Notes, reminders, shelf, clipboard history: `~/.local/share/pixelperch`.
pub fn data_dir() -> PathBuf {
    std::env::var_os("PIXELPERCH_DATA").map(PathBuf::from).unwrap_or_else(|| xdg("XDG_DATA_HOME", ".local/share").join("pixelperch"))
}

/// `config.toml`: `~/.config/pixelperch`.
pub fn config_dir() -> PathBuf {
    xdg("XDG_CONFIG_HOME", ".config").join("pixelperch")
}
