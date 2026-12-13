//! `pixelperch-daemon`: the logic of PixelPerch on the session bus.
//!
//! Name `org.pixelperch.Core`, path `/org/pixelperch/Core`, interface
//! `org.pixelperch.Core1`. The GNOME Shell extension draws; this keeps and
//! understands: reminders ("call mum 6pm"), notes, the language.
//!
//! Times are "minutes of local time since 1970", as the original counts them;
//! days are days since 1970-01-01.

use std::sync::{Arc, Mutex};

use pixelperch_core::calendar::dates::Day;
use pixelperch_core::calendar::remind::{self, Notifier, Reminders};
use pixelperch_core::calendar::words::{self, Why};
use pixelperch_core::calm;
use pixelperch_core::clips::{self, Clips};
use pixelperch_core::notes::{self, Note};
use pixelperch_core::search::{self, Entry, Recent};
use pixelperch_core::sysinfo::Sampler;
use pixelperch_core::{i18n, kept, log, paths};
use zbus::blocking::connection::Builder;
use zbus::object_server::SignalEmitter;

const NAME: &str = "org.pixelperch.Core";
const PATH: &str = "/org/pixelperch/Core";
const IFACE: &str = "org.pixelperch.Core1";

struct State {
    reminders: Reminders,
    notes: Vec<Note>,
    recent: Vec<Recent>,
    clips: Clips,
    /// The names of the home folder, looked through while you type.
    files: Arc<Vec<Entry>>,
}

struct Core {
    state: Arc<Mutex<State>>,
    sampler: Mutex<Sampler>,
}

fn lock(s: &Mutex<State>) -> std::sync::MutexGuard<'_, State> {
    // A panic elsewhere must not take the reminders down with it.
    s.lock().unwrap_or_else(|e| e.into_inner())
}

#[zbus::interface(name = "org.pixelperch.Core1")]
impl Core {
    /// The daemon's version.
    fn version(&self) -> String {
        env!("CARGO_PKG_VERSION").into()
    }

    /// The language code the daemon shows (`en`, `de`, `pt-BR`...).
    fn language(&self) -> String {
        i18n::current().code().into()
    }

    /// "call mum 6pm" into what and when. `picked_day` is the day on show in
    /// the calendar (days since 1970), 0 for today. Returns
    /// (ok, what | "no_time" | "past", at, when_text).
    fn parse_reminder(&self, text: &str, picked_day: i64) -> (bool, String, i64, String) {
        let now = remind::now();
        let picked = if picked_day > 0 { Day::from_number(picked_day) } else { Day::from_number(now.div_euclid(words::DAY_MIN)) };
        match words::read(text, picked, now) {
            Ok((what, at)) => {
                let when = remind::when_text(at, now);
                (true, what, at, when)
            }
            Err(Why::NoTime) => (false, "no_time".into(), 0, String::new()),
            Err(Why::Past) => (false, "past".into(), 0, String::new()),
        }
    }

    /// The user's first day of the week: 0 = Monday .. 6 = Sunday.
    fn week_start(&self) -> u8 {
        pixelperch_core::calendar::dates::week_start()
    }

    /// False when there are too many reminders already.
    fn add_reminder(&self, what: &str, at: i64) -> bool {
        lock(&self.state).reminders.add(what, at)
    }

    fn remove_reminder(&self, at: i64, what: &str) {
        lock(&self.state).reminders.remove(at, what);
    }

    /// All reminders, the first one first: (what, at, said, seen).
    fn list_reminders(&self) -> Vec<(String, i64, bool, bool)> {
        lock(&self.state).reminders.all().iter().map(|r| (r.what.clone(), r.at, r.said, r.seen)).collect()
    }

    /// The next reminder to come: (exists, what, at, when_text).
    fn next_reminder(&self) -> (bool, String, i64, String) {
        let s = lock(&self.state);
        match s.reminders.next().next() {
            Some(r) => (true, r.what.clone(), r.at, remind::when_text(r.at, remind::now())),
            None => (false, String::new(), 0, String::new()),
        }
    }

    /// The notes, the last written first: (text, at_ms).
    fn list_notes(&self) -> Vec<(String, i64)> {
        notes::tidied(&lock(&self.state).notes).into_iter().map(|n| (n.text, n.at_ms)).collect()
    }

    /// Replaces the notes (blank ones are dropped, at most `notes::MOST` kept).
    fn save_notes(&self, list: Vec<(String, i64)>) -> bool {
        let mut s = lock(&self.state);
        let mut all: Vec<Note> = list.into_iter().map(|(text, at_ms)| Note { text, at_ms }).collect();
        all = notes::tidied(&all);
        all.truncate(notes::MOST);
        let ok = kept::save(&paths::data_dir().join("notes.json"), &all).is_ok();
        s.notes = all;
        ok
    }

    /// Files and folders of the home folder whose names have all the words of
    /// `query`, best first: (name, path, is_folder).
    fn search_files(&self, query: &str, max: u32) -> Vec<(String, String, bool)> {
        // Searched outside the lock: the index is shared, never changed in place.
        let files = lock(&self.state).files.clone();
        search::search(&files, query, max.min(50) as usize)
            .into_iter()
            .map(|e| (e.name(), e.path.to_string_lossy().into_owned(), e.dir))
            .collect()
    }

