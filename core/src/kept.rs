//! Small JSON files in the data folder, written whole or not at all.
//! (The Windows version could also seal them for one account; on Linux the
//! file permissions of `~/.local/share` do that job.)

use std::io;
use std::path::Path;

use serde::Serialize;
use serde::de::DeserializeOwned;

use crate::log;

/// Writes `file` whole or not at all: to a new file beside it, then renamed.
pub fn write(file: &Path, bytes: Vec<u8>) -> io::Result<()> {
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let mut new = file.as_os_str().to_owned();
    new.push(".tmp");
    std::fs::write(&new, bytes)?;
    std::fs::rename(&new, file)
}

/// What is in `file`; the default when there is none. One that can't be
/// understood is put aside as ".bad", not written over.
pub fn load<T: DeserializeOwned + Default>(file: &Path) -> T {
    let bytes = match std::fs::read(file) {
        Ok(b) => b,
        Err(e) => {
            if e.kind() != io::ErrorKind::NotFound {
                log::debug(&format!("reading {} failed: {e}", file.display()));
                let _ = std::fs::copy(file, file.with_extension("bad"));
            }
            return T::default();
        }
    };
    serde_json::from_slice(&bytes).unwrap_or_else(|e| {
        log::debug(&format!("{} is damaged: {e}", file.display()));
        let _ = std::fs::rename(file, file.with_extension("bad"));
        T::default()
    })
}

pub fn save<T: Serialize>(file: &Path, v: &T) -> io::Result<()> {
    write(file, serde_json::to_vec(v)?)
}

#[cfg(test)]
pub fn test_file(name: &str) -> std::path::PathBuf {
    std::env::temp_dir().join(format!("pixelperch-{name}-{}.json", std::process::id()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_is_saved_comes_back_and_a_damaged_file_is_kept() {
        let file = test_file("kept");
        assert_eq!(load::<Vec<String>>(&file), Vec::<String>::new());
        save(&file, &["চা", "b"]).unwrap();
        assert_eq!(load::<Vec<String>>(&file), ["চা", "b"]);
        std::fs::write(&file, "[\"cut o").unwrap();
        assert_eq!(load::<Vec<String>>(&file), Vec::<String>::new());
        let bad = file.with_extension("bad");
        assert_eq!(std::fs::read_to_string(&bad).unwrap(), "[\"cut o");
        std::fs::remove_file(&bad).unwrap();
        let _ = std::fs::remove_file(&file);
    }
}
