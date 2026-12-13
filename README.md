# PixelPerch for Ubuntu (GNOME on Wayland)

A Linux port of [PixelPerch](https://github.com/Rover1218/PixelPerch), the Dynamic Island for Windows 11.
Target: **Ubuntu 26.04 LTS, GNOME 50, Wayland**. **Status: Phase 1.**

## Why two parts

The original is one Windows program: Win32, Direct2D and WinRT end to end. GNOME on Wayland doesn't let an
ordinary window pin itself at the top of the screen, stay above other windows or replace the panel, so the
island has to be drawn by a **GNOME Shell extension**. Everything that doesn't care about the desktop lives in
a Rust core that the extension talks to over D-Bus.

```
core/       Rust library, ported from the original: reminder phrases ("call mum 6pm"), reminders,
            calendar feeds (ICS/RRULE), notes, 12 languages, atomic JSON storage
daemon/     pixelperch-daemon: the core on the session bus as org.pixelperch.Core
extension/  GNOME Shell extension: the pill, its animation, the clock, reminder announcements
```

## What works in Phase 1

- Pill at the top centre showing the time (follows the desktop's 12/24 h setting); opens on hover with a spring
  animation, shows date and next reminder; hides behind fullscreen windows and in the Overview.
- Type a reminder into the open island ("call mum 6pm", "dentist tomorrow 9:30", "tea in 5 min"): a line under the
  entry shows how it was understood, Enter adds it, Escape or a click elsewhere stops. Typing takes a modal keyboard
  grab, which is released again after Enter, Escape, a click outside or 20 s without a key.
- The open island is a glass panel (see-through, with what is behind it blurred). The **Home** page is a calendar: the
  day on the left with its reminders (the x removes one), the month on the right with a dot on days that have reminders.
  Click a day to pick it: what you type in the entry ("call mum 6pm") is then meant for that day. The arrows change the
  month. The blur can be turned off if it looks wrong or costs too much:
  `gsettings --schemadir ~/.local/share/gnome-shell/extensions/pixelperch@pixelperch.local/schemas set org.gnome.shell.extensions.pixelperch glass-blur false`
- Tabs in the open island (icons: music, search, calendar, notes, widgets, wallpapers, controls, system, clipboard): **Home** (date, next reminder, reminder entry), **Music**, **Notes** and **Search**.
- Music: whatever plays on the desktop through MPRIS (Spotify, browsers, VLC, Rhythmbox...). Cover with a badge, title,
  artist, previous / play-pause / next, a volume slider (when the player has one), and a wavy seek bar you can click or drag,
  with elapsed and remaining time. The accent colour (artist, wave, volume, badge) is taken from the cover. The player that
  is playing is shown, else the one that played last.
  Lyrics: synced lyrics are looked up on lrclib.net by artist, title, album and length, once per song, and kept in
  `~/.cache/pixelperch/lyrics`; the current line and the next one show under the bar. Covers given as a web address are
  fetched once into `~/.cache/pixelperch/art`. These two are the only network access of the Linux port. To send nothing
  to lrclib.net: `gsettings --schemadir ~/.local/share/gnome-shell/extensions/pixelperch@pixelperch.local/schemas set org.gnome.shell.extensions.pixelperch lyrics false`
- `pixelperch-daemon`: parse and add reminders, `ReminderDue` signal at the right minute (also for
  reminders missed while it was off), notes, language. Started by D-Bus on first use.
- The ported original tests (48) pass on Linux: `cargo test --workspace`.

- Notes: the list of notes is on the left (named by their first line, newest first), the note on the right. **New note**
  starts one; click a note to open it, click the text to write. It is saved as you type (to
  `~/.local/share/pixelperch/notes.json`), and "Saved 2m ago" says when. The bin asks with a second click (it turns red,
  3 seconds) before it deletes the note. Enter writes a new line, Escape stops typing. A note left empty is dropped when
  you leave it; up to 100 notes are kept.
- Search: **Alt+Space** opens the island on the Search tab (press it again, or Escape, to close). It finds apps and
  Settings panels (from the installed desktop files) and files and folders (from a name index of your home folder that the
  daemon keeps up to date every 5 minutes; hidden folders, `node_modules`, `target` and `snap` are not looked into).
  Empty, it shows what you opened last (`search.json`) in two columns: the x forgets one item, **Clear** forgets all;
  Left/Right move between the columns while the field is empty. Up/Down choose, **Enter** opens, **Ctrl+Enter** shows a file in the
  file manager, and the last row, "Search the web for ...", opens Google only if you pick it.
  Alt+Space is normally GNOME's window menu: while the shortcut is PixelPerch's, the window menu gives that key up, and gets
  it back when the extension is disabled. To use another key or none:
  `gsettings --schemadir ~/.local/share/gnome-shell/extensions/pixelperch@pixelperch.local/schemas set org.gnome.shell.extensions.pixelperch search-shortcut "['<Super>space']"`
  (`"[]"` for none; the Search tab can still be clicked).

- Clipboard: everything you copy (text, links, copied files, pictures) is kept as a card, newest first. Click a card to
  put it back on the clipboard (then paste with Ctrl+V; a program cannot press the keys for you on Wayland), the pin keeps
  it and the bin removes it. The chips filter by kind, the field searches text, the pause button stops recording, and the
  bin in the top row clears everything that is not pinned (two clicks). Copies that a password manager marks as secret
  (KeePassXC, Bitwarden...) are never read. The history is plain files: `clips.json` and a `clips/` folder of PNGs in
  `~/.local/share/pixelperch` (the folder is private to you); 200 unpinned items are kept, pictures up to 8 MB.

- Widgets (grid icon, after Notes): three cards.
  - Weather: the city, the temperature with an icon, "feels like", today's range and the next three days. The data is from open-meteo.com (free, no account). With no city set, the city of your time zone is used (Europe/Berlin gives Berlin); the pencil sets another. The city is sent to open-meteo's geocoding service once and its coordinates to the forecast service when the page is opened (at most every 15 minutes); the answer is kept in `~/.cache/pixelperch/weather.json`. Switch it off with the setting `weather`; `weather-fahrenheit` shows °F.
  - Drives: free space and a bar of the used part for `/`, `/home` and drives under `/mnt`, `/media` and `/run/media` (up to four; a volume mounted twice is shown once).
  - Timer: 5, 15, 25 or 60 minutes. While it runs the card shows the countdown and Stop. When it ends the island opens with the news, a notification appears (for when the island is hidden) and the shell's sound plays. The timer lives in the shell; logging out ends it.
- Wallpapers (picture icon, after Widgets): sections as chips, and two rows of pictures that scroll sideways. The first picture is the day's pick ("Today's"), the second tile "Yours" brings back the wallpaper that was set before PixelPerch first changed it. A click sets the wallpaper (light and dark). **Daily** (the switch) makes the day's pick of the section that was showing when it was turned on the wallpaper, once a day (checked a little after login and every half hour); that chip is underlined.
  - **Calm** is drawn by the daemon (eight scenes, no network).
  - The others come from outside: Anime, Ghibli, Nature, Space, City and Minimal from wallhaven.cc (safe-for-work only), Today from Bing's picture of the day, Photos from picsum.photos. Only the section on show is asked for, once a day; small pictures are kept in `~/.cache/pixelperch/wallpapers`, a picture is downloaded in full when it is picked and kept in `~/.local/share/pixelperch/wallpapers` (the 30 newest). Switch the online sections off with the setting `wallpapers`; Calm still works.
- Controls (gear icon, after Wallpapers): volume and brightness sliders, battery, and quick tiles in two pages (the dots on the right, or the mouse wheel).
  - **Volume** follows the default output of the shell's sound control; the circle mutes, and the pill under the slider switches to the next output device.
  - **Brightness** uses GNOME's power service (laptop screens; a desktop monitor has no backlight to set, so the slider is dimmed). The battery line appears only when there is a battery.
  - **Tiles, page one:** Wi-Fi (shows the network's name; the arrow opens Settings), Bluetooth (same), Airplane mode, Accessibility (opens page two), Energy saver (power-profiles-daemon) and Night Light. **Page two:** Dark style, Do not disturb, Large text, High contrast, On-screen keyboard and Screen reader. A tile for hardware or a service that isn't there is dimmed.
  - Nothing is sent anywhere; it all talks to your own desktop (NetworkManager, BlueZ, UPower and GNOME's services over D-Bus, and GNOME settings). The gear opens GNOME Settings.
- System: five cards (CPU, RAM, GPU, disk, network) with a line of the last 40 seconds, and the apps using most, sorted by
  CPU or memory. CPU and memory are shares of the whole machine and private (not shared) memory. The daemon reads `/proc`
  and `/sys` only while the tab is open (once a second). GPU: AMD through sysfs, NVIDIA through `nvidia-smi` (needs the
  NVIDIA driver); otherwise the card says "—". Only apps that a desktop file describes are listed (apps that systemd
  put in an `app-*` or snap scope), so the shell and session services never show and can never be closed from here. The x
  takes two clicks (it turns red; 3 seconds) and then asks every process of that app to end (SIGTERM). The button
  next to the chips opens GNOME System Monitor if it is installed.

Not yet: volume and every other tab, the dock (Phases 2 to 4).

## Install

```
./install.sh            # needs Rust 1.85+
```
GNOME on Wayland only discovers a new extension at login: log out and in, then
`gnome-extensions enable pixelperch@pixelperch.local`. Remove with `./install.sh --uninstall`.

## Try the daemon without the extension

```
cargo run -p pixelperch-daemon &
busctl --user call org.pixelperch.Core /org/pixelperch/Core org.pixelperch.Core1 ParseReminder sx "call mum in 5 min" 0
```
Methods: `Version`, `Language`, `ParseReminder(text, picked_day)`, `AddReminder(what, at)`, `RemoveReminder(at, what)`,
`ListReminders`, `NextReminder`, `ListNotes`, `SaveNotes`; signal `ReminderDue(what, at)`.
Data: `~/.local/share/pixelperch` (override with `PIXELPERCH_DATA`). `PIXELPERCH_DEBUG=1` logs to stderr.

## Testing the extension

The extension was written and syntax-checked without a GNOME session, so **it has not been run yet**. Expect to
fix small things on first load. `journalctl --user -b --no-pager | grep -i -A8 pixelperch` or Looking Glass (Alt+F2, `lg`) shows errors.
For a nested shell, `dbus-run-session -- gnome-shell --devkit --no-x11` is reported to work on 26.04 (it needs
Mutter's devkit component installed).

## Porting notes

- Windows APIs replaced: `GetLocalTime` → chrono; Win32 date formatting → chrono locales; ICU Windows
  time-zone names (Outlook calendars) → a CLDR table in `calendar/ics.rs`; Windows locale → `LANGUAGE`/`LC_*`/`LANG`.
- First day of the week has no single Linux setting; it follows the region of the locale
  (`PIXELPERCH_WEEK_START=0..6` overrides).
- Dropped on purpose: setup, certificates, self-update, Explorer/taskbar hiding, package identity, Store build.
- License: MIT, as the original; its notice is kept in `LICENSE`.

- **Screen time** (clock icon, after System): how long each app was in front. The left side
  has **Today** / **7 days**, the total, and seven bars (click a bar to look at that day);
  the right side lists the apps with a bar for the time in front and, in grey, how long an
  app played media while another window was in front ("+2 h 22 min background"; this needs a
  media player that speaks MPRIS and names its desktop file). The extension counts while you
  work: nothing is counted while the screen is locked, in the Overview, or after two minutes
  without a key or mouse movement. The totals are kept for 35 days in
  `~/.local/share/pixelperch/screentime.json` (readable by you only) and are never sent
  anywhere. The bin (two clicks) deletes them. To stop counting:
  `gsettings --schemadir ~/.local/share/gnome-shell/extensions/pixelperch@pixelperch.local/schemas set org.gnome.shell.extensions.pixelperch screen-time false`
- **Notifications** (bell icon, last in the bar): lists what is waiting in GNOME's message
  tray, grouped by app, newest first, with a count and **Clear all**. Click the text of a
  card to open what it is about, **x** dismisses it, and the crossed bell turns that app's
  notifications off (two clicks within 3 seconds, like Delete in Notes; it sets the same
  switch as GNOME Settings > Notifications, so turn them back on there). Nothing is stored
  by PixelPerch, and nothing leaves the computer. If the page stays empty, look in the log:
  `journalctl --user -b --no-pager | grep -i "pixelperch: notifications"`.