    /// What was opened from the search last, newest first: (kind, id), where
    /// kind is "app", "file" or "web".
    fn recent_items(&self) -> Vec<(String, String)> {
        lock(&self.state).recent.iter().map(|r| (r.kind.clone(), r.id.clone())).collect()
    }

    fn add_recent(&self, kind: &str, id: &str) {
        let mut s = lock(&self.state);
        search::remember(&mut s.recent, Recent { kind: kind.into(), id: id.into() });
        let _ = kept::save(&paths::data_dir().join("search.json"), &s.recent);
    }

    /// The x on a recent item: forgets it.
    fn remove_recent(&self, kind: &str, id: &str) {
        let mut s = lock(&self.state);
        search::forget(&mut s.recent, &Recent { kind: kind.into(), id: id.into() });
        let _ = kept::save(&paths::data_dir().join("search.json"), &s.recent);
    }

    /// "Clear": forgets all recent items.
    fn clear_recent(&self) {
        let mut s = lock(&self.state);
        s.recent.clear();
        let _ = kept::save(&paths::data_dir().join("search.json"), &s.recent);
    }

    /// The load of the machine now (rates since the last call, so ask about once a
    /// second): (cpu %, ram %, ram used B, ram total B, has_gpu, gpu %, gpu °C or -1,
    /// disk B/s, net B/s).
    fn system_stats(&self) -> (f64, f64, u64, u64, bool, f64, f64, f64, f64) {
        let s = self.sampler.lock().unwrap_or_else(|e| e.into_inner()).stats();
        let (has, busy, temp) = match s.gpu {
            Some((busy, temp)) => (true, busy, temp.unwrap_or(-1.0)),
            None => (false, 0.0, -1.0),
        };
        (s.cpu, s.ram, s.ram_used, s.ram_total, has, busy, temp, s.disk_bps, s.net_bps)
    }

    /// The apps using most, by "cpu" or "memory": (key, cpu % of the machine, bytes, processes).
    /// The key is the app's id as systemd knows it (`org.gnome.Nautilus`, `snap.brave.brave`).
    fn top_apps(&self, sort: &str, limit: u32) -> Vec<(String, f64, u64, u32)> {
        let mut apps = self.sampler.lock().unwrap_or_else(|e| e.into_inner()).apps();
        if sort == "memory" {
            apps.sort_by(|a, b| b.mem.cmp(&a.mem).then(a.key.cmp(&b.key)));
        } else {
            apps.sort_by(|a, b| b.cpu.total_cmp(&a.cpu).then(b.mem.cmp(&a.mem)).then(a.key.cmp(&b.key)));
        }
        apps.truncate(limit.min(100) as usize);
        apps.into_iter().map(|a| (a.key, a.cpu, a.mem, a.procs)).collect()
    }

    /// Asks all processes of an app (a `key` from `top_apps`) to end. Returns how many were asked.
    fn close_app(&self, key: &str) -> u32 {
        self.sampler.lock().unwrap_or_else(|e| e.into_inner()).close_app(key) as u32
    }

    /// A copy for the clipboard history. `kind` is "text", "link", "file" (`text`
    /// holds the URIs, one per line) or "image" (`image` holds the PNG; `text` is
    /// ignored). Returns the item's id, or 0 when it was not kept (too big, empty,
    /// not a PNG).
    fn clip_add(&self, kind: &str, text: &str, image: Vec<u8>) -> i64 {
        let now = now_ms();
        let (stored, kind) = match kind {
            "image" => {
                if image.is_empty() || image.len() > clips::MOST_IMAGE || !clips::is_png(&image) {
                    return 0;
                }
                let name = format!("{}.png", clips::fingerprint(&image));
                let dir = clips_dir();
                let file = dir.join(&name);
                if !file.exists() {
                    if std::fs::create_dir_all(&dir).is_err() {
                        return 0;
                    }
                    // Copies can hold anything; the pictures are for this user only.
                    let _ = std::fs::set_permissions(&dir, std::os::unix::fs::PermissionsExt::from_mode(0o700));
                    if kept::write(&file, image).is_err() {
                        return 0;
                    }
                }
                (name, "image")
            }
            "text" | "link" | "file" if !text.trim().is_empty() && text.len() <= clips::MOST_TEXT => (text.to_string(), if kind == "link" { "link" } else if kind == "file" { "file" } else { "text" }),
            _ => return 0,
        };
        let mut s = lock(&self.state);
        let (id, freed) = s.clips.add(kind, &stored, now);
        save_clips(&s.clips, freed);
        id
    }

    /// The history, pinned first then newest first: (id, kind, text, at_ms, pinned).
    /// For an image `text` is the path of its PNG file.
    fn clip_list(&self) -> Vec<(i64, String, String, i64, bool)> {
        let dir = clips_dir();
        lock(&self.state)
            .clips
            .listed()
            .into_iter()
            .map(|c| {
                let text = if c.kind == "image" { dir.join(&c.text).to_string_lossy().into_owned() } else { c.text };
                (c.id, c.kind, text, c.at_ms, c.pinned)
            })
            .collect()
    }

