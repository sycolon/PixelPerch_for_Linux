//! The Search tab's files: a name index of the home folder, and the list of
//! what was opened last (`search.json`).
//!
//! Apps and settings are found by the extension itself (GNOME knows them);
//! only files need an index here, so the island can answer while you type.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::{Deserialize, Serialize};

/// Folders this deep below the one searched are not looked into.
const DEEPEST: usize = 7;
/// An index never holds more than this many names.
const MOST_FILES: usize = 200_000;
/// What the "recent" list holds.
pub const MOST_RECENT: usize = 10;
/// Not worth walking, and full of names nobody searches for.
const SKIPPED: &[&str] = &["node_modules", "target", "__pycache__", "venv", "snap", "Trash", "site-packages"];

#[derive(Clone, Debug)]
pub struct Entry {
    pub path: PathBuf,
    /// The name in lower case, what the search looks at.
    pub lower: String,
    pub dir: bool,
    /// Last change, seconds since 1970.
    pub mtime: i64,
}

impl Entry {
    pub fn name(&self) -> String {
        self.path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
    }
}

/// Walks `root` (not into hidden folders, not through links) and returns the
/// names found. Unreadable folders are skipped.
pub fn build_index(root: &Path) -> Vec<Entry> {
    let mut out = Vec::new();
    let mut todo = vec![(root.to_path_buf(), 0usize)];
    while let Some((dir, depth)) = todo.pop() {
        let Ok(read) = fs::read_dir(&dir) else { continue };
        for item in read.flatten() {
            if out.len() >= MOST_FILES {
                return out;
            }
            let name = item.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') {
                continue;
            }
            let Ok(kind) = item.file_type() else { continue };   // does not follow links
            let is_dir = kind.is_dir();
            if !is_dir && !kind.is_file() {
                continue;
            }
            if is_dir && SKIPPED.contains(&name.as_str()) {
                continue;
            }
            let mtime = item
                .metadata()
                .ok()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map_or(0, |d| d.as_secs() as i64);
            out.push(Entry { path: item.path(), lower: name.to_lowercase(), dir: is_dir, mtime });
            if is_dir && depth + 1 < DEEPEST {
                todo.push((item.path(), depth + 1));
            }
        }
    }
    out
}

/// How well a name fits one word: 0 starts with it, 1 has a word starting with
/// it, 2 has it somewhere, None does not have it.
fn fit(name: &str, word: &str) -> Option<u8> {
    let at = name.find(word)?;
    if at == 0 {
        return Some(0);
    }
    let before = name[..at].chars().next_back();
    Some(if before.is_some_and(|c| !c.is_alphanumeric()) { 1 } else { 2 })
}

/// The best `max` entries whose names have every word of `query`: names that
/// start with it first, then newer, then shorter ones.
pub fn search<'a>(index: &'a [Entry], query: &str, max: usize) -> Vec<&'a Entry> {
    let words: Vec<String> = query.split_whitespace().map(str::to_lowercase).collect();
    if words.is_empty() || max == 0 {
        return Vec::new();
    }
    let mut hits: Vec<(u8, &Entry)> = index
        .iter()
        .filter_map(|e| {
            let mut worst = 0;
            for w in &words {
                worst = worst.max(fit(&e.lower, w)?);
            }
            Some((worst, e))
        })
        .collect();
    hits.sort_by(|(a, x), (b, y)| a.cmp(b).then(y.mtime.cmp(&x.mtime)).then(x.lower.len().cmp(&y.lower.len())));
    hits.into_iter().take(max).map(|(_, e)| e).collect()
}

/// Something that was opened from the search: kind is "app", "file" or "web".
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Recent {
    pub kind: String,
    pub id: String,
}

/// Puts `item` first, once, and keeps `MOST_RECENT`.
pub fn remember(list: &mut Vec<Recent>, item: Recent) {
    list.retain(|r| *r != item);
    list.insert(0, item);
    list.truncate(MOST_RECENT);
}

/// Takes `item` out of the list (the x on a recent item).
pub fn forget(list: &mut Vec<Recent>, item: &Recent) {
    list.retain(|r| r != item);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(name: &str, mtime: i64) -> Entry {
        Entry { path: PathBuf::from("/h").join(name), lower: name.to_lowercase(), dir: false, mtime }
    }

    #[test]
    fn names_that_start_with_the_words_come_first() {
        let index = vec![entry("my report.txt", 5), entry("Report.odt", 1), entry("annualreport.pdf", 9)];
        let names: Vec<_> = search(&index, "report", 5).iter().map(|e| e.name()).collect();
        assert_eq!(names, ["Report.odt", "my report.txt", "annualreport.pdf"]);
    }

    #[test]
    fn every_word_has_to_be_in_the_name_in_any_order() {
        let index = vec![entry("budget 2026.xlsx", 1), entry("budget.xlsx", 1), entry("2026 plan.txt", 1)];
        let found = search(&index, "2026 BUD", 5);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].name(), "budget 2026.xlsx");
    }

    #[test]
    fn newer_first_among_equals_and_the_number_is_kept() {
        let index = vec![entry("a1.txt", 1), entry("a2.txt", 3), entry("a3.txt", 2)];
        let names: Vec<_> = search(&index, "a", 2).iter().map(|e| e.name()).collect();
        assert_eq!(names, ["a2.txt", "a3.txt"]);
        assert!(search(&index, "  ", 5).is_empty());
    }

    #[test]
    fn the_index_skips_hidden_things_and_heavy_folders() {
        let root = std::env::temp_dir().join(format!("pp-index-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("docs/deep")).unwrap();
        fs::create_dir_all(root.join(".secret")).unwrap();
        fs::create_dir_all(root.join("node_modules/x")).unwrap();
        fs::write(root.join("docs/Letter.txt"), "x").unwrap();
        fs::write(root.join("docs/deep/Note.md"), "x").unwrap();
        fs::write(root.join(".secret/hidden.txt"), "x").unwrap();
        fs::write(root.join("node_modules/x/lib.js"), "x").unwrap();
        let names: Vec<String> = {
            let mut v: Vec<_> = build_index(&root).iter().map(|e| e.name()).collect();
            v.sort();
            v
        };
        let _ = fs::remove_dir_all(&root);
        assert_eq!(names, ["Letter.txt", "Note.md", "deep", "docs"]);
    }

    #[test]
    fn a_recent_item_can_be_forgotten() {
        let r = |id: &str| Recent { kind: "file".into(), id: id.into() };
        let mut list = vec![r("a"), r("b"), r("c")];
        forget(&mut list, &r("b"));
        forget(&mut list, &r("zzz"));
        assert_eq!(list, [r("a"), r("c")]);
    }

    #[test]
    fn recent_has_each_thing_once_newest_first() {
        let r = |id: &str| Recent { kind: "app".into(), id: id.into() };
        let mut list = Vec::new();
        for id in ["a", "b", "c", "a"] {
            remember(&mut list, r(id));
        }
        assert_eq!(list, [r("a"), r("c"), r("b")]);
        for n in 0..20 {
            remember(&mut list, r(&format!("x{n}")));
        }
        assert_eq!(list.len(), MOST_RECENT);
    }
}
