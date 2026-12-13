//! Date sums for the calendar (Gregorian, pure), and the names and first
//! weekday of the user's own region.

use crate::i18n::{tr, trf};

/// Cells in the month grid: six weeks always hold a month.
pub const CELLS: usize = 42;
/// Far fewer years than chrono knows will do.
const YEARS: std::ops::RangeInclusive<i32> = 1700..=2500;

#[derive(Clone, Copy, PartialEq, Eq, Debug, PartialOrd, Ord)]
pub struct Day {
    pub year: i32,
    /// 1..=12
    pub month: u8,
    pub day: u8,
}

impl Day {
    pub fn today() -> Day {
        Day::of_local(chrono::Local::now())
    }

    /// The local day of a moment.
    pub fn of_local(t: chrono::DateTime<chrono::Local>) -> Day {
        use chrono::Datelike;
        Day { year: t.year(), month: t.month() as u8, day: t.day() as u8 }
    }

    /// The local day of a file's time (100 ns since 1601, UTC), as Windows
    /// writes it; kept so calendar feeds that carry such stamps still read.
    pub fn of_file_time(t: u64) -> Option<Day> {
        use chrono::TimeZone;
        const SINCE_1970: u64 = 116_444_736_000_000_000;
        let secs = i64::try_from(t.checked_sub(SINCE_1970)? / 10_000_000).ok()?;
        chrono::Local.timestamp_opt(secs, 0).single().map(Day::of_local)
    }

    /// Days since 1 January 1970.
    pub fn number(self) -> i64 {
        // Years counted from March put the leap day last.
        let y = i64::from(self.year) - i64::from(self.month <= 2);
        let era = y.div_euclid(400);
        let yoe = y.rem_euclid(400);
        let m = (i64::from(self.month) + 9) % 12;
        let doy = (153 * m + 2) / 5 + i64::from(self.day) - 1;
        era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468
    }

    pub fn from_number(n: i64) -> Day {
        let z = n + 719_468;
        let era = z.div_euclid(146_097);
        let doe = z.rem_euclid(146_097);
        let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
        let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
        let mp = (5 * doy + 2) / 153;
        let month = if mp < 10 { mp + 3 } else { mp - 9 };
        Day { year: (yoe + era * 400 + i64::from(month <= 2)) as i32, month: month as u8, day: (doy - (153 * mp + 2) / 5 + 1) as u8 }
    }

    /// 0 = Monday .. 6 = Sunday.
    pub fn weekday(self) -> u8 {
        (self.number() + 3).rem_euclid(7) as u8
    }

    /// The ISO week number (1..=53): the week of this week's Thursday.
    pub fn week(self) -> u8 {
        let thursday = self.number() - i64::from(self.weekday()) + 3;
        let first = Day { year: Day::from_number(thursday).year, month: 1, day: 1 };
        ((thursday - first.number()) / 7 + 1) as u8
    }

    /// In the user's language, by a date picture as Windows writes them
    /// (`dddd`, `MMMM yyyy`), which the Settings and the tabs already use.
    pub fn text(self, picture: &str) -> String {
        let Some(date) = chrono::NaiveDate::from_ymd_opt(self.year, self.month.into(), self.day.into()) else { return String::new() };
        date.format_localized(&strftime(picture), crate::i18n::chrono_locale()).to_string()
    }
}

/// A Windows date picture (`dddd d MMM`) as a strftime format. Text in
/// single quotes stays as it is.
pub fn strftime(picture: &str) -> String {
    let mut out = String::new();
    let chars: Vec<char> = picture.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        let run = chars[i..].iter().take_while(|x| **x == c).count();
        match c {
            'd' | 'M' | 'y' => {
                out.push_str(match (c, run) {
                    ('d', 1) => "%-d",
                    ('d', 2) => "%d",
                    ('d', 3) => "%a",
                    ('d', _) => "%A",
                    ('M', 1) => "%-m",
                    ('M', 2) => "%m",
                    ('M', 3) => "%b",
                    ('M', _) => "%B",
                    ('y', 1 | 2) => "%y",
                    _ => "%Y",
                });
                i += run;
            }
            '\'' => {
                i += 1;
                while i < chars.len() && chars[i] != '\'' {
                    if chars[i] == '%' {
                        out.push('%');
                    }
                    out.push(chars[i]);
                    i += 1;
                }
                i += 1;
            }
            '%' => {
                out.push_str("%%");
                i += 1;
            }
            _ => {
                out.push(c);
                i += 1;
            }
        }
    }
    out
}

/// A month on show.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Month {
    pub year: i32,
    pub month: u8,
}

impl Month {
    pub fn of(d: Day) -> Month {
        Month { year: d.year, month: d.month }
    }

    /// `by` months later (earlier when negative), within sensible years.
    pub fn moved(self, by: i32) -> Month {
        let n = self.year * 12 + i32::from(self.month) - 1 + by;
        let to = Month { year: n.div_euclid(12), month: n.rem_euclid(12) as u8 + 1 };
        if YEARS.contains(&to.year) { to } else { self }
    }

    pub fn first(self) -> Day {
        Day { year: self.year, month: self.month, day: 1 }
    }

    /// Six weeks around the month, from its first week's first day;
    /// `week_starts` is 0 for Monday .. 6 for Sunday.
    pub fn grid(self, week_starts: u8) -> [Day; CELLS] {
        let first = self.first();
        let lead = (first.weekday() + 7 - week_starts % 7) % 7;
        let start = first.number() - i64::from(lead);
        std::array::from_fn(|i| Day::from_number(start + i as i64))
    }
}

