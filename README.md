<p align="center">
  <img src="assets/banner.svg" alt="PixelPerch: a Dynamic Island for GNOME" width="560">
</p>

# PixelPerch for Ubuntu

A Dynamic Island for GNOME. A small pill at the top of the screen shows the time and opens on hover into a glass
panel with a calendar, music controls, notes, search, clipboard history, system monitor, widgets, wallpapers, quick
settings, notifications and screen time.

This is a Linux port of [PixelPerch](https://github.com/Rover1218/PixelPerch) by Rover1218, a Windows 11 app. It is an
independent port and shares code with the original only where that code does not depend on Windows.

| | |
|---|---|
| **Target** | Ubuntu 26.04 LTS, GNOME 50, Wayland |
| **Version** | 0.1.0 |
| **License** | MIT (the original's notice is kept in [`LICENSE`](LICENSE)) |

> **Status.** The pill, reminders, calendar, Music, Notes and Search have been used on a real Ubuntu 26.04 session.
> The other pages (Clipboard, System, Widgets, Wallpapers, Controls, Notifications, Screen time) were added later,
> are covered by tests of everything that does not need a running shell, and have had less real-world use. Expect
> rough edges, and please open an issue with the output of
> `journalctl --user -b --no-pager | grep -i -A8 pixelperch`.

## Features

Hover the pill to open it. The tab bar at the top switches pages.

| Page | What it does |
|---|---|
| **Pill** | Shows the time (follows the 12/24 h setting) and springs open on hover. Hides behind fullscreen windows and in the Overview. Opens by itself when a reminder is due. |
| **Calendar** (home) | The day with its reminders on the left, the month on the right with a dot on days that have reminders. Click a day to pick it. Type a reminder in plain words ("call mum 6pm", "dentist tomorrow 9:30", "tea in 5 min"); a line under the entry shows how it was understood. |
| **Music** | Anything that plays through MPRIS (Spotify, browsers, VLC, Rhythmbox, ...): cover, title, artist, previous / play-pause / next, volume, a seek bar you can click or drag, and synced lyrics. The accent colour comes from the cover. |
| **Search** | `Alt+Space` opens it. Finds apps and Settings panels, files and folders in your home folder, and remembers what you opened last. `Enter` opens, `Ctrl+Enter` shows a file in Files. |
| **Notes** | A list of notes and an editor, saved as you type. |
| **Widgets** | Weather (open-meteo.com), free space on your drives, and a timer (5, 15, 25 or 60 minutes). |
| **Wallpapers** | Eight drawn "Calm" scenes, plus sections from wallhaven.cc, Bing and picsum.photos. A **Daily** switch changes the wallpaper once a day. "Yours" restores the wallpaper you had before. |
| **Controls** | Volume, brightness and battery, and tiles for Wi-Fi, Bluetooth, Airplane mode, Energy saver, Night Light, Dark style, Do not disturb, Large text, High contrast, On-screen keyboard and Screen reader. |
| **System** | CPU, RAM, GPU, disk and network cards with a 40-second line, and the apps using the most. An app can be asked to quit (two clicks). |
| **Screen time** | How long each app was in front today or over 7 days, with a bar chart, and how long an app played media in the background. |
| **Clipboard** | Text, links, files and pictures you copied, as cards. Pin, search, filter by kind, pause. |
| **Notifications** | What is waiting in GNOME's message tray, grouped by app. Open, dismiss, clear all, or turn an app's notifications off. |

Details that are easy to miss:

- **Typing.** Typing in the island takes a modal keyboard grab. It is released after `Enter`, `Escape`, a click outside,
  or 20 seconds without a key.
- **Alt+Space.** This is normally GNOME's window menu. While the shortcut is PixelPerch's, the window menu gives that key
  up, and gets it back when the extension is disabled. Change it with the `search-shortcut` setting (below).
- **Clipboard.** On Wayland a program cannot press keys for you: click a card, then paste with `Ctrl+V`. Copies that a
  password manager marks as secret (KeePassXC, Bitwarden) are never read. Use pause for anything else private.
- **Screen time.** Nothing is counted while the screen is locked, in the Overview, or after two minutes without input.
  "Background" means a media player was playing while another window was in front; it needs a player that reports its
  desktop file over MPRIS.
- **Wheel.** On the Controls page the mouse wheel switches the tile pages. On Clipboard and Wallpapers it scrolls sideways.

## Requirements

- Ubuntu 26.04 LTS with GNOME 50 on Wayland (the extension declares `shell-version: 50`)
- Rust 1.85 or newer, to build the daemon (`sudo apt install cargo`, or [rustup](https://rustup.rs))
- `glib-compile-schemas` (package `libglib2.0-bin`, normally installed)
- Optional: `nvidia-smi` for the GPU card on NVIDIA; GNOME System Monitor for the button on the System page

## Install

```
git clone <this repository>
cd pixelperch-linux        # the folder that holds install.sh
./install.sh
```

The installer builds the daemon, installs it to `~/.local/bin`, writes a D-Bus activation file so that the session
starts it on first use, and copies the extension. No root is needed.

GNOME on Wayland only discovers new or changed extension code at login. **Log out and back in**, then:

```
gnome-extensions enable pixelperch@pixelperch.local
gnome-extensions info pixelperch@pixelperch.local | grep State     # should say ACTIVE
```

**Update:** pull, run `./install.sh` again, log out and in.
**Remove:** `./install.sh --uninstall`. Your notes, reminders and other data in `~/.local/share/pixelperch` are kept.

## Settings

Settings live in the extension's GSettings schema. Set them with:

```
gsettings --schemadir ~/.local/share/gnome-shell/extensions/pixelperch@pixelperch.local/schemas \
    set org.gnome.shell.extensions.pixelperch <key> <value>
```

| Key | Default | Meaning |
|---|---|---|
| `search-shortcut` | `['<Alt>space']` | Key that opens Search. `"['<Super>space']"` for another key, `"[]"` for none. |
| `glass-blur` | `true` | Blur what is behind the open island. Turn it off if it looks wrong or costs too much. |
| `lyrics` | `true` | Look up synced lyrics on lrclib.net. |
| `weather` | `true` | Show the weather (open-meteo.com). |
| `weather-city` | `''` | City for the weather. Empty means the city of your time zone. |
| `weather-fahrenheit` | `false` | Show °F. |
| `wallpapers` | `true` | Allow the online wallpaper sections. "Calm" always works. |
| `wallpaper-daily` | `false` | Change the wallpaper once a day. |
| `screen-time` | `true` | Count the time each app is in front. |

`wallpaper-daily-section`, `wallpaper-daily-day`, `wallpaper-original` and `window-menu-backup` are kept by the
extension itself; leave them alone.

## Privacy

Everything is local except the items below, and each of them can be switched off.

| What is sent | To | When | Switch off |
|---|---|---|---|
| Artist, title, album, length of the song playing | lrclib.net | Once per song | `lyrics` |
| The weather city's name, then its coordinates | open-meteo.com | When the Widgets page opens, at most every 15 minutes | `weather` |
| A request for a list of pictures, then the pictures you pick | wallhaven.cc (safe for work only), Bing, picsum.photos | Only for the section on show, once a day | `wallpapers` |
| Cover art given as a web address | The address in the track's metadata | Once per cover | |
| "Search the web for ..." | Google | Only if you pick that row | |

What PixelPerch stores, all under `~/.local/share/pixelperch` unless noted (override the folder with `PIXELPERCH_DATA`):

| File | Holds |
|---|---|
| `reminders.json`, `notes.json` | Your reminders and notes |
| `search.json` | What you opened from Search |
| `clips.json`, `clips/` | Clipboard history (up to 200 unpinned items; the folder is private to you) |
| `screentime.json` | Daily time per app, 35 days (readable by you only) |
| `wallpapers/` | Pictures you picked (the 30 newest) |
| `~/.cache/pixelperch/` | Cover art, lyrics, weather and wallpaper thumbnails |

## How it works

GNOME on Wayland does not let an ordinary window pin itself at the top of the screen, stay above other windows or
replace the panel, so the island has to be drawn by a GNOME Shell extension. Everything that does not depend on the
desktop lives in a Rust core that the extension talks to over D-Bus.

```
core/       Rust library: reminder phrases, reminders, ICS/RRULE parsing, notes, search index, clipboard
            history, system stats, drawn wallpapers, 12 languages, atomic JSON storage
daemon/     pixelperch-daemon: the core on the session bus as org.pixelperch.Core
extension/  GNOME Shell extension (JavaScript): the pill, every page, the clock, announcements
```

The extension also talks directly to the desktop: MPRIS players, NetworkManager, BlueZ, UPower, power-profiles-daemon
and GNOME's own services (for the Controls page), and the shell's message tray (for Notifications).

### D-Bus interface

`org.pixelperch.Core` at `/org/pixelperch/Core`, interface `org.pixelperch.Core1`. The daemon is started by D-Bus on
first use. Try it without the extension:

```
cargo run -p pixelperch-daemon &
busctl --user call org.pixelperch.Core /org/pixelperch/Core org.pixelperch.Core1 ParseReminder sx "call mum in 5 min" 0
```

| Area | Methods |
|---|---|
| General | `Version`, `Language`, `WeekStart` |
| Reminders | `ParseReminder`, `AddReminder`, `RemoveReminder`, `ListReminders`, `NextReminder`; signal `ReminderDue(what, at)` |
| Notes | `ListNotes`, `SaveNotes` |
| Search | `SearchFiles`, `RecentItems`, `AddRecent`, `RemoveRecent`, `ClearRecent` |
| Clipboard | `ClipAdd`, `ClipList`, `ClipPin`, `ClipRemove`, `ClipClear` |
| System | `SystemStats`, `TopApps`, `CloseApp` |
| Wallpapers | `CalmWallpaper` |

`PIXELPERCH_DEBUG=1` makes the daemon log to stderr.

## Development

```
cargo test --workspace            # the core: parsers, calendar, notes, search, clipboard, system stats, wallpapers
cargo build --release -p pixelperch-daemon
```

The tests cover everything that does not need a running shell. The extension itself can only be checked in GNOME:

- Errors: `journalctl --user -b --no-pager | grep -i -A8 pixelperch`, or Looking Glass (`Alt+F2`, `lg`).
- After changing the extension, log out and in (Wayland keeps the old code in memory), or try a nested shell:
  `dbus-run-session -- gnome-shell --devkit --no-x11` (needs Mutter's devkit component).
- A quick syntax check of the extension: `node --check --input-type=module < extension/pixelperch@pixelperch.local/extension.js`

### Troubleshooting

| Symptom | Try |
|---|---|
| `gnome-extensions info` says `ERROR` | Read the log with the command above. The line names the file and the line of the failure. |
| `journalctl -f -g PixelPerch` shows nothing | `-g` is case-sensitive when the pattern has capitals, and the lines are lowercase. Use the command above. |
| The pill is there but the next reminder is empty | Check the daemon: `busctl --user call org.pixelperch.Core /org/pixelperch/Core org.pixelperch.Core1 Version` |
| Notifications page is empty | `journalctl --user -b --no-pager \| grep -i "pixelperch: notifications"` |
| Screen time stays empty | `journalctl --user -b --no-pager \| grep -i "pixelperch: screen time"` |
| The blurred panel has square corners | Set `glass-blur` to `false` and open an issue with a screenshot. |

## Porting notes

- Windows APIs replaced: `GetLocalTime` with `chrono`; Win32 date formatting with `chrono` locales; ICU Windows
  time-zone names (Outlook calendars) with a CLDR table in `calendar/ics.rs`; the Windows locale with
  `LANGUAGE`, `LC_*` and `LANG`.
- The first day of the week has no single Linux setting. It follows the region of the locale;
  `PIXELPERCH_WEEK_START=0..6` overrides it.
- ICS and RRULE parsing is in the core and tested, but no page reads calendar feeds yet.
- Left out on purpose: setup, certificates, self-update, Explorer and taskbar hiding, package identity, the Store build.
- Not ported yet: the dock, and the original's remaining tabs (icons: bot, wrench, archive, settings).

## License

MIT, as the original. See [`LICENSE`](LICENSE).