    fn clip_pin(&self, id: i64, pinned: bool) {
        let mut s = lock(&self.state);
        s.clips.pin(id, pinned);
        save_clips(&s.clips, Vec::new());
    }

    fn clip_remove(&self, id: i64) {
        let mut s = lock(&self.state);
        let freed = s.clips.remove(id);
        save_clips(&s.clips, freed);
    }

    /// The path of one of the drawn "Calm" wallpapers, drawn first if it is not there yet:
    /// the full picture (1920x1080) or, with `thumb`, a small one for the Wallpapers page.
    /// An empty string if it could not be made.
    fn calm_wallpaper(&self, variant: u32, thumb: bool) -> String {
        let variant = variant as usize % calm::COUNT;
        let (dir, w, h) = if thumb {
            (paths::data_dir().join("wallpapers").join("thumbs"), 444, 250)
        } else {
            (paths::data_dir().join("wallpapers"), 1920, 1080)
        };
        let file = dir.join(format!("calm-{variant}.png"));
        if file.exists() {
            return file.to_string_lossy().into_owned();
        }
        let made = calm::png(variant, w, h).and_then(|bytes| {
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            // written under another name first, so a half-written file is never taken for a picture
            let part = dir.join(format!("calm-{variant}.png.part"));
            std::fs::write(&part, bytes).map_err(|e| e.to_string())?;
            std::fs::rename(&part, &file).map_err(|e| e.to_string())
        });
        match made {
            Ok(()) => file.to_string_lossy().into_owned(),
            Err(e) => {
                eprintln!("pixelperch-daemon: wallpaper {variant} not made: {e}");
                String::new()
            }
        }
    }

    /// Removes everything that is not pinned.
    fn clip_clear(&self) {
        let mut s = lock(&self.state);
        let freed = s.clips.clear();
        save_clips(&s.clips, freed);
    }

    /// A reminder's time has come: (what, at).
    #[zbus(signal)]
    async fn reminder_due(emitter: &SignalEmitter<'_>, what: &str, at: i64) -> zbus::Result<()>;
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

fn clips_dir() -> std::path::PathBuf {
    paths::data_dir().join("clips")
}

/// Writes the list and deletes the image files nothing uses any more.
fn save_clips(clips: &Clips, freed: Vec<String>) {
    let _ = kept::save(&paths::data_dir().join("clips.json"), clips);
    for name in freed {
        // Only plain file names we made ourselves ("<hex>.png"), never a path.
        if !name.contains('/') && name.ends_with(".png") {
            let _ = std::fs::remove_file(clips_dir().join(name));
        }
    }
}

fn main() -> zbus::Result<()> {
    i18n::apply(i18n::SYSTEM);
    let data = paths::data_dir();
    log::debug(&format!("data folder: {}", data.display()));

    // The state exists before the bus does: D-Bus activation delivers the call
    // that started us the moment the name is ours, so the object must already
    // be served by then, or that first call is never answered.
    let notes_file = data.join("notes.json");
    let state = Arc::new(Mutex::new(State {
        reminders: Reminders::default(),
        notes: notes::tidied(&kept::load::<Vec<Note>>(&notes_file)),
        recent: kept::load::<Vec<Recent>>(&data.join("search.json")),
        clips: kept::load::<Clips>(&data.join("clips.json")),
        files: Arc::new(Vec::new()),
    }));

    let conn = Builder::session()?.serve_at(PATH, Core { state: state.clone(), sampler: Mutex::new(Sampler::default()) })?.name(NAME)?.build()?;

    // A reminder's time has come: say so on the bus. The reminders wait on a
    // thread of their own and the notifier locks the state, so they are loaded
    // last, once the connection they signal through exists.
    let notify: Notifier = {
        let (state, conn) = (state.clone(), conn.clone());
        Arc::new(move || {
            let due = lock(&state).reminders.take_due(remind::now());
            for r in due {
                if let Err(e) = conn.emit_signal(None::<&str>, PATH, IFACE, "ReminderDue", &(r.what.as_str(), r.at)) {
                    log::debug(&format!("ReminderDue not sent: {e}"));
                }
            }
        })
    };
    // Loaded outside the lock: `load` may start its waiting thread, which locks.
    let reminders = Reminders::load(data.join("reminders.json"), Some(notify));
    lock(&state).reminders = reminders;

    // The file index is made in the background and made again now and then, so
    // the first calls after login are not held up by a walk through the home folder.
    if let Some(home) = std::env::var_os("HOME").map(std::path::PathBuf::from) {
        let state = state.clone();
        std::thread::spawn(move || loop {
            let index = Arc::new(search::build_index(&home));
            log::debug(&format!("file index: {} names", index.len()));
            lock(&state).files = index;
            std::thread::sleep(std::time::Duration::from_secs(300));
        });
    }

    eprintln!("pixelperch-daemon {} on the session bus as {NAME}", env!("CARGO_PKG_VERSION"));
    loop {
        std::thread::park();
    }
}
