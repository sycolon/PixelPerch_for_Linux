//! The Clipboard tab: what was copied, newest first, with pins.
//!
//! The list is plain data here. Text, links and file lists live in the list
//! itself; an image's bytes are a PNG file next to it, named by a hash of its
//! bytes (the list then holds that file's name), and the daemon writes and
//! deletes those files with what this returns.

use serde::{Deserialize, Serialize};

/// Unpinned items kept; older ones go.
pub const MOST: usize = 200;
/// Longest text kept, in bytes (anything longer is not a note-sized copy).
pub const MOST_TEXT: usize = 200_000;
/// Largest image kept, in bytes.
pub const MOST_IMAGE: usize = 8 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Clip {
    pub id: i64,
    /// "text", "link", "image" or "file".
    pub kind: String,
    /// The text; the URIs one per line for "file"; the PNG's file name for "image".
    pub text: String,
    pub at_ms: i64,
    pub pinned: bool,
}

#[derive(Default, Serialize, Deserialize)]
pub struct Clips {
    pub items: Vec<Clip>,
}

/// A short stable name for some bytes (FNV-1a, 64 bit, in hex).
pub fn fingerprint(bytes: &[u8]) -> String {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in bytes {
        h ^= u64::from(*b);
        h = h.wrapping_mul(0x100000001b3);
    }
    format!("{h:016x}")
}

pub fn is_png(bytes: &[u8]) -> bool {
    bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a])
}

impl Clips {
    /// Adds a copy, or brings the same one back to the top (it keeps its pin).
    /// Returns its id and the image files that no longer belong to any item.
    pub fn add(&mut self, kind: &str, text: &str, at_ms: i64) -> (i64, Vec<String>) {
        if let Some(c) = self.items.iter_mut().find(|c| c.kind == kind && c.text == text) {
            c.at_ms = at_ms;
            return (c.id, Vec::new());
        }
        let id = self.items.iter().map(|c| c.id).max().unwrap_or(0) + 1;
        self.items.push(Clip { id, kind: kind.into(), text: text.into(), at_ms, pinned: false });
        (id, self.trim())
    }

    /// Drops the oldest unpinned items beyond `MOST`; returns the image files freed.
    fn trim(&mut self) -> Vec<String> {
        let mut unpinned: Vec<(i64, i64)> = self.items.iter().filter(|c| !c.pinned).map(|c| (c.at_ms, c.id)).collect();
        if unpinned.len() <= MOST {
            return Vec::new();
        }
        unpinned.sort_unstable_by(|a, b| b.cmp(a));
        let drop: Vec<i64> = unpinned[MOST..].iter().map(|(_, id)| *id).collect();
        let gone: Vec<Clip> = self.items.iter().filter(|c| drop.contains(&c.id)).cloned().collect();
        self.items.retain(|c| !drop.contains(&c.id));
        self.freed(gone)
    }

    /// The image files of `gone` that no remaining item still uses.
    fn freed(&self, gone: Vec<Clip>) -> Vec<String> {
        let mut files: Vec<String> = gone.into_iter().filter(|c| c.kind == "image").map(|c| c.text).collect();
        files.sort();
        files.dedup();
        files.retain(|f| !self.items.iter().any(|c| c.kind == "image" && &c.text == f));
        files
    }

    pub fn pin(&mut self, id: i64, pinned: bool) {
        if let Some(c) = self.items.iter_mut().find(|c| c.id == id) {
            c.pinned = pinned;
        }
    }

    pub fn remove(&mut self, id: i64) -> Vec<String> {
        let gone: Vec<Clip> = self.items.iter().filter(|c| c.id == id).cloned().collect();
        self.items.retain(|c| c.id != id);
        self.freed(gone)
    }

    /// Removes everything that is not pinned.
    pub fn clear(&mut self) -> Vec<String> {
        let gone: Vec<Clip> = self.items.iter().filter(|c| !c.pinned).cloned().collect();
        self.items.retain(|c| c.pinned);
        self.freed(gone)
    }

    /// Pinned first, then the rest, each newest first.
    pub fn listed(&self) -> Vec<Clip> {
        let mut v = self.items.clone();
        v.sort_by(|a, b| b.pinned.cmp(&a.pinned).then(b.at_ms.cmp(&a.at_ms)).then(b.id.cmp(&a.id)));
        v
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_same_copy_comes_back_to_the_top_and_keeps_its_pin() {
        let mut c = Clips::default();
        let (a, _) = c.add("text", "milk", 1);
        c.add("text", "bread", 2);
        c.pin(a, true);
        let (again, _) = c.add("text", "milk", 3);
        assert_eq!(again, a);
        assert_eq!(c.items.len(), 2);
        let l = c.listed();
        assert_eq!((l[0].text.as_str(), l[0].pinned, l[0].at_ms), ("milk", true, 3));
        assert_eq!(l[1].text, "bread");
    }

    #[test]
    fn pinned_first_then_newest() {
        let mut c = Clips::default();
        for (i, t) in ["a", "b", "c"].iter().enumerate() {
            c.add("text", t, i as i64);
        }
        let b = c.items.iter().find(|x| x.text == "a").unwrap().id;
        c.pin(b, true);
        let order: Vec<_> = c.listed().into_iter().map(|x| x.text).collect();
        assert_eq!(order, ["a", "c", "b"]);
    }

    #[test]
    fn the_oldest_unpinned_go_when_there_are_too_many_and_their_images_are_freed() {
        let mut c = Clips::default();
        let (keep, _) = c.add("image", "old.png", 0);
        c.pin(keep, true);
        c.add("image", "gone.png", 1);
        let mut freed = Vec::new();
        for i in 0..MOST as i64 {
            freed.extend(c.add("text", &format!("t{i}"), 10 + i).1);
        }
        assert_eq!(c.items.iter().filter(|x| !x.pinned).count(), MOST);
        assert!(c.items.iter().any(|x| x.text == "old.png"));
        assert!(!c.items.iter().any(|x| x.text == "gone.png"));
        assert_eq!(freed, ["gone.png"]);
    }

    #[test]
    fn clear_keeps_pins_and_remove_frees_a_shared_image_only_at_the_end() {
        let mut c = Clips::default();
        let (p, _) = c.add("text", "pinned", 1);
        c.pin(p, true);
        c.add("image", "x.png", 2);
        c.add("file", "file:///a", 3);
        assert_eq!(c.clear(), ["x.png"]);
        assert_eq!(c.items.len(), 1);
        let mut d = Clips::default();
        let (i1, _) = d.add("image", "same.png", 1);
        d.items.push(Clip { id: 99, kind: "image".into(), text: "same.png".into(), at_ms: 2, pinned: false });
        assert!(d.remove(i1).is_empty());
        assert_eq!(d.remove(99), ["same.png"]);
    }

    #[test]
    fn fingerprints_and_png_magic() {
        assert_eq!(fingerprint(b"abc"), fingerprint(b"abc"));
        assert_ne!(fingerprint(b"abc"), fingerprint(b"abd"));
        assert_eq!(fingerprint(b"").len(), 16);
        assert!(is_png(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0]));
        assert!(!is_png(b"GIF89a"));
    }
}
