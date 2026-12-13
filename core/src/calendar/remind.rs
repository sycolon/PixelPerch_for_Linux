//! Reminders: kept in `reminders.json`, said once when their time comes
//! (or as soon as the app runs again after it).

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use super::dates::{Day, distance};
use super::words::DAY_MIN;
use crate::{kept, log};

pub const MOST: usize = 200;

/// Called when a reminder's time has come (from a worker thread); the daemon
/// uses it to send the D-Bus signal `ReminderDue`.
pub type Notifier = Arc<dyn Fn() + Send + Sync>;

/// Those that were said stay in the calendar this long.
const KEEP: i64 = 7 * DAY_MIN;
/// The clock is looked at at least this often: the PC may have slept, or the
/// clock been set.
const LOOK: Duration = Duration::from_secs(20);

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Reminder {
    pub what: String,
    /// Minutes of local time since 1970.
    pub at: i64,
    /// The island has said it, and the user has seen the Calendar tab since.
    #[serde(default)]
    pub said: bool,
    #[serde(default)]
    pub seen: bool,
}

impl Reminder {
    pub fn day(&self) -> Day {
        Day::from_number(self.at.div_euclid(DAY_MIN))
    }
}

/// Now, as reminders count.
pub fn now() -> i64 {
    use chrono::Timelike;
    let t = chrono::Local::now();
    Day::of_local(t).number() * DAY_MIN + i64::from(t.hour()) * 60 + i64::from(t.minute())
}

/// Counts changes: a wait begun before the last one is over.
static WAIT: AtomicU64 = AtomicU64::new(0);

#[derive(Default)]
pub struct Reminders {
    list: Vec<Reminder>,
    file: Option<PathBuf>,
    tx: Option<Notifier>,
}

impl Reminders {
    /// Those kept in `file`; the notifier is called when one's time has come.
    pub fn load(file: PathBuf, tx: Option<Notifier>) -> Reminders {
        let r = Reminders { list: without_old(&kept::load::<Vec<Reminder>>(&file), now()), file: Some(file), tx };
        r.wait();
        r
    }

    /// Those of a day, the first one first.
    pub fn on(&self, d: Day) -> Vec<&Reminder> {
        self.list.iter().filter(|r| r.day() == d).collect()
    }

    /// All of them, the first one first.
    pub fn all(&self) -> &[Reminder] {
        &self.list
    }

    /// The next ones to come.
    pub fn next(&self) -> impl Iterator<Item = &Reminder> {
        self.list.iter().filter(|r| !r.said)
    }

    /// Said, but the user may not have been there.
    pub fn unseen(&self) -> bool {
        self.list.iter().any(|r| r.said && !r.seen)
    }

    /// False when there are too many already.
    pub fn add(&mut self, what: &str, at: i64) -> bool {
        if self.list.len() >= MOST {
            return false;
        }
        let new = Reminder { what: what.into(), at, said: false, seen: false };
        let place = self.list.partition_point(|r| r.at <= at);
        self.list.insert(place, new);
        self.changed();
        true
    }

    pub fn remove(&mut self, at: i64, what: &str) {
        if let Some(i) = self.list.iter().position(|r| r.at == at && r.what == what) {
            self.list.remove(i);
            self.changed();
        }
    }

    pub fn see(&mut self) {
        if self.unseen() {
            self.list.iter_mut().filter(|r| r.said).for_each(|r| r.seen = true);
            self.save();
        }
    }

    /// Those whose time has come, each only once.
    pub fn take_due(&mut self, now: i64) -> Vec<Reminder> {
        let due: Vec<Reminder> = self.list.iter().filter(|r| !r.said && r.at <= now).cloned().collect();
        self.list = without_old(&self.list, now);
        if !due.is_empty() {
            self.list.iter_mut().filter(|r| r.at <= now).for_each(|r| r.said = true);
            self.save();
        }
        self.wait();
        due
    }

    fn changed(&self) {
        self.save();
        self.wait();
    }

    fn save(&self) {
        let Some(file) = &self.file else { return };
        if let Err(e) = kept::save(file, &self.list) {
            log::debug(&format!("keeping the reminders failed: {e}"));
        }
    }