/// How far `d` is from `today`, in words.
pub fn distance(d: Day, today: Day) -> String {
    match d.number() - today.number() {
        0 => tr("Today").into(),
        1 => tr("Tomorrow").into(),
        -1 => tr("Yesterday").into(),
        n if n > 0 => trf("In {} days", &[&n]),
        n => trf("{} days ago", &[&-n]),
    }
}

/// The user's first day of the week: 0 = Monday .. 6 = Sunday. Linux has no
/// one setting for it, so the region of the time format decides (Sunday in
/// the Americas' and a few Asian regions, Saturday where Arabic is the
/// everyday language of the week, Monday elsewhere), unless
/// `PIXELPERCH_WEEK_START` (0..=6) says otherwise.
pub fn week_start() -> u8 {
    if let Some(d) = std::env::var("PIXELPERCH_WEEK_START").ok().and_then(|v| v.trim().parse::<u8>().ok()).filter(|d| *d < 7) {
        return d;
    }
    let tag = ["LC_ALL", "LC_TIME", "LANG"].iter().find_map(|k| std::env::var(k).ok().filter(|v| !v.is_empty() && v != "C" && v != "POSIX")).unwrap_or_default();
    week_start_of(&tag)
}

/// `week_start` for a locale name like "en_US.UTF-8".
pub fn week_start_of(locale: &str) -> u8 {
    let region = locale.split(['.', '@']).next().unwrap_or("").split(['_', '-']).nth(1).unwrap_or("").to_ascii_uppercase();
    match region.as_str() {
        "US" | "CA" | "MX" | "BR" | "JP" | "IN" | "IL" | "PH" | "ZA" | "KR" | "TW" | "HK" | "SA" | "CO" | "PE" | "VE" | "AR" => 6,
        "EG" | "IQ" | "SY" | "DZ" | "LY" | "JO" | "KW" | "QA" | "BH" | "OM" | "SD" | "AF" | "IR" => 5,
        _ => 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn d(year: i32, month: u8, day: u8) -> Day {
        Day { year, month, day }
    }

    #[test]
    fn days_count_there_and_back_over_centuries() {
        assert_eq!(d(1970, 1, 1).number(), 0);
        assert_eq!(d(2026, 12, 7).number(), 20_794);
        let (from, to) = (d(1799, 12, 25).number(), d(2101, 1, 5).number());
        let mut before = Day::from_number(from - 1);
        for n in from..to {
            let day = Day::from_number(n);
            assert_eq!(day.number(), n);
            assert!(day > before, "{before:?} then {day:?}");
            before = day;
        }
    }

    #[test]
    fn weekdays_and_weeks_match_known_dates() {
        assert_eq!(d(2026, 12, 7).weekday(), 0); // a Monday
        assert_eq!(d(2000, 2, 29).weekday(), 1); // a Tuesday
        assert_eq!(d(2026, 12, 7).week(), 50);
        // The first days of a year can belong to the old year's last week.
        assert_eq!(d(2027, 1, 1).week(), 53);
        assert_eq!(d(2024, 12, 30).week(), 1);
    }

    #[test]
    fn the_grid_holds_the_whole_month_from_the_right_weekday() {
        let dec = Month { year: 2026, month: 12 };
        let monday = dec.grid(0);
        assert_eq!((monday[0], monday[1]), (d(2026, 11, 30), d(2026, 12, 1)));
        assert_eq!(dec.grid(6)[0], d(2026, 11, 29));
        for start in 0..7 {
            for m in 0..240 {
                let month = Month { year: 2020, month: 1 }.moved(m);
                let g = month.grid(start);
                assert_eq!(g[0].weekday(), start);
                assert!(g[..7].contains(&month.first()) && g.contains(&Day::from_number(month.moved(1).first().number() - 1)));
            }
        }
    }

    #[test]
    fn months_roll_over_the_year_and_stop_at_the_ends() {
        assert_eq!(Month { year: 2026, month: 12 }.moved(1), Month { year: 2027, month: 1 });
        assert_eq!(Month { year: 2026, month: 1 }.moved(-1), Month { year: 2025, month: 12 });
        let last = Month { year: 2500, month: 12 };
        assert_eq!(last.moved(1), last);
    }

    #[test]
    fn distances_read_naturally() {
        let t = d(2026, 12, 7);
        assert_eq!(distance(t, t), "Today");
        assert_eq!(distance(d(2026, 12, 8), t), "Tomorrow");
        assert_eq!(distance(d(2026, 12, 6), t), "Yesterday");
        assert_eq!(distance(d(2026, 12, 25), t), "In 18 days");
        assert_eq!(distance(d(2026, 11, 7), t), "30 days ago");
    }

    #[test]
    fn windows_pictures_become_strftime() {
        assert_eq!(strftime("dddd d MMM"), "%A %-d %b");
        assert_eq!(strftime("MMMM yyyy"), "%B %Y");
        assert_eq!(strftime("dd.MM.yy 'at' x"), "%d.%m.%y at x");
        assert_eq!(strftime("100%"), "100%%");
    }

    #[test]
    fn a_day_is_written_in_its_picture() {
        assert_eq!(d(2026, 12, 7).text("dddd d MMM"), "Monday 7 Dec");
        assert_eq!(d(2026, 12, 7).text("MMMM yyyy"), "December 2026");
    }

    #[test]
    fn the_week_starts_by_region() {
        assert_eq!(week_start_of("en_US.UTF-8"), 6);
        assert_eq!(week_start_of("de_DE.UTF-8"), 0);
        assert_eq!(week_start_of("ar_EG.UTF-8"), 5);
        assert_eq!(week_start_of("C"), 0);
    }
}