    /// Waits for the next one in the background, and only for that.
    fn wait(&self) {
        let run = WAIT.fetch_add(1, Ordering::Relaxed) + 1;
        let (Some(tx), Some(next)) = (self.tx.clone(), self.next().next()) else { return };
        let at = next.at;
        let spawned = std::thread::Builder::new().name("reminder".into()).spawn(move || {
            while WAIT.load(Ordering::Relaxed) == run {
                let left = at - now();
                if left <= 0 {
                    tx();
                    return;
                }
                std::thread::sleep(ms_to_next_minute().min(LOOK));
            }
        });
        if let Err(e) = spawned {
            log::debug(&format!("waiting for a reminder failed: {e}"));
        }
    }
}

impl Drop for Reminders {
    fn drop(&mut self) {
        if self.tx.is_some() {
            WAIT.fetch_add(1, Ordering::Relaxed);
        }
    }
}

fn without_old(list: &[Reminder], now: i64) -> Vec<Reminder> {
    let mut out: Vec<Reminder> = list.iter().filter(|r| !r.said || r.at > now - KEEP).cloned().collect();
    out.sort_by_key(|r| r.at);
    out
}

/// How long until the minute on the wall clock changes.
fn ms_to_next_minute() -> Duration {
    use chrono::Timelike;
    let t = chrono::Local::now();
    let into = u64::from(t.second()) * 1000 + u64::from(t.timestamp_subsec_millis().min(999));
    Duration::from_millis(60_000 - into.min(59_999))
}

/// A time of day, "18:00" (24 hours, as most of the desktops this runs on show it).
pub fn time_of(minute: u16) -> String {
    format!("{:02}:{:02}", minute / 60 % 24, minute % 60)
}

/// "Today, 18:00", "Friday 11 Dec, 18:00".
pub fn when_text(at: i64, now: i64) -> String {
    let (d, today) = (Day::from_number(at.div_euclid(DAY_MIN)), Day::from_number(now.div_euclid(DAY_MIN)));
    let day = match d.number() - today.number() {
        -1..=1 => distance(d, today),
        _ => d.text("dddd d MMM"),
    };
    format!("{day}, {}", time_of(at.rem_euclid(DAY_MIN) as u16))
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 20_794 * DAY_MIN + 14 * 60;

    fn what(list: &[Reminder]) -> Vec<&str> {
        list.iter().map(|r| r.what.as_str()).collect()
    }

    #[test]
    fn each_is_said_once_even_after_the_app_was_off() {
        let file = kept::test_file("remind-once");
        let mut r = Reminders::load(file.clone(), None);
        r.add("late", NOW + 90);
        r.add("soon", NOW + 10);
        r.add("same", NOW + 10);
        assert_eq!(what(&r.list), ["soon", "same", "late"]);
        assert!(r.take_due(NOW + 9).is_empty() && !r.unseen());
        drop(r);
        let mut r = Reminders::load(file.clone(), None);
        assert_eq!(what(&r.take_due(NOW + 60)), ["soon", "same"]);
        assert!(r.take_due(NOW + 60).is_empty() && r.unseen());
        r.see();
        assert!(!r.unseen());
        assert_eq!(r.next().map(|r| r.what.as_str()).collect::<Vec<_>>(), ["late"]);
        std::fs::remove_file(file).unwrap();
    }

    #[test]
    fn those_said_go_after_a_week_the_others_never() {
        let old = Reminder { what: "old".into(), at: NOW - KEEP - 1, said: true, seen: true };
        let missed = Reminder { said: false, what: "missed".into(), ..old.clone() };
        let last = Reminder { at: NOW - KEEP + 1, what: "last".into(), ..old.clone() };
        assert_eq!(what(&without_old(&[last, old, missed], NOW)), ["missed", "last"]);
    }

    #[test]
    fn days_have_their_own() {
        let mut r = Reminders::default();
        r.add("a", NOW + DAY_MIN);
        r.add("b", NOW + 5);
        assert_eq!(r.on(Day::from_number(20_795)).iter().map(|r| r.what.as_str()).collect::<Vec<_>>(), ["a"]);
        r.remove(NOW + DAY_MIN, "a");
        r.remove(NOW + DAY_MIN, "b");
        assert_eq!(what(&r.list), ["b"]);
    }

    #[test]
    fn near_days_are_called_so() {
        assert!(when_text(NOW + 60, NOW).starts_with("Today, "));
        assert!(when_text(NOW + DAY_MIN, NOW).starts_with("Tomorrow, "));
        assert!(when_text(NOW - DAY_MIN, NOW).starts_with("Yesterday, "));
        assert!(when_text(NOW + 4 * DAY_MIN, NOW).contains("11"));
    }
}
