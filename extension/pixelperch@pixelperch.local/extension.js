// PixelPerch for GNOME Shell 50: the island.
//
// A black pill hangs from the top edge of the primary monitor and shows the
// time. Point at it and it opens (date, next reminder); a reminder whose time
// has come opens it by itself. Everything the pill *knows* comes from
// pixelperch-daemon over D-Bus (org.pixelperch.Core): this file only draws.
//
// Wayland note: an ordinary window cannot pin itself above the others or sit at
// a screen edge on GNOME, but shell chrome can. That is why this is an extension.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GioUnix from 'gi://GioUnix';
import GdkPixbuf from 'gi://GdkPixbuf';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Soup from 'gi://Soup?version=3.0';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {Controls} from './controls.js';
import {UsageLog, dayKey as usageDayKey, lastDayKeys, formatDuration, usagePath, saveUsage, saveUsageSync, loadUsage} from './usage.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const BUS_NAME = 'org.pixelperch.Core';
const OBJ_PATH = '/org/pixelperch/Core';
const IFACE = 'org.pixelperch.Core1';

// CSS pixels; multiplied by the theme's scale factor where actors are sized.
const CLOSED = {w: 112, h: 30};
const OPEN = {w: 380, h: 224};
const HOME_SIZE = {w: 540, h: 332};   // the calendar page is wide
const MAX_REMINDER_ROWS = 4;  // reminders listed for the day on show
const BLUR_SIGMA = 24;
const BLUR_BRIGHTNESS = 0.8;
const CLIP_SIZE = {w: 540, h: 312};   // the clipboard page shows a row of cards
const CLIP_READ_MS = 150;     // the clipboard is read this long after it last changed
const CLIP_MAX_IMAGE = 8 * 1024 * 1024;
const CLIP_SHOWN = 60;        // cards drawn at most
const WIDGETS_SIZE = {w: 620, h: 312};   // weather, drives and timer side by side
const WEATHER_FRESH_MS = 15 * 60 * 1000;  // the forecast is asked for again after this long
const DRIVES_SHOWN = 4;
const CONTROLS_SIZE = {w: 640, h: 336};   // volume, brightness and the tiles
const NOTIF_SIZE = {w: 580, h: 336};   // the notifications page: a header and a list of cards
const SCREENTIME_SIZE = {w: 640, h: 336};   // the screen time page: pills, bars and a list of apps
const ST_TICK_S = 10;          // how often the time in front is counted, and the page looked at again
const ST_IDLE_MS = 120000;     // no counting after two minutes without input
const ST_BAR_MAX = 92;         // the height of the tallest bar
const ST_TRACK_W = 150;        // the width of an app's bar
const WALL_SIZE = {w: 640, h: 352};   // the wallpapers page: chips and two rows of pictures
const WALLPAPER_MAX_BYTES = 40 * 1024 * 1024;   // a picture bigger than this is not taken
const WALLPAPERS_KEPT = 30;   // pictures picked, kept in the data folder
const SYS_SIZE = {w: 540, h: 360};   // the system page: five cards and a list
const SYS_MS = 1000;          // how often the system page asks for new numbers
const SYS_HISTORY = 40;       // samples in a card's line
const SYS_ROWS = 5;           // apps listed
const ROWS_PER_COLUMN = 5;    // the search shows two columns of this many

const OPEN_MS = 300;
const CLOSE_MS = 220;
const CLOSE_DELAY_MS = 350;   // the pointer may leave and come straight back
const ANNOUNCE_MS = 7000;     // how long a due reminder keeps the island open
const PREVIEW_MS = 150;       // typing pauses this long before the text is understood
const NOTICE_MS = 2500;       // how long "Added: ..." stays
const IDLE_MS = 20000;        // typing is given up after this long without a key
const NOTE_IDLE_MS = 60000;   // ...and in a note, which is thought about for longer
const NOTE_SAVE_MS = 800;     // a note is saved this long after the last key
const NOTES_MOST = 100;       // as many as the daemon keeps
const MPRIS_PREFIX = 'org.mpris.MediaPlayer2.';
const MPRIS_PATH = '/org/mpris/MediaPlayer2';
const PLAYER_IFACE = 'org.mpris.MediaPlayer2.Player';
const SEARCH_MS = 80;         // typing pauses this long before the search runs
const MAX_RESULTS = 9;        // results, with "search the web" after them: ten in all
const POSITION_MS = 1000;     // how often the seek bar asks the player where it is

// ---- helpers of the widgets page (plain functions, no shell objects) -------------

const DRIVE_TYPES = new Set(['ext2', 'ext3', 'ext4', 'btrfs', 'xfs', 'f2fs', 'vfat', 'exfat', 'ntfs', 'ntfs3', 'fuseblk', 'zfs', 'bcachefs', 'hfsplus', 'reiserfs', 'jfs']);

/** The drives worth showing from the text of /proc/self/mounts: [{path, dev, name}]. */
function parseMounts(text) {
    const unescape = s => s.replace(/\\([0-7]{3})/g, (_m, o) => String.fromCharCode(parseInt(o, 8)));
    const byDev = new Map();
    for (const line of text.split('\n')) {
        const parts = line.split(' ');
        if (parts.length < 3)
            continue;
        const dev = unescape(parts[0]);
        const path = unescape(parts[1]);
        if (!DRIVE_TYPES.has(parts[2]) || !dev.startsWith('/dev/'))
            continue;
        const shown = path === '/' || path === '/home' || path.startsWith('/mnt/') || path.startsWith('/media/') || path.startsWith('/run/media/');
        if (!shown)
            continue;
        // one volume mounted several times (btrfs subvolumes): the shortest path stands for it
        const had = byDev.get(dev);
        if (!had || path.length < had.path.length)
            byDev.set(dev, {path, dev, name: ''});
    }
    const list = [...byDev.values()];
    for (const d of list) {
        if (d.path === '/')
            d.name = 'System';
        else if (d.path === '/home')
            d.name = 'Home';
        else
            d.name = d.path.split('/').filter(Boolean).pop() ?? d.path;
    }
    list.sort((a, b) => (a.path === '/' ? -1 : b.path === '/' ? 1 : a.path.localeCompare(b.path)));
    return list;
}

/** What a WMO weather code looks like: [icon name, colour class, words]. */
function weatherKind(code, day = true) {
    if (code === 0)
        return [day ? 'weather-clear-symbolic' : 'weather-clear-night-symbolic', day ? 'sun' : 'moon', 'Clear sky'];
    if (code === 1)
        return [day ? 'weather-clear-symbolic' : 'weather-clear-night-symbolic', day ? 'sun' : 'moon', 'Mostly clear'];
    if (code === 2)
        return [day ? 'weather-few-clouds-symbolic' : 'weather-few-clouds-night-symbolic', 'sun', 'Partly cloudy'];
    if (code === 3)
        return ['weather-overcast-symbolic', 'cloud', 'Overcast'];
    if (code === 45 || code === 48)
        return ['weather-fog-symbolic', 'cloud', 'Fog'];
    if (code >= 51 && code <= 57)
        return ['weather-showers-scattered-symbolic', 'rain', 'Drizzle'];
    if (code === 66 || code === 67)
        return ['weather-showers-symbolic', 'rain', 'Freezing rain'];
    if (code >= 61 && code <= 65)
        return ['weather-showers-symbolic', 'rain', 'Rain'];
    if (code >= 80 && code <= 82)
        return ['weather-showers-symbolic', 'rain', 'Rain showers'];
    if (code >= 71 && code <= 77)
        return ['weather-snow-symbolic', 'snow', 'Snow'];
    if (code === 85 || code === 86)
        return ['weather-snow-symbolic', 'snow', 'Snow showers'];
    if (code >= 95 && code <= 99)
        return ['weather-storm-symbolic', 'storm', code === 95 ? 'Thunderstorm' : 'Thunderstorm with hail'];
    return ['weather-overcast-symbolic', 'cloud', 'Weather'];
}

/** The city for the weather when none is set: the last part of the time zone's name. */
function cityFromZone(id) {
    if (!id || !id.includes('/') || id.startsWith('Etc/'))
        return '';
    return id.split('/').pop().replace(/_/g, ' ');
}

/** Seconds as "04:32" or "1:00:00". */
function clockText(seconds) {
    const s = Math.max(0, Math.round(seconds));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const pad = n => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(s % 60)}` : `${pad(m)}:${pad(s % 60)}`;
}

// ---- helpers of the wallpapers page (plain functions) ----------------------------------

const WALLPAPER_SECTIONS = [
    ['calm', 'Calm'], ['anime', 'Anime'], ['ghibli', 'Ghibli'], ['nature', 'Nature'], ['space', 'Space'],
    ['city', 'City'], ['minimal', 'Minimal'], ['today', 'Today'], ['photos', 'Photos'],
];
const CALM_COUNT = 8;                 // as many as the daemon draws
const WALLPAPER_ITEMS = 22;           // pictures in a section, besides "Yours"
const WALLHAVEN_QUERY = {
    anime: {q: '', categories: '010'},
    ghibli: {q: 'studio ghibli', categories: '010'},
    nature: {q: 'nature landscape', categories: '100'},
    space: {q: 'space nebula galaxy', categories: '100'},
    city: {q: 'city skyline', categories: '100'},
    minimal: {q: 'minimal', categories: '100'},
};

/** Days since 1970 by the local calendar: it changes at local midnight. */
function localDay(date = new Date()) {
    return Math.floor((date.getTime() - date.getTimezoneOffset() * 60000) / 86400000);
}

/** "2026-12-13" for the local day. */
function dayKey(date = new Date()) {
    const p = n => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`;
}

/** Where a section's list comes from: [url, parser name], or null for the drawn ones. */
function wallpaperSource(section, day) {
    if (section === 'today')
        return ['https://www.bing.com/HPImageArchive.aspx?format=js&idx=0&n=8&mkt=en-US', 'bing'];
    if (section === 'photos')
        return [`https://picsum.photos/v2/list?page=${(day % 20) + 1}&limit=${WALLPAPER_ITEMS}`, 'picsum'];
    const wh = WALLHAVEN_QUERY[section];
    if (!wh)
        return null;
    // the same list all day: the random order is seeded with the day
    const seed = day.toString(36).padStart(6, '0').slice(-6);
    const q = wh.q === '' ? '' : `q=${encodeURIComponent(wh.q)}&`;
    return [`https://wallhaven.cc/api/v1/search?${q}categories=${wh.categories}&purity=100&atleast=1920x1080&sorting=random&seed=${seed}`, 'wallhaven'];
}

function fileType(url) {
    const ext = (url.split('?')[0].split('.').pop() ?? '').toLowerCase();
    return ['jpg', 'jpeg', 'png', 'webp'].includes(ext) ? ext : 'jpg';
}

/** The list a source answered with, as [{id, thumbUrl, fullUrl, ext}]. */
function parseWallpapers(kind, json) {
    const items = [];
    if (kind === 'wallhaven') {
        for (const d of json?.data ?? []) {
            const thumb = d.thumbs?.large ?? d.thumbs?.small ?? d.thumbs?.original;
            if (typeof d.id === 'string' && /^[a-z0-9]+$/i.test(d.id) && typeof d.path === 'string' && typeof thumb === 'string')
                items.push({id: `wh-${d.id}`, thumbUrl: thumb, fullUrl: d.path, ext: fileType(d.path)});
        }
    } else if (kind === 'bing') {
        for (const d of json?.images ?? []) {
            if (typeof d.urlbase !== 'string' || !d.urlbase.startsWith('/'))
                continue;
            const base = `https://www.bing.com${d.urlbase}`;
            const day = String(d.startdate ?? d.enddate ?? items.length).replace(/[^0-9]/g, '') || String(items.length);
            items.push({id: `bing-${day}`, thumbUrl: `${base}_800x480.jpg`, fullUrl: `${base}_1920x1080.jpg`, ext: 'jpg'});
        }
    } else if (kind === 'picsum') {
        for (const d of Array.isArray(json) ? json : []) {
            if (/^[0-9]+$/.test(String(d.id)))
                items.push({
                    id: `ps-${d.id}`,
                    thumbUrl: `https://picsum.photos/id/${d.id}/444/250.jpg`,
                    fullUrl: `https://picsum.photos/id/${d.id}/1920/1080.jpg`,
                    ext: 'jpg',
                });
        }
    }
    return items.slice(0, WALLPAPER_ITEMS);
}

/** The drawn wallpapers, the day's first. */
function calmItems(day) {
    return Array.from({length: CALM_COUNT}, (_, k) => {
        const variant = (day + k) % CALM_COUNT;
        return {id: `calm-${variant}`, calm: variant, ext: 'png'};
    });
}

/** Tiles in the order they fill the grid (two to a column): the day's pick, then "Yours", then the rest. */
function tileOrder(items, hasYours) {
    if (items.length === 0)
        return hasYours ? [{yours: true}] : [];
    return hasYours ? [items[0], {yours: true}, ...items.slice(1)] : items;
}

// ---- helpers of the notifications page (plain functions) --------------------------------

/** A notification's text without the markup the shell allows in it. */
function plainText(markup) {
    return String(markup ?? '')
        .replace(/<[^>]*>/g, '')
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
        .replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&')
        .replace(/\s+/g, ' ')
        .trim();
}

/** Items [{group, at, ...}] as [{group, items}]: the group with the newest one first, and newest first inside. */
function groupNotifications(items) {
    const groups = new Map();
    for (const item of items) {
        if (!groups.has(item.group))
            groups.set(item.group, []);
        groups.get(item.group).push(item);
    }
    const list = [...groups].map(([group, inside]) => ({group, items: inside.sort((a, b) => b.at - a.at)}));
    list.sort((a, b) => b.items[0].at - a.items[0].at);
    return list;
}

/** The key GNOME keeps an app's notification settings under (lowercase letters, digits, single dashes). */
function canonicalAppId(id) {
    return String(id ?? '').replace(/\.desktop$/, '').toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/--+/g, '-');
}

class Island {
    constructor(ext) {
        this._ext = ext;
        this._ = ext.gettext.bind(ext);
        this._isOpen = false;
        this._announcing = false;
        this._closeTimer = 0;
        this._clockTimer = 0;
        this._announceTimer = 0;
        this._signalSub = 0;
        this._handlers = [];
        this._editing = false;
        this._grab = null;
        this._capturedId = 0;
        this._idleTimer = 0;
        this._previewTimer = 0;
        this._noticeTimer = 0;
        this._parseToken = 0;
        this._parsed = null;
        this._page = 'home';
        this._players = null;     // bus name -> {proxy, id, active}; null before music starts
        this._current = null;     // the player shown
        this._ownerSub = 0;
        this._pollTimer = 0;
        this._artUrl = null;
        this._artToken = 0;
        this._soup = null;
        this._length = 0;         // microseconds
        this._pos = 0;
        this._trackId = null;
        this._editEntry = null;
        this._notes = [];         // {text, at}, newest first, as the daemon keeps them
        this._noteIndex = 0;
        this._notesLoaded = false;
        this._notesLoading = false;
        this._loadingNote = false;
        this._noteSaveTimer = 0;
        this._deleteTimer = 0;
        this._deleteArmed = false;
        this._settings = null;
        this._clips = [];         // {id, kind, text, at, pinned}, as the daemon lists them
        this._clipFilter = 'all';
        this._clipPaused = false;
        this._clipTimer = 0;
        this._clipNoteTimer = 0;
        this._clearTimer = 0;
        this._clearArmed = false;
        this._clipboard = null;
        this._selection = null;
        this._selectionId = 0;
        this._accent = null;      // [r, g, b] taken from the cover, 0..1
        this._vol = 0;
        this._hasVolume = false;
        this._volSent = 0;
        this._dragging = null;    // 'seek' or 'volume' while one is dragged
        this._lyrics = [];        // [{t: ms, text}]
        this._lyricToken = 0;
        this._lyricKey = null;
        this._sysTimer = 0;
        this._sysSort = 'cpu';
        this._appNames = new Map();   // app id -> {name, gicon} or null
        this._closeArmed = null;
        this._closeTimer2 = 0;
        this._widgetsTimer = 0;
        this._bg = null;
        this._ctl = null;         // the controller of the Controls page, made when it is first opened
        this._ctlModel = null;
        this._notifIds = [];       // [object, handler id] of the message tray and its sources
        this._notifWatched = new Set();
        this._notifStarted = false;
        this._notifListen = null;
        this._notifQueued = 0;
        this._notifTimer = 0;
        this._notifArmTimer = 0;
        this._notifArmed = null;
        this._stLog = null;        // UsageLog while screen time is counted
        this._stLoaded = false;
        this._stNoSave = false;
        this._stDirty = false;
        this._stForceSave = false;
        this._stTicks = 0;
        this._stFocus = null;
        this._stSince = 0;
        this._stFocusSignal = 0;
        this._stTracker = null;
        this._stTimer = 0;
        this._stPageTimer = 0;
        this._stArmTimer = 0;
        this._stDesktop = new Map();   // media player bus name -> desktop id or null
        this._dailyRunning = false;
        this._dailyTimer = 0;
        this._dailyStartTimer = 0;
        this._tTimer = 0;
        this._tEnd = 0;           // when the timer ends (monotonic µs); 0 = none running
        this._tMinutes = 0;
        this._weatherCache = null;
        this._weatherBusy = false;
        this._driveToken = 0;
        this._gone = false;           // set when the shell destroys the island (at logout), before its children go
        this._glassTop = undefined;   // the blurred backing: undefined = not made yet, null = none
        this._glassBottom = null;
        this._blurLogged = false;
        this._shortcutBound = false;
        this._apps = null;        // installed apps, read when the search page opens
        this._rows = [];
        this._selected = 0;
        this._searchToken = 0;
        this._searchTimer = 0;
        this._cancellable = new Gio.Cancellable();
    }

    enable() {
        this._desktop = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        this._settings = this._ext.getSettings();
        this._initCalendar();
        this._build();

        this._addChrome();
        this._place(false);

        this._connect(this._actor, 'notify::hover', () => this._onHover());
        this._connect(Main.layoutManager, 'monitors-changed', () => this._place(false));
        this._connect(Main.overview, 'showing', () => this._setShown(false));
        this._connect(Main.overview, 'hidden', () => this._setShown(true));
        this._connect(this._desktop, 'changed::clock-format', () => this._updateTexts());

        // The reminder entry: a click starts typing, Enter adds, Escape or a click elsewhere stops.
        const text = this._entry.clutter_text;
        this._connect(this._entry, 'button-press-event', () => {
            this._beginEdit();
            return Clutter.EVENT_PROPAGATE;
        });
        this._connect(text, 'notify::text', () => this._onTextChanged());
        this._connect(text, 'activate', () => this._submit());
        this._connect(text, 'key-press-event', (_actor, event) => {
            if (event.get_key_symbol() === Clutter.KEY_Escape) {
                this._entry.text = '';
                this._endEdit();
                return Clutter.EVENT_STOP;
            }
            this._armIdle();
            return Clutter.EVENT_PROPAGATE;
        });

        this._tick();
        this._subscribe();
        this._bindShortcut();
        this._connect(this._settings, 'changed::search-shortcut', () => {
            this._unbindShortcut();
            this._bindShortcut();
        });
        this._startMusic();
        this._loadNotes();
        this._startClipboard();
        this._startDaily();
        this._startScreenTime();
        this._connect(this._settings, 'changed::screen-time', () => {
            if (this._screenTimeOn())
                this._startScreenTime();
            else
                this._stopScreenTime(false);
            this._renderScreenTime();
        });
        this._loadWeekStart();     // also wakes the daemon (D-Bus activation)
        this._refreshReminder();
    }

    destroy() {
        this._ctl?.stop();
        this._ctl = null;
        this._stopNotifs();
        this._stopScreenTime(true);
        this._stopClipboard();
        if (this._settings)
            this._unbindShortcut();
        this._endEdit();
        this._flushNotes();
        this._stopMusic();
        this._cancellable.cancel();
        for (const key of ['_closeTimer', '_clockTimer', '_announceTimer', '_idleTimer', '_previewTimer', '_noticeTimer', '_pollTimer', '_deleteTimer', '_searchTimer', '_clipTimer', '_clipNoteTimer', '_clearTimer', '_sysTimer', '_closeTimer2', '_widgetsTimer', '_tTimer', '_dailyTimer', '_dailyStartTimer', '_notifQueued', '_notifTimer', '_notifArmTimer', '_stTimer', '_stPageTimer', '_stArmTimer']) {
            if (this[key]) {
                GLib.source_remove(this[key]);
                this[key] = 0;
            }
        }
        if (this._signalSub) {
            Gio.DBus.session.signal_unsubscribe(this._signalSub);
            this._signalSub = 0;
        }
        for (const [obj, id] of this._handlers)
            obj.disconnect(id);
        this._handlers = [];

        for (const glass of [this._glassTop, this._glassBottom]) {
            if (!glass)
                continue;
            glass.remove_all_transitions();
            Main.layoutManager.removeChrome(glass);
            glass.destroy();
        }
        this._glassTop = undefined;
        this._glassBottom = null;
        if (this._actor) {
            this._actor.remove_all_transitions();
            this._body.remove_all_transitions();
            Main.layoutManager.removeChrome(this._actor);
            this._actor.destroy();
            this._actor = null;
        }
        this._desktop = null;
        this._settings = null;
    }

    // ---- building ---------------------------------------------------------

    _build() {
        this._actor = new St.BoxLayout({
            style_class: 'pixelperch-island',
            orientation: Clutter.Orientation.VERTICAL,
            reactive: true,
            track_hover: true,
            clip_to_allocation: true,
        });
        this._actor.connect('destroy', () => {
            this._gone = true;
        });
        this._time = new St.Label({
            style_class: 'pixelperch-time',
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._body = new St.BoxLayout({
            style_class: 'pixelperch-body',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            opacity: 0,
            visible: false,
        });
        this._buildHomePage();
        this._buildMusicPage();
        this._buildNotesPage();
        this._buildSearchPage();
        this._buildClipPage();
        this._buildSysPage();
        this._buildWidgetsPage();
        this._buildWallpaperPage();
        this._buildControlsPage();
        this._buildNotifPage();
        this._buildScreenTimePage();

        const tab = (icon, page) => {
            const button = new St.Button({
                child: new St.Icon({icon_name: icon, icon_size: 18}),
                style_class: 'pixelperch-tab',
                can_focus: false,
            });
            this._connect(button, 'clicked', () => this._showPage(page));
            return button;
        };
        this._tabMusic = tab('audio-x-generic-symbolic', 'music');
        this._tabSearch = tab('system-search-symbolic', 'search');
        this._tabHome = tab('x-office-calendar-symbolic', 'home');
        this._tabHome.add_style_class_name('active');
        this._tabNotes = tab('document-edit-symbolic', 'notes');
        this._tabWidgets = tab('view-app-grid-symbolic', 'widgets');
        this._tabWall = tab('preferences-desktop-wallpaper-symbolic', 'wallpapers');
        this._tabCtl = tab('emblem-system-symbolic', 'controls');
        this._tabSys = tab('utilities-system-monitor-symbolic', 'sys');
        this._tabClips = tab('edit-paste-symbolic', 'clips');
        this._tabNotif = tab('preferences-system-notifications-symbolic', 'notifications');
        this._tabST = tab('preferences-system-time-symbolic', 'screentime');
        this._tabs = new St.BoxLayout({style_class: 'pixelperch-tabs', x_align: Clutter.ActorAlign.CENTER});
        for (const button of [this._tabMusic, this._tabSearch, this._tabHome, this._tabNotes, this._tabWidgets, this._tabWall, this._tabCtl, this._tabSys, this._tabST, this._tabClips, this._tabNotif])
            this._tabs.add_child(button);

        this._body.add_child(this._tabs);
        this._body.add_child(this._homePage);
        this._body.add_child(this._musicPage);
        this._body.add_child(this._notesPage);
        this._body.add_child(this._searchPage);
        this._body.add_child(this._clipPage);
        this._body.add_child(this._sysPage);
        this._body.add_child(this._widgetsPage);
        this._body.add_child(this._wallPage);
        this._body.add_child(this._ctlPage);
        this._body.add_child(this._notifPage);
        this._body.add_child(this._stPage);
        this._actor.add_child(this._time);
        this._actor.add_child(this._body);
    }

    /**
     * Puts the island above the windows. The options of addTopChrome change
     * between GNOME versions (GNOME 50 rejects `affectsInputRegion`), so the
     * fullscreen option is tried alone first and then none; a failed attempt
     * may already have parented the actor, which is undone before the next.
     */
    _addChrome() {
        const attempts = [{trackFullscreen: true}, {}];
        for (const [i, options] of attempts.entries()) {
            try {
                Main.layoutManager.addTopChrome(this._actor, options);
                return;
            } catch (e) {
                log(`PixelPerch: addTopChrome(${JSON.stringify(options)}) failed: ${e.message}`);
                this._actor.get_parent()?.remove_child(this._actor);
                if (i === attempts.length - 1)
                    throw e;
            }
        }
    }

    _connect(obj, signal, callback) {
        this._handlers.push([obj, obj.connect(signal, callback)]);
    }

    // ---- geometry and animation ------------------------------------------

    _scale() {
        return St.ThemeContext.get_for_stage(global.stage).scale_factor;
    }

    _target(open) {
        const m = Main.layoutManager.primaryMonitor;
        const s = this._scale();
        const size = open ? this._sizeFor(this._page) : CLOSED;
        const w = Math.round(size.w * s);
        const h = Math.round(size.h * s);
        return {x: m.x + Math.round((m.width - w) / 2), y: m.y, width: w, height: h};
    }

    _place(open) {
        const t = this._target(open);
        this._actor.remove_all_transitions();
        this._actor.set_position(t.x, t.y);
        this._actor.set_size(t.width, t.height);
    }

    _animate(open) {
        const t = this._target(open);
        this._actor.ease({
            ...t,
            duration: open ? OPEN_MS : CLOSE_MS,
            // A little overshoot when opening gives the island its spring.
            mode: open ? Clutter.AnimationMode.EASE_OUT_BACK : Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
    }

    // ---- opening and closing ---------------------------------------------

    _onHover() {
        if (this._actor.hover) {
            this._cancelClose();
            this.open();
        } else if (!this._announcing && !this._editing) {
            this._closeSoon();
        }
    }

    open() {
        this._cancelClose();
        if (this._isOpen)
            return;
        this._isOpen = true;
        this._syncPoll();
        if (this._page === 'music')
            this._pollPosition();
        if (!this._announcing)
            this._refreshReminder();
        this._actor.add_style_class_name('open');
        this._setGlass(true);
        this._body.remove_all_transitions();
        this._body.show();
        this._body.ease({opacity: 255, delay: 90, duration: OPEN_MS, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        this._animate(true);
    }

    close() {
        if (!this._isOpen || this._actor.hover || this._editing)
            return;
        this._isOpen = false;
        this._syncPoll();
        this._announcing = false;
        this._reminder.remove_style_class_name('announce');
        this._reminder.hide();
        this._body.remove_all_transitions();
        this._body.ease({
            opacity: 0,
            duration: 120,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                if (!this._isOpen)
                    this._body.hide();
            },
        });
        this._actor.remove_style_class_name('open');
        this._setGlass(false);
        this._animate(false);
    }

    _closeSoon() {
        this._cancelClose();
        this._closeTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, CLOSE_DELAY_MS, () => {
            this._closeTimer = 0;
            this.close();
            return GLib.SOURCE_REMOVE;
        });
    }

    _cancelClose() {
        if (this._closeTimer) {
            GLib.source_remove(this._closeTimer);
            this._closeTimer = 0;
        }
    }

    // ---- the clock --------------------------------------------------------

    _updateTexts() {
        const now = GLib.DateTime.new_now_local();
        const twelve = this._desktop.get_string('clock-format') === '12h';
        this._time.text = now.format(twelve ? '%-I:%M %p' : '%H:%M') ?? '';
        this._renderHeader();
        if (this._noteStatus)
            this._renderNoteStatus();
    }

    /** Updates the texts, then again when the minute changes. */
    _tick() {
        this._updateTexts();
        const now = GLib.DateTime.new_now_local();
        const ms = (60 - now.get_second()) * 1000 - Math.floor(now.get_microsecond() / 1000);
        this._clockTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.max(ms, 250), () => {
            this._clockTimer = 0;
            this._tick();
            return GLib.SOURCE_REMOVE;
        });
    }

    // ---- typing a reminder -------------------------------------------------
    //
    // A shell actor only gets keystrokes while it holds a modal grab, so
    // typing starts with one (Main.pushModal) and every way out gives it back:
    // Escape, Enter, a click elsewhere, or 20 s without a key.

    _beginEdit(entry = this._entry) {
        if (this._editing) {
            this._editEntry = entry;
            entry.clutter_text.grab_key_focus();
            return;
        }
        const grab = Main.pushModal(this._actor, {actionMode: Shell.ActionMode.POPUP});
        if (!grab)
            return;   // something else holds the keyboard
        this._grab = grab;
        this._editing = true;
        this._cancelClose();
        this._editEntry = entry;
        entry.clutter_text.grab_key_focus();
        this._capturedId = global.stage.connect('captured-event', (_stage, event) => {
            const type = event.type();
            if (type === Clutter.EventType.BUTTON_PRESS || type === Clutter.EventType.TOUCH_BEGIN) {
                const source = global.stage.get_event_actor(event);
                if (!source || !this._actor.contains(source))
                    this._endEdit();
            }
            return Clutter.EVENT_PROPAGATE;
        });
        this._armIdle();
    }

    _endEdit() {
        if (!this._editing)
            return;
        this._editing = false;
        this._editEntry = null;
        this._closeCityEdit();
        this._flushNotes();
        if (this._capturedId) {
            global.stage.disconnect(this._capturedId);
            this._capturedId = 0;
        }
        if (this._idleTimer) {
            GLib.source_remove(this._idleTimer);
            this._idleTimer = 0;
        }
        if (this._grab) {
            Main.popModal(this._grab);
            this._grab = null;
        }
        global.stage.set_key_focus(null);
        if (this._actor && !this._actor.hover && !this._announcing)
            this._closeSoon();
    }

    _armIdle() {
        if (this._idleTimer)
            GLib.source_remove(this._idleTimer);
        this._idleTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, this._editEntry === this._noteEntry ? NOTE_IDLE_MS : IDLE_MS, () => {
            this._idleTimer = 0;
            this._endEdit();
            return GLib.SOURCE_REMOVE;
        });
    }

    /** Understands the text a moment after typing stops, and says how. */
    _onTextChanged() {
        if (this._editing)
            this._armIdle();
        if (this._previewTimer) {
            GLib.source_remove(this._previewTimer);
            this._previewTimer = 0;
        }
        const text = this._entry.text.trim();
        this._parseToken++;
        this._parsed = null;
        if (!text) {
            this._preview.text = '';
            return;
        }
        this._previewTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, PREVIEW_MS, () => {
            this._previewTimer = 0;
            this._parse(text, null);
            return GLib.SOURCE_REMOVE;
        });
    }

    /** Asks the daemon what and when `text` means; `then` runs if the answer is still the latest. */
    _parse(text, then) {
        const token = ++this._parseToken;
        Gio.DBus.session.call(
            BUS_NAME, OBJ_PATH, IFACE, 'ParseReminder',
            new GLib.Variant('(sx)', [text, this._selDay === this._todayNum ? 0 : this._selDay]),
            new GLib.VariantType('(bsxs)'),
            Gio.DBusCallFlags.NONE, 2000, this._cancellable,
            (conn, res) => {
                try {
                    const [ok, what, at, when] = conn.call_finish(res).deepUnpack();
                    if (token !== this._parseToken)
                        return;   // typing went on; a newer answer is coming
                    this._parsed = ok ? {what, at, when} : null;
                    if (ok)
                        this._preview.text = `→ ${when}`;
                    else
                        this._preview.text = what === 'past' ? this._('That time has passed') : this._('Add a time, e.g. 6pm');
                    then?.();
                } catch (e) {
                    if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        return;
                    this._preview.text = this._('PixelPerch daemon not running');
                    log(`PixelPerch: ParseReminder failed: ${e.message}`);
                }
            });
    }

    /** Enter: understands the text once more, so a stale preview is never added, then adds it. */
    _submit() {
        const text = this._entry.text.trim();
        if (!text)
            return;
        this._parse(text, () => {
            if (!this._parsed)
                return;   // the preview already says what is missing
            const {what, when} = this._parsed;
            Gio.DBus.session.call(
                BUS_NAME, OBJ_PATH, IFACE, 'AddReminder',
                new GLib.Variant('(sx)', [what, this._parsed.at]),
                new GLib.VariantType('(b)'),
                Gio.DBusCallFlags.NONE, 2000, this._cancellable,
                (conn, res) => {
                    try {
                        const [added] = conn.call_finish(res).deepUnpack();
                        if (added) {
                            this._entry.text = '';
                            this._notice(`${this._('Added')}: ${what} · ${when}`);
                            this._refreshReminder();
                            this._endEdit();
                        } else {
                            this._notice(this._('Too many reminders'));
                        }
                    } catch (e) {
                        if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                            return;
                        log(`PixelPerch: AddReminder failed: ${e.message}`);
                    }
                });
        });
    }

    /** A short message in the line under the entry. */
    _notice(message) {
        this._preview.text = message;
        if (this._noticeTimer)
            GLib.source_remove(this._noticeTimer);
        this._noticeTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, NOTICE_MS, () => {
            this._noticeTimer = 0;
            if (!this._entry.text.trim())
                this._preview.text = '';
            return GLib.SOURCE_REMOVE;
        });
    }

    // ---- pages ----------------------------------------------------------------

    _showPage(name) {
        const was = this._page;
        if (was === 'notes' && name !== 'notes')
            this._leaveNotes();
        if (was === 'search' && name !== 'search')
            this._leaveSearch();
        if (was === 'clips' && name !== 'clips')
            this._leaveClips();
        if (was === 'widgets' && name !== 'widgets')
            this._closeCityEdit();
        this._page = name;
        const pages = [
            ['home', this._homePage, this._tabHome],
            ['music', this._musicPage, this._tabMusic],
            ['notes', this._notesPage, this._tabNotes],
            ['search', this._searchPage, this._tabSearch],
            ['clips', this._clipPage, this._tabClips],
            ['sys', this._sysPage, this._tabSys],
            ['widgets', this._widgetsPage, this._tabWidgets],
            ['wallpapers', this._wallPage, this._tabWall],
            ['controls', this._ctlPage, this._tabCtl],
            ['notifications', this._notifPage, this._tabNotif],
            ['screentime', this._stPage, this._tabST],
        ];
        for (const [id, page, button] of pages) {
            page.visible = id === name;
            if (id === name)
                button.add_style_class_name('active');
            else
                button.remove_style_class_name('active');
        }
        if (name !== 'home')
            this._endEdit();
        if (name === 'music') {
            this._renderMusic();
            this._pollPosition();
        }
        if (name === 'notes') {
            if (this._notesLoaded)
                this._renderNote();
            else
                this._loadNotes();
        }
        if (name === 'search')
            this._enterSearch();
        if (name === 'clips')
            this._enterClips();
        if (name === 'widgets')
            this._enterWidgets();
        if (name === 'wallpapers')
            this._enterWallpapers();
        if (name === 'controls')
            this._enterControls();
        if (name === 'notifications')
            this._enterNotifs();
        if (name === 'screentime')
            this._enterScreenTime();
        if (this._isOpen)
            this._animate(true);   // the pages differ in size
        this._syncPoll();
    }

    // ---- notes -------------------------------------------------------------------
    //
    // The daemon keeps the notes (notes.json, newest first). Here they are a list
    // with one on show, saved as you type. Nothing is ever saved before the list
    // has been read from the daemon, so a daemon that isn't running can't make
    // the stored notes be replaced by an empty list.

    _buildNotesPage() {
        const VERTICAL = Clutter.Orientation.VERTICAL;
        this._notesPage = new St.BoxLayout({
            style_class: 'pixelperch-page pixelperch-notespage',
            x_expand: true,
            visible: false,
        });

        // left: "New note" and the list of notes
        const newNote = new St.Button({
            style_class: 'pixelperch-newnote',
            child: (() => {
                const row = new St.BoxLayout({x_align: Clutter.ActorAlign.START});
                row.add_child(new St.Icon({icon_name: 'list-add-symbolic', icon_size: 16, style_class: 'pixelperch-clipicon', y_align: Clutter.ActorAlign.CENTER}));
                row.add_child(new St.Label({text: this._('New note'), style_class: 'pixelperch-newnote-label', y_align: Clutter.ActorAlign.CENTER}));
                return row;
            })(),
            can_focus: false,
            x_expand: true,
        });
        this._connect(newNote, 'clicked', () => this._newNote());
        this._noteList = new St.BoxLayout({style_class: 'pixelperch-notelist-box', orientation: VERTICAL, x_expand: true});
        const listScroll = new St.ScrollView({
            style_class: 'pixelperch-notelist',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            x_expand: true,
            y_expand: true,
        });
        listScroll.add_child(this._noteList);
        const left = new St.BoxLayout({style_class: 'pixelperch-noteleft', orientation: VERTICAL});
        left.add_child(newNote);
        left.add_child(listScroll);

        // right: the note, and under it when it was saved and the bin
        // St.Entry is one line; made several (Enter writes a new line) and put in a
        // scroll view, so a long note scrolls instead of growing out of the island.
        this._noteEntry = new St.Entry({
            style_class: 'pixelperch-note-entry',
            hint_text: this._('Loading notes…'),
            x_expand: true,
            reactive: false,
        });
        const text = this._noteEntry.clutter_text;
        text.set_single_line_mode(false);
        text.set_line_wrap(true);
        text.set_line_wrap_mode(Pango.WrapMode.WORD_CHAR);
        text.set_activatable(false);
        const box = new St.BoxLayout({orientation: VERTICAL, x_expand: true});
        box.add_child(this._noteEntry);
        this._noteScroll = new St.ScrollView({
            style_class: 'pixelperch-note-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            x_expand: true,
            y_expand: true,
        });
        this._noteScroll.add_child(box);

        this._noteStatus = new St.Label({style_class: 'pixelperch-notestatus', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        this._noteDelete = new St.Button({
            style_class: 'pixelperch-notetrash',
            child: new St.Icon({icon_name: 'user-trash-symbolic', icon_size: 16}),
            can_focus: false,
        });
        this._connect(this._noteDelete, 'clicked', () => this._deleteNote());
        const footer = new St.BoxLayout({style_class: 'pixelperch-notefoot'});
        footer.add_child(this._noteStatus);
        footer.add_child(this._noteDelete);
        const panel = new St.BoxLayout({style_class: 'pixelperch-notepanel', orientation: VERTICAL, x_expand: true});
        panel.add_child(this._noteScroll);
        panel.add_child(footer);

        this._connect(this._noteEntry, 'button-press-event', () => {
            this._beginEdit(this._noteEntry);
            return Clutter.EVENT_PROPAGATE;
        });
        this._connect(text, 'notify::text', () => this._onNoteTextChanged());
        this._connect(text, 'cursor-changed', () => this._followCursor());
        this._connect(text, 'key-press-event', (_actor, event) => {
            if (event.get_key_symbol() === Clutter.KEY_Escape) {
                this._endEdit();
                return Clutter.EVENT_STOP;
            }
            this._armIdle();
            return Clutter.EVENT_PROPAGATE;
        });

        this._notesPage.add_child(left);
        this._notesPage.add_child(panel);
    }

    _blankNote() {
        return {text: '', at: Date.now()};
    }

    _loadNotes() {
        if (this._notesLoading)
            return;
        this._notesLoading = true;
        Gio.DBus.session.call(
            BUS_NAME, OBJ_PATH, IFACE, 'ListNotes',
            null, new GLib.VariantType('(a(sx))'),
            Gio.DBusCallFlags.NONE, 5000, this._cancellable,
            (conn, res) => {
                this._notesLoading = false;
                try {
                    const [list] = conn.call_finish(res).recursiveUnpack();
                    this._notes = list.map(([text, at]) => ({text, at: Number(at)}));
                    if (this._notes.length === 0)
                        this._notes.push(this._blankNote());
                    this._noteIndex = 0;
                    this._notesLoaded = true;
                } catch (e) {
                    if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        return;
                    log(`PixelPerch: notes not loaded: ${e.message}`);
                    if (this._actor)
                        this._noteEntry.hint_text = this._('PixelPerch daemon not running');
                    return;
                }
                this._renderNote();
            });
    }

    _saveNotes() {
        if (!this._notesLoaded)
            return;
        const list = this._notes.map(n => [n.text, n.at]);
        this._noteSaving = (this._noteSaving ?? 0) + 1;
        // Not cancellable: a save that has been asked for is made, even as the extension goes.
        Gio.DBus.session.call(
            BUS_NAME, OBJ_PATH, IFACE, 'SaveNotes',
            new GLib.Variant('(a(sx))', [list]), new GLib.VariantType('(b)'),
            Gio.DBusCallFlags.NONE, 5000, null,
            (conn, res) => {
                this._noteSaving--;
                try {
                    const [saved] = conn.call_finish(res).deepUnpack();
                    if (!saved)
                        log('PixelPerch: the daemon could not write the notes');
                } catch (e) {
                    log(`PixelPerch: notes not saved: ${e.message}`);
                }
                this._renderNoteStatus();
            });
    }

    _scheduleSave() {
        if (this._noteSaveTimer)
            GLib.source_remove(this._noteSaveTimer);
        this._noteSaveTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, NOTE_SAVE_MS, () => {
            this._noteSaveTimer = 0;
            this._saveNotes();
            return GLib.SOURCE_REMOVE;
        });
        this._renderNoteStatus();
    }

    /** Saves at once what is waiting to be saved. */
    _flushNotes() {
        if (!this._noteSaveTimer)
            return;
        GLib.source_remove(this._noteSaveTimer);
        this._noteSaveTimer = 0;
        this._saveNotes();
    }

    _onNoteTextChanged() {
        if (this._loadingNote || !this._notesLoaded)
            return;
        const note = this._notes[this._noteIndex];
        if (!note)
            return;
        note.text = this._noteEntry.text;
        note.at = Date.now();
        if (this._editing)
            this._armIdle();
        this._scheduleSave();
        // the list is only drawn again when what it shows changed, not on every key
        const shown = `${this._noteTitle(note)}\n${note.text.trim() === ''}`;
        if (shown !== this._shownTitle)
            this._renderNoteList();
        this._renderNoteStatus();
    }

    _renderNote() {
        if (!this._actor || this._gone)
            return;
        const note = this._notes[this._noteIndex];
        this._loadingNote = true;
        this._noteEntry.text = note?.text ?? '';
        this._loadingNote = false;
        this._noteEntry.reactive = this._notesLoaded;
        this._noteEntry.hint_text = this._notesLoaded ? this._('Write a note…') : this._('Loading notes…');
        this._disarmDelete();
        this._renderNoteList();
        this._renderNoteStatus();
        const adjustment = this._noteAdjustment();
        if (adjustment)
            adjustment.value = 0;
    }

    /** A note is called by its first line. */
    _noteTitle(note) {
        const line = note.text.split('\n').map(l => l.trim()).find(l => l !== '');
        return line ?? this._('New note');
    }

    _renderNoteList() {
        if (!this._actor || this._gone)
            return;
        const current = this._notes[this._noteIndex];
        this._shownTitle = current ? `${this._noteTitle(current)}\n${current.text.trim() === ''}` : null;
        this._noteList.destroy_all_children();
        this._notes.forEach((note, i) => {
            try {
            const label = new St.Label({text: this._noteTitle(note), y_align: Clutter.ActorAlign.CENTER});
            label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            const row = new St.Button({
                style_class: 'pixelperch-noterow',
                child: label,
                x_expand: true,
                can_focus: false,
                reactive: true,
            });
            if (i === this._noteIndex)
                row.add_style_class_name('active');
            if (note.text.trim() === '')
                row.add_style_class_name('blank');
            row.connect('clicked', () => this._selectNote(i));
            this._noteList.add_child(row);
            } catch (e) {
                log(`PixelPerch: note list row ${i} failed: ${e.message}\n${e.stack}`);
            }
        });
    }

    /** "Saving…", or when the note was last saved. */
    _renderNoteStatus() {
        if (!this._actor || this._gone)
            return;
        const note = this._notes[this._noteIndex];
        if (!this._notesLoaded || !note || (note.text.trim() === '' && !this._noteSaveTimer)) {
            this._noteStatus.text = '';
            return;
        }
        if (this._noteSaveTimer || this._noteSaving) {
            this._noteStatus.text = this._('Saving…');
            return;
        }
        const age = this._age(note.at);
        this._noteStatus.text = age === this._('now') ? this._('Saved now') : `${this._('Saved')} ${age} ${this._('ago')}`;
    }

    /** Picks a note in the list; the note left blank is dropped. */
    _selectNote(index) {
        if (!this._notesLoaded)
            return;
        const target = this._notes[index];
        if (!target)
            return;
        this._flushNotes();
        this._notes = this._notes.filter(n => n === target || n.text.trim() !== '');
        this._noteIndex = this._notes.indexOf(target);
        this._renderNote();
    }

    _newNote() {
        if (!this._notesLoaded)
            return;
        this._flushNotes();
        const current = this._notes[this._noteIndex];
        if (!current || current.text.trim() !== '') {
            if (this._notes.length >= NOTES_MOST)
                return;   // the daemon keeps this many
            this._notes.unshift(this._blankNote());
            this._noteIndex = 0;
        }
        this._renderNote();
        this._beginEdit(this._noteEntry);
    }

    /** Two clicks: the first asks "Sure?", and goes back after three seconds. */
    _deleteNote() {
        if (!this._notesLoaded)
            return;
        if (!this._deleteArmed) {
            this._deleteArmed = true;
            this._noteDelete.add_style_class_name('armed');   // the bin turns red: click again within 3 s
            this._deleteTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 3000, () => {
                this._deleteTimer = 0;
                this._disarmDelete();
                return GLib.SOURCE_REMOVE;
            });
            return;
        }
        this._disarmDelete();
        if (this._noteSaveTimer) {
            GLib.source_remove(this._noteSaveTimer);
            this._noteSaveTimer = 0;
        }
        this._notes.splice(this._noteIndex, 1);
        if (this._notes.length === 0)
            this._notes.push(this._blankNote());
        this._noteIndex = Math.min(this._noteIndex, this._notes.length - 1);
        this._saveNotes();
        this._renderNote();
    }

    _disarmDelete() {
        this._deleteArmed = false;
        if (this._deleteTimer) {
            GLib.source_remove(this._deleteTimer);
            this._deleteTimer = 0;
        }
        this._noteDelete?.remove_style_class_name('armed');
    }

    /** Leaving the tab: what is waiting is saved, and blank notes go. */
    _leaveNotes() {
        this._flushNotes();
        if (!this._notesLoaded)
            return;
        const kept = this._notes.filter(n => n.text.trim() !== '');
        this._notes = kept.length > 0 ? kept : [this._blankNote()];
        this._noteIndex = 0;
        this._disarmDelete();
    }

    _noteAdjustment() {
        const scroll = this._noteScroll;
        try {
            return scroll.vadjustment ?? scroll.vscroll?.adjustment ?? scroll.get_vscroll_bar?.()?.get_adjustment?.() ?? null;
        } catch (e) {
            return null;
        }
    }

    /** Scrolls so that the cursor stays in view while typing (best effort). */
    _followCursor() {
        if (!this._actor || this._gone || this._page !== 'notes')
            return;
        try {
            const adjustment = this._noteAdjustment();
            if (!adjustment)
                return;
            const rect = this._noteEntry.clutter_text.get_cursor_rect();
            const top = rect.get_y();
            const bottom = top + rect.get_height();
            if (top < adjustment.value)
                adjustment.value = top;
            else if (bottom > adjustment.value + adjustment.page_size)
                adjustment.value = bottom - adjustment.page_size;
        } catch (e) {
            // the cursor simply isn't followed
        }
    }

    // ---- the calendar (Home) -----------------------------------------------------
    //
    // A day number is days since 1970-01-01, as in the daemon. The month grid is
    // always six weeks; the first day of the week comes from the daemon (it knows
    // the locale). Days with a reminder carry a dot; a click picks the day, and
    // what is typed in the entry is then meant for that day.

    _buildHomePage() {
        const VERTICAL = Clutter.Orientation.VERTICAL;
        this._homePage = new St.BoxLayout({style_class: 'pixelperch-page pixelperch-home', x_expand: true});

        // left: the day, its reminders, the entry
        const left = new St.BoxLayout({style_class: 'pixelperch-left', orientation: VERTICAL});
        this._dayNum = new St.Label({style_class: 'pixelperch-daynum', y_align: Clutter.ActorAlign.CENTER});
        this._dayName = new St.Label({style_class: 'pixelperch-dayname'});
        this._daySub = new St.Label({style_class: 'pixelperch-daysub'});
        this._dayClock = new St.Label({style_class: 'pixelperch-dayclock'});
        const names = new St.BoxLayout({orientation: VERTICAL, y_align: Clutter.ActorAlign.CENTER});
        names.add_child(this._dayName);
        names.add_child(this._daySub);
        names.add_child(this._dayClock);
        const head = new St.BoxLayout({style_class: 'pixelperch-dayhead'});
        head.add_child(this._dayNum);
        head.add_child(names);
        this._reminder = new St.Label({style_class: 'pixelperch-reminder', visible: false});
        this._remList = new St.BoxLayout({style_class: 'pixelperch-remlist', orientation: VERTICAL, y_expand: true});
        this._entry = new St.Entry({
            style_class: 'pixelperch-entry',
            hint_text: this._('Add: call mum 6pm'),
            can_focus: true,
            x_expand: true,
        });
        this._preview = new St.Label({style_class: 'pixelperch-preview'});
        left.add_child(head);
        left.add_child(this._reminder);
        left.add_child(this._remList);
        left.add_child(this._entry);
        left.add_child(this._preview);

        // right: the month
        const right = new St.BoxLayout({style_class: 'pixelperch-right', orientation: VERTICAL});
        this._monthTitle = new St.Label({style_class: 'pixelperch-month', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        const nav = new St.BoxLayout({style_class: 'pixelperch-monthbar'});
        nav.add_child(this._monthTitle);
        nav.add_child(this._iconButton('go-previous-symbolic', () => this._shiftMonth(-1)));
        nav.add_child(this._iconButton('go-next-symbolic', () => this._shiftMonth(1)));
        this._weekdays = new St.BoxLayout({style_class: 'pixelperch-weekdays'});
        this._grid = new St.BoxLayout({style_class: 'pixelperch-grid', orientation: VERTICAL});
        right.add_child(nav);
        right.add_child(this._weekdays);
        right.add_child(this._grid);

        this._homePage.add_child(left);
        this._homePage.add_child(right);
    }

    _dayNumberOf(dt) {
        return Math.floor(Date.UTC(dt.get_year(), dt.get_month() - 1, dt.get_day_of_month()) / 86400000);
    }

    /** The date of a day number (a UTC date, so only its calendar fields mean anything). */
    _dateOf(n) {
        return GLib.DateTime.new_from_unix_utc(n * 86400);
    }

    _initCalendar() {
        const now = GLib.DateTime.new_now_local();
        this._todayNum = this._dayNumberOf(now);
        this._selDay = this._todayNum;
        this._view = {y: now.get_year(), m: now.get_month()};
        this._weekStart = 0;      // 0 = Monday, as the daemon counts
        this._reminders = [];     // {what, at}
    }

    _goToday(render = true) {
        this._selDay = this._todayNum;
        const d = this._dateOf(this._todayNum);
        this._view = {y: d.get_year(), m: d.get_month()};
        if (render)
            this._renderCalendar();
    }

    _selectDay(n) {
        this._selDay = n;
        const d = this._dateOf(n);
        this._view = {y: d.get_year(), m: d.get_month()};   // a grey day of the next month goes there
        this._renderCalendar();
        if (this._entry.text.trim())
            this._onTextChanged();   // "6pm" now means 6pm on this day
    }

    _shiftMonth(delta) {
        let {y, m} = this._view;
        m += delta;
        if (m < 1) {
            m = 12;
            y--;
        } else if (m > 12) {
            m = 1;
            y++;
        }
        this._view = {y, m};
        this._renderCalendar();
    }

    _clockText(minutesOfDay) {
        const twelve = this._desktop.get_string('clock-format') === '12h';
        return GLib.DateTime.new_utc(2000, 1, 1, Math.floor(minutesOfDay / 60), minutesOfDay % 60, 0)
            .format(twelve ? '%-I:%M %p' : '%H:%M') ?? '';
    }

    /** The day on the left: number, weekday, "Today · W50", the time. */
    _renderHeader() {
        const now = GLib.DateTime.new_now_local();
        const today = this._dayNumberOf(now);
        if (today !== this._todayNum) {   // midnight has passed
            const followed = this._selDay === this._todayNum;
            this._todayNum = today;
            if (followed)
                this._goToday(false);
            this._renderCalendar();
            return;
        }
        const d = this._dateOf(this._selDay);
        const diff = this._selDay - this._todayNum;
        const relative = diff === 0 ? this._('Today') : diff === 1 ? this._('Tomorrow') : diff === -1 ? this._('Yesterday') : (d.format('%-e %B') ?? '');
        const twelve = this._desktop.get_string('clock-format') === '12h';
        this._dayNum.text = `${d.get_day_of_month()}`;
        this._dayName.text = d.format('%A') ?? '';
        this._daySub.text = `${relative} · W${d.get_week_of_year()}`;
        this._dayClock.text = diff === 0 ? (now.format(twelve ? '%-I:%M %p' : '%H:%M') ?? '') : '';
        this._dayClock.visible = diff === 0;
    }

    _renderCalendar() {
        if (!this._actor || this._gone)
            return;
        const VERTICAL = Clutter.Orientation.VERTICAL;
        this._renderHeader();

        const first = GLib.DateTime.new_utc(this._view.y, this._view.m, 1, 0, 0, 0);
        this._monthTitle.text = first.format('%B %Y') ?? '';
        this._weekdays.destroy_all_children();
        const monday = GLib.DateTime.new_utc(2026, 12, 7, 0, 0, 0);
        for (let i = 0; i < 7; i++) {
            this._weekdays.add_child(new St.Label({
                text: monday.add_days(this._weekStart + i).format('%a') ?? '',
                style_class: 'pixelperch-weekday',
            }));
        }

        const firstNum = Math.floor(first.to_unix() / 86400);
        const weekday = (firstNum + 3) % 7;   // Monday = 0; 1970-01-01 was a Thursday
        const start = firstNum - ((weekday - this._weekStart + 7) % 7);
        const withReminder = new Set(this._reminders.map(r => Math.floor(r.at / 1440)));
        this._grid.destroy_all_children();
        for (let row = 0; row < 6; row++) {
            const line = new St.BoxLayout({style_class: 'pixelperch-gridrow'});
            for (let col = 0; col < 7; col++) {
                const n = start + row * 7 + col;
                const d = this._dateOf(n);
                const box = new St.BoxLayout({orientation: VERTICAL, x_expand: true, y_expand: true});
                box.add_child(new St.Label({
                    text: `${d.get_day_of_month()}`,
                    x_align: Clutter.ActorAlign.CENTER,
                    y_align: Clutter.ActorAlign.CENTER,
                    y_expand: true,
                }));
                box.add_child(new St.Widget({
                    style_class: 'pixelperch-dot',
                    x_align: Clutter.ActorAlign.CENTER,
                    opacity: withReminder.has(n) ? 255 : 0,
                }));
                const cell = new St.Button({style_class: 'pixelperch-day', child: box, can_focus: false, reactive: true});
                if (d.get_month() !== this._view.m)
                    cell.add_style_class_name('other');
                if (n === this._todayNum)
                    cell.add_style_class_name('today');
                if (n === this._selDay)
                    cell.add_style_class_name('selected');
                cell.connect('clicked', () => this._selectDay(n));
                line.add_child(cell);
            }
            this._grid.add_child(line);
        }

        this._remList.destroy_all_children();
        const mine = this._reminders.filter(r => Math.floor(r.at / 1440) === this._selDay).sort((a, b) => a.at - b.at);
        if (mine.length === 0) {
            this._remList.add_child(new St.Label({text: this._('No reminders'), style_class: 'pixelperch-none'}));
        }
        for (const r of mine.slice(0, MAX_REMINDER_ROWS)) {
            const row = new St.BoxLayout({style_class: 'pixelperch-remrow'});
            row.add_child(new St.Icon({icon_name: 'preferences-system-notifications-symbolic', icon_size: 14, style_class: 'pixelperch-bell'}));
            row.add_child(new St.Label({text: this._clockText(((r.at % 1440) + 1440) % 1440), style_class: 'pixelperch-remtime', y_align: Clutter.ActorAlign.CENTER}));
            const what = new St.Label({text: r.what, style_class: 'pixelperch-remwhat', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
            what.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            row.add_child(what);
            const remove = new St.Button({
                style_class: 'pixelperch-remove',
                child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 12}),
                can_focus: false,
            });
            remove.connect('clicked', () => this._removeReminder(r));
            row.add_child(remove);
            this._remList.add_child(row);
        }
        if (mine.length > MAX_REMINDER_ROWS) {
            this._remList.add_child(new St.Label({
                text: `+${mine.length - MAX_REMINDER_ROWS}`,
                style_class: 'pixelperch-none',
            }));
        }
    }

    _removeReminder(r) {
        Gio.DBus.session.call(
            BUS_NAME, OBJ_PATH, IFACE, 'RemoveReminder',
            new GLib.Variant('(xs)', [r.at, r.what]), null,
            Gio.DBusCallFlags.NONE, 2000, this._cancellable,
            (conn, res) => {
                try {
                    conn.call_finish(res);
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        log(`PixelPerch: RemoveReminder failed: ${e.message}`);
                    return;
                }
                this._refreshReminder();
            });
    }

    _loadWeekStart() {
        Gio.DBus.session.call(
            BUS_NAME, OBJ_PATH, IFACE, 'WeekStart', null, new GLib.VariantType('(y)'),
            Gio.DBusCallFlags.NONE, 2000, this._cancellable,
            (conn, res) => {
                try {
                    const [n] = conn.call_finish(res).deepUnpack();
                    this._weekStart = n % 7;
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        log(`PixelPerch: WeekStart failed: ${e.message}`);
                    return;
                }
                this._renderCalendar();
            });
    }

    /** All reminders, for the dots and the list of the day on show. */
    _refreshReminder() {
        Gio.DBus.session.call(
            BUS_NAME, OBJ_PATH, IFACE, 'ListReminders', null, new GLib.VariantType('(a(sxbb))'),
            Gio.DBusCallFlags.NONE, 2000, this._cancellable,
            (conn, res) => {
                try {
                    const [list] = conn.call_finish(res).recursiveUnpack();
                    this._reminders = list.map(([what, at]) => ({what, at: Number(at)}));
                } catch (e) {
                    if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        return;
                    // The daemon isn't installed or didn't start: the pill still works as a clock.
                    this._reminders = [];
                    log(`PixelPerch: daemon not reachable: ${e.message}`);
                }
                if (!this._actor || this._gone)
                    return;
                if (!this._announcing)
                    this._reminder.hide();
                this._renderCalendar();
            });
    }

    // ---- the widgets page: weather, drives, timer -------------------------------------
    //
    // Weather comes from open-meteo.com (no account needed): the city is sent to its
    // geocoding service once, and the place's coordinates to its forecast service when
    // the page is opened (at most every 15 minutes). The answer is kept in
    // ~/.cache/pixelperch/weather.json. Setting `weather` off sends nothing.

    _buildWidgetsPage() {
        const VERTICAL = Clutter.Orientation.VERTICAL;
        this._widgetsPage = new St.BoxLayout({
            style_class: 'pixelperch-page pixelperch-widgetspage',
            x_expand: true,
            visible: false,
        });

        // weather
        this._wCity = new St.Label({style_class: 'pixelperch-wcity', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        this._wCityEntry = new St.Entry({style_class: 'pixelperch-wentry', x_expand: true, hint_text: this._('City'), visible: false, can_focus: true});
        const head = new St.BoxLayout();
        head.add_child(this._wCity);
        head.add_child(this._wCityEntry);
        head.add_child(this._iconButton('document-edit-symbolic', () => this._editCity(), 14));
        this._wTemp = new St.Label({style_class: 'pixelperch-wtemp', text: '—', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        this._wIcon = new St.Icon({icon_size: 52, style_class: 'pixelperch-wicon', y_align: Clutter.ActorAlign.CENTER});
        const now = new St.BoxLayout({x_expand: true});
        now.add_child(this._wTemp);
        now.add_child(this._wIcon);
        this._wDesc = new St.Label({style_class: 'pixelperch-wdesc'});
        this._wRange = new St.Label({style_class: 'pixelperch-wrange'});
        const days = new St.BoxLayout({style_class: 'pixelperch-wdays', x_expand: true});
        this._wDays = [];
        for (let i = 0; i < 3; i++) {
            const name = new St.Label({style_class: 'pixelperch-wdayname', x_align: Clutter.ActorAlign.CENTER});
            const icon = new St.Icon({icon_size: 22, style_class: 'pixelperch-wicon', x_align: Clutter.ActorAlign.CENTER});
            const range = new St.Label({style_class: 'pixelperch-wdayrange', x_align: Clutter.ActorAlign.CENTER});
            const column = new St.BoxLayout({orientation: VERTICAL, x_expand: true});
            column.add_child(name);
            column.add_child(icon);
            column.add_child(range);
            days.add_child(column);
            this._wDays.push({name, icon, range});
        }
        const weather = new St.BoxLayout({style_class: 'pixelperch-wcard pixelperch-weather', orientation: VERTICAL, x_expand: true});
        weather.add_child(head);
        weather.add_child(now);
        weather.add_child(this._wDesc);
        weather.add_child(this._wRange);
        weather.add_child(days);

        // drives
        this._driveRows = new St.BoxLayout({orientation: VERTICAL, x_expand: true, style_class: 'pixelperch-driverows'});
        const drives = new St.BoxLayout({style_class: 'pixelperch-wcard pixelperch-drives', orientation: VERTICAL});
        drives.add_child(new St.Label({text: this._('Drives'), style_class: 'pixelperch-wtitle'}));
        drives.add_child(this._driveRows);

        // timer: four presets, and while one runs its countdown
        this._tGrid = new St.BoxLayout({orientation: VERTICAL, style_class: 'pixelperch-tgrid', x_expand: true});
        const presets = [5, 15, 25, 60];
        for (let r = 0; r < 2; r++) {
            const row = new St.BoxLayout({x_expand: true, style_class: 'pixelperch-trow'});
            for (const minutes of presets.slice(r * 2, r * 2 + 2)) {
                const button = new St.Button({style_class: 'pixelperch-tbtn', can_focus: false, x_expand: true});
                const box = new St.BoxLayout({orientation: VERTICAL, x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER});
                box.add_child(new St.Label({text: String(minutes), style_class: 'pixelperch-tnum', x_align: Clutter.ActorAlign.CENTER}));
                box.add_child(new St.Label({text: this._('min'), style_class: 'pixelperch-tunit', x_align: Clutter.ActorAlign.CENTER}));
                button.child = box;
                this._connect(button, 'clicked', () => this._startTimer(minutes));
                row.add_child(button);
            }
            this._tGrid.add_child(row);
        }
        this._tClock = new St.Label({style_class: 'pixelperch-tclock', x_align: Clutter.ActorAlign.CENTER});
        this._tName = new St.Label({style_class: 'pixelperch-tunit', x_align: Clutter.ActorAlign.CENTER});
        this._tStop = new St.Button({label: this._('Stop'), style_class: 'pixelperch-tstop', can_focus: false, x_align: Clutter.ActorAlign.CENTER});
        this._connect(this._tStop, 'clicked', () => this._stopTimer());
        this._tRun = new St.BoxLayout({orientation: VERTICAL, x_expand: true, y_expand: true, y_align: Clutter.ActorAlign.CENTER, visible: false, style_class: 'pixelperch-trun'});
        this._tRun.add_child(this._tClock);
        this._tRun.add_child(this._tName);
        this._tRun.add_child(this._tStop);
        const timer = new St.BoxLayout({style_class: 'pixelperch-wcard pixelperch-timer', orientation: VERTICAL});
        timer.add_child(new St.Label({text: this._('Timer'), style_class: 'pixelperch-wtitle pixelperch-wtitle-center', x_align: Clutter.ActorAlign.CENTER}));
        timer.add_child(this._tGrid);
        timer.add_child(this._tRun);

        this._widgetsPage.add_child(weather);
        this._widgetsPage.add_child(drives);
        this._widgetsPage.add_child(timer);

        // the city: the pencil opens the entry, Enter keeps it, Escape (or a click elsewhere) does not
        const text = this._wCityEntry.clutter_text;
        this._connect(this._wCityEntry, 'button-press-event', () => {
            this._beginEdit(this._wCityEntry);
            return Clutter.EVENT_PROPAGATE;
        });
        this._connect(text, 'activate', () => this._saveCity());
        this._connect(text, 'key-press-event', (_actor, event) => {
            if (event.get_key_symbol() === Clutter.KEY_Escape) {
                this._endEdit();
                return Clutter.EVENT_STOP;
            }
            this._armIdle();
            return Clutter.EVENT_PROPAGATE;
        });
        this._renderTimer();
    }

    _enterWidgets() {
        this._loadWeather();
        this._loadDrives();
        this._renderTimer();
    }

    /** While the page is open the drives are looked at again every 15 seconds. */
    _syncWidgets() {
        const wanted = this._isOpen && this._page === 'widgets';
        if (wanted && !this._widgetsTimer) {
            this._widgetsTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 15, () => {
                this._loadDrives();
                return GLib.SOURCE_CONTINUE;
            });
        } else if (!wanted && this._widgetsTimer) {
            GLib.source_remove(this._widgetsTimer);
            this._widgetsTimer = 0;
        }
    }

    // -- weather

    _weatherCity() {
        const set = this._settings.get_string('weather-city').trim();
        if (set !== '')
            return set;
        try {
            return cityFromZone(GLib.TimeZone.new_local().get_identifier());
        } catch (e) {
            return '';
        }
    }

    _weatherCachePath() {
        return GLib.build_filenamev([GLib.get_user_cache_dir(), 'pixelperch', 'weather.json']);
    }

    _readWeatherCache() {
        try {
            const [ok, bytes] = GLib.file_get_contents(this._weatherCachePath());
            return ok ? JSON.parse(new TextDecoder().decode(bytes)) : null;
        } catch (e) {
            return null;
        }
    }

    _temp(celsius) {
        return this._settings.get_boolean('weather-fahrenheit')
            ? `${Math.round(celsius * 9 / 5 + 32)}°F`
            : `${Math.round(celsius)}°C`;
    }

    _degrees(celsius) {
        return `${Math.round(this._settings.get_boolean('weather-fahrenheit') ? celsius * 9 / 5 + 32 : celsius)}°`;
    }

    _loadWeather(force = false) {
        if (!this._actor || this._gone)
            return;
        if (!this._settings.get_boolean('weather')) {
            this._weatherMessage(this._('Weather is off'), this._('Turn it on with the setting "weather"'));
            return;
        }
        const city = this._weatherCity();
        if (city === '') {
            this._weatherMessage(this._('Set a city'), this._('Click the pencil'));
            return;
        }
        this._weatherCache ??= this._readWeatherCache();
        const cache = this._weatherCache?.city === city ? this._weatherCache : null;
        if (cache)
            this._showWeather(cache);
        else
            this._weatherMessage(city, this._('Loading…'));
        if (cache && !force && Date.now() - cache.at < WEATHER_FRESH_MS)
            return;
        if (this._weatherBusy)
            return;
        this._weatherBusy = true;
        const done = () => {
            this._weatherBusy = false;
        };
        const fail = e => {
            done();
            log(`PixelPerch: weather not loaded: ${e.message}`);
            if (!cache && this._actor && !this._gone)
                this._weatherMessage(city, this._('Could not load the weather'));
        };
        const forecast = (place, label) => this._fetchJson(
            `https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}` +
            '&current=temperature_2m,apparent_temperature,weather_code,is_day' +
            '&daily=weather_code,temperature_2m_max,temperature_2m_min&timezone=auto&forecast_days=4',
            (data, error) => {
                if (error || !data?.current || !data?.daily?.time)
                    return fail(error ?? new Error('unexpected answer'));
                done();
                const w = {
                    city,
                    label,
                    latitude: place.latitude,
                    longitude: place.longitude,
                    at: Date.now(),
                    now: {
                        temp: data.current.temperature_2m,
                        feels: data.current.apparent_temperature,
                        code: data.current.weather_code,
                        day: data.current.is_day !== 0,
                    },
                    days: data.daily.time.map((date, i) => ({
                        date,
                        code: data.daily.weather_code[i],
                        max: data.daily.temperature_2m_max[i],
                        min: data.daily.temperature_2m_min[i],
                    })),
                };
                this._weatherCache = w;
                try {
                    GLib.mkdir_with_parents(GLib.path_get_dirname(this._weatherCachePath()), 0o755);
                    GLib.file_set_contents(this._weatherCachePath(), JSON.stringify(w));
                } catch (e) {
                    log(`PixelPerch: weather not kept: ${e.message}`);
                }
                if (this._actor && !this._gone && this._weatherCity() === city)
                    this._showWeather(w);
            });
        if (cache?.latitude !== undefined) {
            forecast({latitude: cache.latitude, longitude: cache.longitude}, cache.label);
            return;
        }
        const lang = (GLib.get_language_names()[0] ?? 'en').split(/[_.@]/)[0].toLowerCase();
        this._fetchJson(
            `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1&language=${lang === 'c' ? 'en' : lang}&format=json`,
            (data, error) => {
                if (error)
                    return fail(error);
                const place = data?.results?.[0];
                if (!place) {
                    done();
                    if (this._actor && !this._gone)
                        this._weatherMessage(city, this._('City not found'));
                    return;
                }
                forecast(place, place.name ?? city);
            });
    }

    /** GET a URL and hand over its JSON: done(data, null) or done(null, error). */
    _fetchJson(url, done) {
        let message;
        try {
            message = Soup.Message.new('GET', url);
        } catch (e) {
            done(null, e);
            return;
        }
        message.get_request_headers().append('User-Agent', 'PixelPerch-Linux/0.1 (https://github.com/Rover1218/PixelPerch)');
        this._soup ??= new Soup.Session({timeout: 10});
        this._soup.send_and_read_async(message, GLib.PRIORITY_DEFAULT, this._cancellable, (session, res) => {
            try {
                const bytes = session.send_and_read_finish(res);
                if (message.get_status() !== Soup.Status.OK)
                    throw new Error(`HTTP ${message.get_status()}`);
                done(JSON.parse(new TextDecoder().decode(bytes.get_data())), null);
            } catch (e) {
                if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    done(null, e);
            }
        });
    }

    _weatherMessage(title, detail) {
        this._wCity.text = title;
        this._wTemp.text = '—';
        this._wIcon.icon_name = null;
        this._wDesc.text = detail;
        this._wRange.text = '';
        for (const d of this._wDays) {
            d.name.text = '';
            d.icon.icon_name = null;
            d.range.text = '';
        }
    }

    _paintIcon(icon, code, day) {
        const [name, colour] = weatherKind(code, day);
        icon.icon_name = name;
        icon.style_class = `pixelperch-wicon pixelperch-wi-${colour}`;
    }

    _showWeather(w) {
        this._wCity.text = w.label ?? w.city;
        this._wTemp.text = this._temp(w.now.temp);
        this._paintIcon(this._wIcon, w.now.code, w.now.day);
        const words = weatherKind(w.now.code, w.now.day)[2];
        this._wDesc.text = `${this._(words)}, ${this._('feels like')} ${this._degrees(w.now.feels)}`;
        const today = w.days[0];
        this._wRange.text = today ? `${this._('Today')} ${this._degrees(today.min)} ${this._('to')} ${this._degrees(today.max)}` : '';
        this._wDays.forEach((d, i) => {
            const day = w.days[i + 1];
            if (!day) {
                d.name.text = '';
                d.icon.icon_name = null;
                d.range.text = '';
                return;
            }
            const [y, m, n] = day.date.split('-').map(Number);
            d.name.text = GLib.DateTime.new_local(y, m, n, 12, 0, 0).format('%a');
            this._paintIcon(d.icon, day.code, true);
            d.range.text = `${this._degrees(day.min)} – ${this._degrees(day.max)}`;
        });
    }

    _editCity() {
        if (this._wCityEntry.visible) {
            this._endEdit();
            this._closeCityEdit();
            return;
        }
        this._wCity.hide();
        this._wCityEntry.text = this._settings.get_string('weather-city');
        this._wCityEntry.show();
        this._beginEdit(this._wCityEntry);
    }

    _saveCity() {
        const city = this._wCityEntry.text.trim();
        this._settings.set_string('weather-city', city);
        this._weatherCache = null;
        this._endEdit();
        this._loadWeather(true);
    }

    /** Back from the city entry to the city's name. */
    _closeCityEdit() {
        if (!this._wCityEntry?.visible)
            return;
        this._wCityEntry.hide();
        this._wCity.show();
    }

    // -- drives

    _loadDrives() {
        if (!this._actor || this._gone)
            return;
        let text = '';
        try {
            text = new TextDecoder().decode(GLib.file_get_contents('/proc/self/mounts')[1]);
        } catch (e) {
            log(`PixelPerch: could not read the mounts: ${e.message}`);
        }
        const mounts = parseMounts(text).slice(0, DRIVES_SHOWN);
        const token = ++this._driveToken;
        const found = [];
        let pending = mounts.length;
        if (pending === 0) {
            this._showDrives([]);
            return;
        }
        mounts.forEach((mount, index) => {
            Gio.File.new_for_path(mount.path).query_filesystem_info_async(
                'filesystem::size,filesystem::free', GLib.PRIORITY_DEFAULT, this._cancellable, (file, res) => {
                    try {
                        const info = file.query_filesystem_info_finish(res);
                        const size = info.get_attribute_uint64('filesystem::size');
                        if (size > 0)
                            found.push({...mount, index, size, free: info.get_attribute_uint64('filesystem::free')});
                    } catch (e) {
                        // a drive that went away between the two looks
                    }
                    if (--pending === 0 && token === this._driveToken && this._actor && !this._gone)
                        this._showDrives(found.sort((a, b) => a.index - b.index));
                });
        });
    }

    _showDrives(list) {
        this._driveRows.destroy_all_children();
        if (list.length === 0) {
            this._driveRows.add_child(new St.Label({text: this._('No drives found'), style_class: 'pixelperch-wdesc'}));
            return;
        }
        for (const drive of list) {
            const used = Math.min(1, Math.max(0, 1 - drive.free / drive.size));
            const name = new St.Label({text: this._(drive.name), style_class: 'pixelperch-drivename', x_expand: true});
            name.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            const free = new St.Label({text: `${GLib.format_size(drive.free)} ${this._('free')}`, style_class: 'pixelperch-drivefree'});
            const head = new St.BoxLayout({x_expand: true});
            head.add_child(name);
            head.add_child(free);
            const bar = new St.DrawingArea({style_class: 'pixelperch-dbar', x_expand: true});
            bar.connect('repaint', () => this._paintDriveBar(bar, used));
            const row = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'pixelperch-driverow', x_expand: true});
            row.add_child(head);
            row.add_child(bar);
            this._driveRows.add_child(row);
        }
    }

    _paintDriveBar(area, used) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        const r = h / 2;
        const pill = width => {
            cr.newPath();
            cr.arc(r, r, r, Math.PI / 2, 1.5 * Math.PI);
            cr.arc(width - r, r, r, -Math.PI / 2, Math.PI / 2);
            cr.closePath();
        };
        cr.setSourceRGBA(1, 1, 1, 0.22);
        pill(w);
        cr.fill();
        if (used > 0) {
            if (used > 0.92)
                cr.setSourceRGBA(0.973, 0.443, 0.443, 1);
            else
                cr.setSourceRGBA(0.133, 0.827, 0.933, 1);
            pill(Math.max(h, w * used));
            cr.fill();
        }
        cr.$dispose();
    }

    // -- timer

    _startTimer(minutes) {
        this._stopTimer();
        this._tMinutes = minutes;
        this._tEnd = GLib.get_monotonic_time() + minutes * 60 * 1000000;
        this._tTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () =>
            this._tickTimer() ? GLib.SOURCE_CONTINUE : GLib.SOURCE_REMOVE);
        this._renderTimer();
    }

    _stopTimer() {
        if (this._tTimer) {
            GLib.source_remove(this._tTimer);
            this._tTimer = 0;
        }
        this._tEnd = 0;
        this._renderTimer();
    }

    /** True while the countdown goes on. */
    _tickTimer() {
        if (!this._tEnd || !this._actor || this._gone) {
            this._tTimer = 0;
            return false;
        }
        const left = (this._tEnd - GLib.get_monotonic_time()) / 1000000;
        if (left <= 0) {
            const minutes = this._tMinutes;
            this._tTimer = 0;
            this._tEnd = 0;
            this._renderTimer();
            this._timerDone(minutes);
            return false;
        }
        this._tClock.text = clockText(Math.ceil(left));
        return true;
    }

    _renderTimer() {
        if (!this._tRun)
            return;
        const running = this._tEnd !== 0;
        this._tGrid.visible = !running;
        this._tRun.visible = running;
        if (running) {
            this._tClock.text = clockText(Math.ceil((this._tEnd - GLib.get_monotonic_time()) / 1000000));
            this._tName.text = `${this._tMinutes} ${this._('min')}`;
        }
    }

    /** The island opens with the news, there is a notification (for when it is hidden) and a sound. */
    _timerDone(minutes) {
        const what = `${this._('Timer')}: ${minutes} ${this._('min')}`;
        try {
            Main.notify('PixelPerch', what);
        } catch (e) {
            log(`PixelPerch: no notification: ${e.message}`);
        }
        try {
            global.display.get_sound_player().play_from_theme('complete', this._('Timer'), null);
        } catch (e) {
            // no sound
        }
        this._announce(what);
    }

    // ---- the wallpapers page -----------------------------------------------------------
    //
    // "Calm" is drawn by the daemon, with no network. The other sections come from
    // wallhaven.cc (Anime, Ghibli, Nature, Space, City, Minimal; safe-for-work only),
    // Bing's picture of the day (Today) and picsum.photos (Photos); only the section on
    // show is asked for, once a day. A picture is downloaded in full only when it is
    // picked; those are kept in ~/.local/share/pixelperch/wallpapers (the 30 newest).
    // "Yours" brings back the wallpaper that was set before PixelPerch first changed it.

    _buildWallpaperPage() {
        const VERTICAL = Clutter.Orientation.VERTICAL;
        this._wallPage = new St.BoxLayout({
            style_class: 'pixelperch-page pixelperch-wallpage',
            orientation: VERTICAL,
            x_expand: true,
            visible: false,
        });
        this._wpSection = 'calm';
        this._wpToken = 0;
        this._wpTiles = [];
        this._wpBusy = false;
        this._wpQueue = [];
        this._wpActive = 0;

        const bar = new St.BoxLayout({style_class: 'pixelperch-wpbar', x_expand: true});
        this._wpChips = [];
        for (const [id, label] of WALLPAPER_SECTIONS) {
            const chip = new St.Button({label: this._(label), style_class: 'pixelperch-wpchip', can_focus: false});
            this._connect(chip, 'clicked', () => this._showSection(id));
            this._wpChips.push([id, chip]);
            bar.add_child(chip);
        }
        bar.add_child(new St.Widget({x_expand: true}));
        bar.add_child(new St.Label({text: this._('Daily'), style_class: 'pixelperch-wpdaily', y_align: Clutter.ActorAlign.CENTER}));
        this._wpKnob = new St.Widget({style_class: 'pixelperch-wpknob', y_align: Clutter.ActorAlign.CENTER});
        this._wpSwitch = new St.Button({style_class: 'pixelperch-wpswitch', child: this._wpKnob, can_focus: false, y_align: Clutter.ActorAlign.CENTER});
        this._connect(this._wpSwitch, 'clicked', () => this._toggleDaily());
        bar.add_child(this._wpSwitch);

        this._wpColumns = new St.BoxLayout({style_class: 'pixelperch-wpcolumns'});
        this._wpScroll = new St.ScrollView({
            style_class: 'pixelperch-wpscroll',
            hscrollbar_policy: St.PolicyType.AUTOMATIC,
            vscrollbar_policy: St.PolicyType.NEVER,
            overlay_scrollbars: true,
            x_expand: true,
            y_expand: true,
        });
        this._wpScroll.add_child(this._wpColumns);
        this._connect(this._wpScroll, 'scroll-event', (_a, event) => {
            const notches = this._wheelNotches(event);
            const adjustment = this._wpScroll.hadjustment ?? this._wpScroll.hscroll?.adjustment;
            if (notches === 0 || !adjustment)
                return Clutter.EVENT_PROPAGATE;
            adjustment.value += notches * 190;
            return Clutter.EVENT_STOP;
        });

        this._wallPage.add_child(bar);
        this._wallPage.add_child(this._wpScroll);
        this._renderDailySwitch();
    }

    _enterWallpapers() {
        this._rememberOriginal();
        this._showSection(this._wpSection);
    }

    _bgSettings() {
        this._bg ??= new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
        return this._bg;
    }

    _wallDir() {
        return GLib.build_filenamev([GLib.get_user_data_dir(), 'pixelperch', 'wallpapers']);
    }

    _wallCache(...parts) {
        return GLib.build_filenamev([GLib.get_user_cache_dir(), 'pixelperch', 'wallpapers', ...parts]);
    }

    /** The picture in use now, as the URI GNOME has it. */
    _currentWallpaperUri() {
        const bg = this._bgSettings();
        const dark = bg.get_string('picture-uri-dark');
        return dark !== '' ? dark : bg.get_string('picture-uri');
    }

    /** Keeps the wallpaper there was before PixelPerch's own, once. */
    _rememberOriginal() {
        if (this._settings.get_strv('wallpaper-original').length > 0)
            return;
        const bg = this._bgSettings();
        const uri = bg.get_string('picture-uri');
        const dark = bg.get_string('picture-uri-dark');
        const ours = u => u.startsWith(Gio.File.new_for_path(this._wallDir()).get_uri());
        if ((uri === '' && dark === '') || ours(uri) || ours(dark))
            return;
        this._settings.set_strv('wallpaper-original', [uri, dark, bg.get_string('picture-options')]);
    }

    // -- sections

    _showSection(id) {
        if (!this._actor || this._gone)
            return;
        this._wpSection = id;
        const token = ++this._wpToken;
        const daily = this._settings.get_boolean('wallpaper-daily') ? this._settings.get_string('wallpaper-daily-section') : '';
        for (const [chipId, chip] of this._wpChips) {
            if (chipId === id)
                chip.add_style_class_name('active');
            else
                chip.remove_style_class_name('active');
            if (chipId === daily)
                chip.add_style_class_name('daily');
            else
                chip.remove_style_class_name('daily');
        }
        this._wpTiles = [];
        this._wpQueue = [];
        this._wpColumns.destroy_all_children();
        const adjustment = this._wpScroll.hadjustment ?? this._wpScroll.hscroll?.adjustment;
        if (adjustment)
            adjustment.value = 0;
        this._wpMessage(this._('Loading…'));
        this._wallpaperList(id, (items, error) => {
            if (token !== this._wpToken || !this._actor || this._gone)
                return;
            if (error) {
                this._wpMessage(error);
                return;
            }
            this._renderWallpapers(items, token);
        });
    }

    _wpMessage(text) {
        this._wpColumns.destroy_all_children();
        this._wpColumns.add_child(new St.Label({text, style_class: 'pixelperch-wdesc pixelperch-wpmessage'}));
    }

    /** The section's pictures for today: done(items) or done(null, message). */
    _wallpaperList(section, done) {
        const day = localDay();
        if (section === 'calm') {
            done(calmItems(day));
            return;
        }
        if (!this._settings.get_boolean('wallpapers')) {
            done(null, this._('Online wallpapers are off'));
            return;
        }
        const cachePath = this._wallCache(`list-${section}.json`);
        let cached = null;
        try {
            cached = JSON.parse(new TextDecoder().decode(GLib.file_get_contents(cachePath)[1]));
        } catch (e) {
            // none yet
        }
        if (cached?.day === dayKey() && Array.isArray(cached.items) && cached.items.length > 0) {
            done(cached.items);
            return;
        }
        const [url, kind] = wallpaperSource(section, day);
        this._fetchJson(url, (data, error) => {
            const items = error ? [] : parseWallpapers(kind, data);
            if (items.length === 0) {
                if (error)
                    log(`PixelPerch: wallpapers (${section}) not loaded: ${error.message}`);
                if (cached?.items?.length > 0)
                    done(cached.items);   // yesterday's is better than nothing
                else
                    done(null, error ? this._('Could not load wallpapers') : this._('Nothing found'));
                return;
            }
            try {
                GLib.mkdir_with_parents(GLib.path_get_dirname(cachePath), 0o755);
                GLib.file_set_contents(cachePath, JSON.stringify({day: dayKey(), items}));
            } catch (e) {
                log(`PixelPerch: wallpaper list not kept: ${e.message}`);
            }
            done(items);
        });
    }

    _renderWallpapers(items, token) {
        this._wpColumns.destroy_all_children();
        this._wpTiles = [];
        const original = this._settings.get_strv('wallpaper-original');
        const order = tileOrder(items, original.length > 0);
        let column = null;
        order.forEach((item, i) => {
            if (i % 2 === 0) {
                column = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'pixelperch-wpcolumn'});
                this._wpColumns.add_child(column);
            }
            const tile = this._makeTile(item, i === 0 && !item.yours);
            column.add_child(tile.button);
            this._wpTiles.push(tile);
            if (item.yours)
                this._thumbForOriginal(tile, token);
            else
                this._queueThumb(tile, token);
        });
        this._markWallpaper();
    }

    _makeTile(item, isToday) {
        const button = new St.Button({style_class: 'pixelperch-wptile', can_focus: false, x_expand: false});
        const check = new St.Icon({icon_name: 'object-select-symbolic', icon_size: 12, style_class: 'pixelperch-wpcheck', visible: false, x_align: Clutter.ActorAlign.END});
        const text = item.yours ? this._('Yours') : isToday ? this._('Today’s') : '';
        const label = new St.Label({text, style_class: 'pixelperch-wplabel', x_align: Clutter.ActorAlign.START, y_align: Clutter.ActorAlign.END, visible: text !== ''});
        const box = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, y_expand: true});
        box.add_child(check);
        box.add_child(new St.Widget({y_expand: true}));
        box.add_child(label);
        button.child = box;
        const tile = {button, check, label, item, text};
        this._connect(button, 'clicked', () => this._pickWallpaper(tile));
        return tile;
    }

    _setTileImage(tile, path) {
        tile.button.style = `background-image: url("${Gio.File.new_for_path(path).get_uri()}"); background-size: cover;`;
    }

    // -- thumbnails: at most four at a time, the section on show only

    _queueThumb(tile, token) {
        this._wpQueue.push([tile, token]);
        this._pumpThumbs();
    }

    _pumpThumbs() {
        while (this._wpActive < 4 && this._wpQueue.length > 0) {
            const [tile, token] = this._wpQueue.shift();
            if (token !== this._wpToken)
                continue;
            this._wpActive++;
            this._thumbFile(tile.item, path => {
                this._wpActive--;
                if (path && token === this._wpToken && this._actor && !this._gone)
                    this._setTileImage(tile, path);
                this._pumpThumbs();
            });
        }
    }

    /** The small picture of an item as a file: done(path) or done(null). */
    _thumbFile(item, done) {
        if (item.calm !== undefined) {
            this._callDaemon('CalmWallpaper', new GLib.Variant('(ub)', [item.calm, true]), '(s)', 15000, reply => done(reply?.[0] || null));
            return;
        }
        const path = this._wallCache('thumbs', `${item.id}.jpg`);
        if (GLib.file_test(path, GLib.FileTest.EXISTS)) {
            done(path);
            return;
        }
        this._downloadTo(item.thumbUrl, path, ok => done(ok ? path : null));
    }

    /** The first thumbnail of the "Yours" tile: a small copy of the wallpaper that was there before. */
    _thumbForOriginal(tile, token) {
        const uri = this._settings.get_strv('wallpaper-original')[1] || this._settings.get_strv('wallpaper-original')[0];
        const source = uri ? Gio.File.new_for_uri(uri).get_path() : null;
        if (!source)
            return;
        const path = this._wallCache('thumbs', 'yours.jpg');
        try {
            const mtime = Gio.File.new_for_path(source).query_info('time::modified', Gio.FileQueryInfoFlags.NONE, null).get_modification_date_time().to_unix();
            const stamp = `${path}.stamp`;
            let current = false;
            try {
                current = new TextDecoder().decode(GLib.file_get_contents(stamp)[1]) === `${source}|${mtime}`;
            } catch (e) {
                // not made yet
            }
            if (!current || !GLib.file_test(path, GLib.FileTest.EXISTS)) {
                const pixbuf = GdkPixbuf.Pixbuf.new_from_file_at_scale(source, 444, 250, true);
                GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o755);
                pixbuf.savev(path, 'jpeg', ['quality'], ['85']);
                GLib.file_set_contents(stamp, `${source}|${mtime}`);
            }
            if (token === this._wpToken)
                this._setTileImage(tile, path);
        } catch (e) {
            // a dynamic wallpaper (.xml) or a file that is gone: the tile has no picture
        }
    }

    // -- fetching

    _callDaemon(method, parameters, replyType, timeout, done) {
        Gio.DBus.session.call(
            BUS_NAME, OBJ_PATH, IFACE, method, parameters, new GLib.VariantType(replyType),
            Gio.DBusCallFlags.NONE, timeout, this._cancellable, (conn, res) => {
                try {
                    done(conn.call_finish(res).deepUnpack());
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                        log(`PixelPerch: ${method} failed: ${e.message}`);
                        done(null);
                    }
                }
            });
    }

    /** Downloads a URL to a file (written whole, so never half): done(true or false). */
    _downloadTo(url, path, done) {
        let message;
        try {
            message = Soup.Message.new('GET', url);
        } catch (e) {
            done(false);
            return;
        }
        message.get_request_headers().append('User-Agent', 'PixelPerch-Linux/0.1 (https://github.com/Rover1218/PixelPerch)');
        this._soup ??= new Soup.Session({timeout: 10});
        this._soup.send_and_read_async(message, GLib.PRIORITY_DEFAULT, this._cancellable, (session, res) => {
            try {
                const bytes = session.send_and_read_finish(res);
                const data = bytes?.get_data();
                if (message.get_status() !== Soup.Status.OK || !data || data.length < 512 || data.length > WALLPAPER_MAX_BYTES)
                    throw new Error(`HTTP ${message.get_status()}, ${data?.length ?? 0} bytes`);
                GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o755);
                GLib.file_set_contents(path, data);
                done(true);
            } catch (e) {
                if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                    log(`PixelPerch: download failed (${url}): ${e.message}`);
                    done(false);
                }
            }
        });
    }

    // -- picking

    _markWallpaper() {
        const current = this._currentWallpaperUri();
        const original = this._settings.get_strv('wallpaper-original');
        for (const tile of this._wpTiles) {
            let on = false;
            if (tile.item.yours)
                on = original.length > 0 && (current === original[1] || current === original[0]) && current !== '';
            else
                on = current === Gio.File.new_for_path(this._fullPath(tile.item)).get_uri();
            tile.check.visible = on;
            if (on)
                tile.button.add_style_class_name('selected');
            else
                tile.button.remove_style_class_name('selected');
        }
    }

    /** Where the full picture of an item is (or will be) kept. */
    _fullPath(item) {
        return GLib.build_filenamev([this._wallDir(), `${item.id}.${item.ext ?? 'jpg'}`]);
    }

    _pickWallpaper(tile) {
        if (this._wpBusy)
            return;
        if (tile.item.yours) {
            const [uri, dark, options] = this._settings.get_strv('wallpaper-original');
            this._setWallpaperUris(uri ?? '', dark ?? '', options || 'zoom');
            this._markWallpaper();
            return;
        }
        this._wpBusy = true;
        tile.label.text = '…';
        tile.label.show();
        this._fullFile(tile.item, path => {
            this._wpBusy = false;
            tile.label.text = tile.text;
            tile.label.visible = tile.text !== '';
            if (!path || !this._actor || this._gone) {
                if (!path && this._actor && !this._gone) {
                    tile.label.text = this._('Failed');
                    tile.label.show();
                }
                return;
            }
            this._rememberOriginal();
            const uri = Gio.File.new_for_path(path).get_uri();
            this._setWallpaperUris(uri, uri, 'zoom');
            this._pruneWallpapers(path);
            this._markWallpaper();
        });
    }

    /** The full picture as a file: done(path) or done(null). */
    _fullFile(item, done) {
        if (item.calm !== undefined) {
            this._callDaemon('CalmWallpaper', new GLib.Variant('(ub)', [item.calm, false]), '(s)', 20000, reply => done(reply?.[0] || null));
            return;
        }
        const path = this._fullPath(item);
        if (GLib.file_test(path, GLib.FileTest.EXISTS)) {
            done(path);
            return;
        }
        // a download of a few megabytes: more time than for a thumbnail
        this._downloadTo(item.fullUrl, path, ok => done(ok ? path : null));
    }

    _setWallpaperUris(uri, dark, options) {
        const bg = this._bgSettings();
        bg.set_string('picture-uri', uri);
        bg.set_string('picture-uri-dark', dark);
        bg.set_string('picture-options', options);
        Gio.Settings.sync();
    }

    /** Keeps the 30 newest pictures (and the one in use). */
    _pruneWallpapers(keepPath) {
        try {
            const dir = Gio.File.new_for_path(this._wallDir());
            const files = [];
            const children = dir.enumerate_children('standard::name,standard::type,time::modified', Gio.FileQueryInfoFlags.NONE, null);
            for (let info = children.next_file(null); info; info = children.next_file(null)) {
                if (info.get_file_type() === Gio.FileType.REGULAR && !info.get_name().endsWith('.part'))
                    files.push([info.get_name(), info.get_modification_date_time().to_unix()]);
            }
            files.sort((a, b) => b[1] - a[1]);
            for (const [name] of files.slice(WALLPAPERS_KEPT)) {
                const path = GLib.build_filenamev([this._wallDir(), name]);
                if (path !== keepPath && Gio.File.new_for_path(path).get_uri() !== this._currentWallpaperUri())
                    Gio.File.new_for_path(path).delete(null);
            }
        } catch (e) {
            log(`PixelPerch: could not tidy the wallpapers: ${e.message}`);
        }
    }

    // -- daily

    _renderDailySwitch() {
        const on = this._settings.get_boolean('wallpaper-daily');
        if (on)
            this._wpSwitch.add_style_class_name('on');
        else
            this._wpSwitch.remove_style_class_name('on');
        this._wpKnob.x_align = on ? Clutter.ActorAlign.END : Clutter.ActorAlign.START;
    }

    _toggleDaily() {
        const on = !this._settings.get_boolean('wallpaper-daily');
        this._settings.set_boolean('wallpaper-daily', on);
        if (on) {
            this._settings.set_string('wallpaper-daily-section', this._wpSection);
            this._settings.set_string('wallpaper-daily-day', '');
        }
        this._renderDailySwitch();
        for (const [id, chip] of this._wpChips) {
            if (on && id === this._wpSection)
                chip.add_style_class_name('daily');
            else
                chip.remove_style_class_name('daily');
        }
        if (on)
            this._dailyCheck();
    }

    /** Once a day, the day's pick of the chosen section becomes the wallpaper. */
    _dailyCheck() {
        if (!this._actor || this._gone || !this._settings.get_boolean('wallpaper-daily') || this._dailyRunning)
            return;
        const today = dayKey();
        if (this._settings.get_string('wallpaper-daily-day') === today)
            return;
        const section = this._settings.get_string('wallpaper-daily-section') || 'calm';
        this._dailyRunning = true;
        this._wallpaperList(section, (items, error) => {
            if (error || !items?.length) {
                this._dailyRunning = false;   // tried again at the next check
                return;
            }
            this._fullFile(items[0], path => {
                this._dailyRunning = false;
                if (!path || !this._actor || this._gone)
                    return;
                this._rememberOriginal();
                const uri = Gio.File.new_for_path(path).get_uri();
                this._setWallpaperUris(uri, uri, 'zoom');
                this._settings.set_string('wallpaper-daily-day', today);
                this._pruneWallpapers(path);
                if (this._page === 'wallpapers')
                    this._markWallpaper();
            });
        });
    }

    _startDaily() {
        // a little after login, when the network is up, and then every half hour
        this._dailyStartTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 25, () => {
            this._dailyStartTimer = 0;
            this._dailyCheck();
            return GLib.SOURCE_REMOVE;
        });
        this._dailyTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1800, () => {
            this._dailyCheck();
            return GLib.SOURCE_CONTINUE;
        });
    }

    // ---- the controls page: volume, brightness, battery and quick toggles ----------------
    //
    // The state and the D-Bus work are in controls.js. This is the page: two sliders on
    // the left, and on the right the tiles, two pages of six (Wi-Fi, Bluetooth, airplane
    // mode, accessibility, energy saver, Night Light; then dark style, do not disturb,
    // large text, high contrast, on-screen keyboard, screen reader).

    _controlTiles() {
        const c = this._ctl;
        const setting = (id, icon, label) => ({
            id, icon, label: () => this._(label), on: () => c.settingOn(id), ok: () => c.settingAvailable(id),
            toggle: () => c.toggleSetting(id),
        });
        return [
            [
                {id: 'wifi', icon: 'network-wireless-symbolic', label: () => c.wifi.name || this._('Wi-Fi'), on: () => c.wifi.on, ok: () => c.wifi.ok,
                    toggle: () => c.toggleWifi(), chevron: () => this._openPanel('wifi')},
                {id: 'bluetooth', icon: 'bluetooth-active-symbolic', label: () => this._('Bluetooth'), on: () => c.bluetooth.on, ok: () => c.bluetooth.ok,
                    toggle: () => c.toggleBluetooth(), chevron: () => this._openPanel('bluetooth')},
                {id: 'airplane', icon: 'airplane-mode-symbolic', label: () => this._('Airplane mode'), on: () => c.airplane.on, ok: () => c.airplane.ok,
                    toggle: () => c.toggleAirplane()},
                {id: 'access', icon: 'preferences-desktop-accessibility-symbolic', label: () => this._('Accessibility'), on: () => false, ok: () => true,
                    toggle: () => this._controlsPager(1), chevron: () => this._controlsPager(1), plain: true},
                {id: 'saver', icon: 'power-profile-power-saver-symbolic', label: () => this._('Energy saver'), on: () => c.saver.on, ok: () => c.saver.ok,
                    toggle: () => c.toggleSaver()},
                setting('night', 'night-light-symbolic', 'Night Light'),
            ],
            [
                setting('dark', 'weather-clear-night-symbolic', 'Dark style'),
                setting('dnd', 'notifications-disabled-symbolic', 'Do not disturb'),
                setting('large', 'zoom-in-symbolic', 'Large text'),
                setting('contrast', 'display-brightness-symbolic', 'High contrast'),
                setting('osk', 'input-keyboard-symbolic', 'Keyboard'),
                setting('reader', 'audio-speakers-symbolic', 'Screen reader'),
            ],
        ];
    }

    _buildControlsPage() {
        const VERTICAL = Clutter.Orientation.VERTICAL;
        this._ctlPage = new St.BoxLayout({style_class: 'pixelperch-page pixelperch-ctlpage', x_expand: true, visible: false});
        this._ctlTab = 0;
        this._ctlVol = 0;
        this._ctlBright = 0;

        // a card with an icon in a circle, a title, the value and a slider
        const slider = (iconName, title, onClickIcon, key, onValue) => {
            const icon = new St.Icon({icon_name: iconName, icon_size: 16});
            const circle = new St.Button({style_class: 'pixelperch-ctlcircle', child: icon, can_focus: false});
            if (onClickIcon)
                this._connect(circle, 'clicked', onClickIcon);
            const value = new St.Label({style_class: 'pixelperch-ctlvalue', y_align: Clutter.ActorAlign.CENTER});
            const head = new St.BoxLayout({style_class: 'pixelperch-ctlhead', x_expand: true});
            head.add_child(circle);
            head.add_child(new St.Label({text: title, style_class: 'pixelperch-ctltitle', x_expand: true, y_align: Clutter.ActorAlign.CENTER}));
            head.add_child(value);
            const area = new St.DrawingArea({style_class: 'pixelperch-ctlslider', reactive: true, x_expand: true});
            this._connect(area, 'repaint', () => this._paintCtlSlider(area, key));
            this._dragSlider(area, `ctl-${key}`, onValue);
            this._connect(area, 'scroll-event', (_a, event) => {
                const notches = this._wheelNotches(event);
                if (notches === 0 || !area.reactive)
                    return Clutter.EVENT_PROPAGATE;
                const now = key === 'vol' ? this._ctlVol : this._ctlBright;
                onValue(Math.min(1, Math.max(0, now - notches * 0.05)), true);   // up is more
                return Clutter.EVENT_STOP;
            });
            const card = new St.BoxLayout({style_class: 'pixelperch-wcard pixelperch-ctlcard', orientation: VERTICAL});
            card.add_child(head);
            card.add_child(area);
            return {card, icon, value, area};
        };

        this._cVolume = slider('audio-volume-high-symbolic', this._('Volume'), () => this._ctl?.toggleMute(), 'vol', (f, done) => {
            this._ctlVol = f;
            this._ctl?.setVolume(f);
            this._cVolume.area.queue_repaint();
            this._cVolume.value.text = `${Math.round(f * 100)}%`;
        });
        this._cOutputLabel = new St.Label({style_class: 'pixelperch-ctloutputlabel', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        const outputBox = new St.BoxLayout({x_expand: true});
        outputBox.add_child(new St.Icon({icon_name: 'audio-speakers-symbolic', icon_size: 14, style_class: 'pixelperch-ctloutputicon'}));
        outputBox.add_child(this._cOutputLabel);
        this._cOutput = new St.Button({style_class: 'pixelperch-ctloutput', child: outputBox, can_focus: false, x_expand: true});
        this._connect(this._cOutput, 'clicked', () => this._ctl?.nextOutput());
        this._cVolume.card.add_child(this._cOutput);

        this._cBright = slider('display-brightness-symbolic', this._('Brightness'), null, 'bright', (f, done) => {
            f = Math.max(0.05, f);   // as the controller: never to a black screen
            this._ctlBright = f;
            this._ctl?.setBrightness(f * 100);
            this._cBright.area.queue_repaint();
            this._cBright.value.text = `${Math.round(f * 100)}%`;
        });

        this._cBatteryIcon = new St.Icon({icon_name: 'battery-level-100-symbolic', icon_size: 16, style_class: 'pixelperch-ctlbattery'});
        this._cBatteryLabel = new St.Label({style_class: 'pixelperch-ctlbatterylabel', y_align: Clutter.ActorAlign.CENTER});
        this._cBattery = new St.BoxLayout({x_expand: true, visible: false});
        this._cBattery.add_child(this._cBatteryIcon);
        this._cBattery.add_child(this._cBatteryLabel);
        const foot = new St.BoxLayout({style_class: 'pixelperch-ctlfoot', x_expand: true});
        foot.add_child(this._cBattery);
        foot.add_child(new St.Widget({x_expand: true}));
        foot.add_child(this._iconButton('emblem-system-symbolic', () => this._openPanel(''), 16));

        const left = new St.BoxLayout({style_class: 'pixelperch-ctlleft', orientation: VERTICAL});
        left.add_child(this._cVolume.card);
        left.add_child(this._cBright.card);
        left.add_child(foot);

        // the tiles: two pages of six, three to a row
        this._cTiles = [];
        this._cGrids = [];
        const grids = new St.BoxLayout({x_expand: true, y_expand: true});
        this._ctlModel = null;   // built when the controller exists (its state is read by the tiles)
        this._cGridBox = grids;
        this._cDots = new St.BoxLayout({orientation: VERTICAL, style_class: 'pixelperch-ctldots', y_align: Clutter.ActorAlign.CENTER});
        this._cDotButtons = [0, 1].map(i => {
            const dot = new St.Button({style_class: 'pixelperch-ctldot', can_focus: false});
            this._connect(dot, 'clicked', () => this._controlsPager(i));
            this._cDots.add_child(dot);
            return dot;
        });
        const right = new St.BoxLayout({style_class: 'pixelperch-ctlright', x_expand: true, reactive: true});
        right.add_child(grids);
        right.add_child(this._cDots);
        this._ctlWheel = 0;
        this._connect(right, 'scroll-event', (_a, event) => {
            const notches = this._wheelNotches(event);
            if (notches === 0)
                return Clutter.EVENT_PROPAGATE;
            // a notch turns the page; a finger on a touchpad adds up to one
            this._ctlWheel = Math.sign(this._ctlWheel) === Math.sign(notches) ? this._ctlWheel + notches : notches;
            if (this._ctlWheel >= 1) {
                this._ctlWheel = 0;
                this._controlsPager(1);
            } else if (this._ctlWheel <= -1) {
                this._ctlWheel = 0;
                this._controlsPager(0);
            }
            return Clutter.EVENT_STOP;
        });

        this._ctlPage.add_child(left);
        this._ctlPage.add_child(right);
    }

    /** The tiles are made the first time the page opens, when there is a controller to ask. */
    _makeControlTiles() {
        const VERTICAL = Clutter.Orientation.VERTICAL;
        this._ctlModel = this._controlTiles();
        this._ctlModel.forEach((tiles, pageIndex) => {
            const grid = new St.BoxLayout({orientation: VERTICAL, style_class: 'pixelperch-ctlgrid', x_expand: true, visible: pageIndex === 0});
            for (let r = 0; r < 2; r++) {
                const row = new St.BoxLayout({style_class: 'pixelperch-ctlrow', x_expand: true});
                for (const model of tiles.slice(r * 3, r * 3 + 3)) {
                    const icon = new St.Icon({icon_name: model.icon, icon_size: 20, x_expand: true, x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER});
                    const main = new St.Button({style_class: 'pixelperch-ctlmain', child: icon, x_expand: true, y_expand: true, can_focus: false});
                    this._connect(main, 'clicked', () => {
                        if (model.ok())
                            model.toggle();
                    });
                    const box = new St.BoxLayout({style_class: 'pixelperch-ctltile'});
                    box.add_child(main);
                    if (model.chevron) {
                        if (!model.plain)
                            box.add_child(new St.Widget({style_class: 'pixelperch-ctldivider', y_expand: true}));
                        const chevron = new St.Button({
                            style_class: 'pixelperch-ctlchevron', child: new St.Icon({icon_name: 'go-next-symbolic', icon_size: 12}),
                            can_focus: false, y_expand: true,
                        });
                        this._connect(chevron, 'clicked', () => model.chevron());
                        box.add_child(chevron);
                    }
                    const label = new St.Label({style_class: 'pixelperch-ctltilelabel', x_align: Clutter.ActorAlign.CENTER});
                    label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                    const cell = new St.BoxLayout({orientation: VERTICAL, style_class: 'pixelperch-ctlcell', x_expand: true});
                    cell.add_child(box);
                    cell.add_child(label);
                    row.add_child(cell);
                    this._cTiles.push({model, box, label});
                }
                grid.add_child(row);
            }
            this._cGridBox.add_child(grid);
            this._cGrids.push(grid);
        });
    }

    _enterControls() {
        if (!this._ctl)
            this._ctl = new Controls(() => this._renderControls(), this._cancellable, {shell: Main});
        if (!this._ctlModel)
            this._makeControlTiles();
        this._ctl.start();
        this._ctl.refresh();
        this._renderControls();
    }

    _controlsPager(index) {
        this._ctlTab = index;
        this._cGrids.forEach((grid, i) => {
            grid.visible = i === index;
        });
        this._cDotButtons.forEach((dot, i) => {
            if (i === index)
                dot.add_style_class_name('active');
            else
                dot.remove_style_class_name('active');
        });
    }

    /**
     * How far a scroll event asks to go, in wheel notches: +1 is one notch down or right, -1 one up
     * or left. On Wayland a wheel often comes as a "smooth" event, not as UP/DOWN.
     */
    _wheelNotches(event) {
        const direction = event.get_scroll_direction();
        if (direction === Clutter.ScrollDirection.UP || direction === Clutter.ScrollDirection.LEFT)
            return -1;
        if (direction === Clutter.ScrollDirection.DOWN || direction === Clutter.ScrollDirection.RIGHT)
            return 1;
        if (direction !== Clutter.ScrollDirection.SMOOTH)
            return 0;
        const [dx, dy] = event.get_scroll_delta();
        const delta = Math.abs(dy) >= Math.abs(dx) ? dy : dx;
        if (delta === 0)
            return 0;
        let wheel = false;
        try {
            wheel = event.get_scroll_source() === Clutter.ScrollSource.WHEEL;
        } catch (e) {
            // not told: taken as a finger
        }
        return wheel ? Math.sign(delta) : delta / 8;   // a finger moves in small steps
    }

    _openPanel(name) {
        try {
            const app = Gio.AppInfo.create_from_commandline(`gnome-control-center ${name}`.trim(), 'Settings', Gio.AppInfoCreateFlags.NONE);
            app.launch([], global.create_app_launch_context(0, -1));
        } catch (e) {
            log(`PixelPerch: could not open Settings (${name}): ${e.message}`);
        }
    }

    _paintCtlSlider(area, key) {
        const frac = key === 'vol' ? this._ctlVol : this._ctlBright;
        const enabled = area.reactive;
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        const x = 7 + frac * (w - 14);
        const mid = h / 2;
        cr.setLineCap(1);
        cr.setLineWidth(4);
        cr.setSourceRGBA(1, 1, 1, 0.22);
        cr.moveTo(x, mid);
        cr.lineTo(w - 4, mid);
        cr.stroke();
        cr.setSourceRGBA(0.133, 0.827, 0.933, enabled ? 1 : 0.4);
        cr.moveTo(4, mid);
        cr.lineTo(x, mid);
        cr.stroke();
        cr.setSourceRGBA(1, 1, 1, enabled ? 1 : 0.5);
        cr.arc(x, mid, 7, 0, 2 * Math.PI);
        cr.fill();
        cr.$dispose();
    }

    _renderControls() {
        if (!this._actor || this._gone || !this._ctl || !this._ctlModel)
            return;
        const c = this._ctl;

        // volume
        const v = c.volume;
        if (this._dragging !== 'ctl-vol') {
            this._ctlVol = v.muted ? 0 : v.frac;
            this._cVolume.value.text = !v.ok ? '—' : v.muted ? this._('Muted') : `${Math.round(v.frac * 100)}%`;
        }
        this._cVolume.icon.icon_name = !v.ok || v.muted || v.frac === 0 ? 'audio-volume-muted-symbolic'
            : v.frac < 0.34 ? 'audio-volume-low-symbolic' : v.frac < 0.67 ? 'audio-volume-medium-symbolic' : 'audio-volume-high-symbolic';
        this._cVolume.area.reactive = v.ok;
        this._cVolume.area.queue_repaint();
        this._cOutputLabel.text = v.device || this._('Speakers');
        this._cOutput.reactive = v.outputs > 1;
        this._cOutput.opacity = v.ok ? 255 : 120;

        // brightness
        const b = c.brightness;
        if (this._dragging !== 'ctl-bright') {
            this._ctlBright = b.percent / 100;
            this._cBright.value.text = b.ok ? `${b.percent}%` : this._('No backlight');
        }
        this._cBright.area.reactive = b.ok;
        this._cBright.area.queue_repaint();
        this._cBright.card.opacity = b.ok ? 255 : 150;

        // battery
        const bat = c.battery;
        this._cBattery.visible = bat.ok;
        if (bat.ok) {
            this._cBatteryLabel.text = `${bat.percent}%`;
            const level = Math.min(100, Math.max(0, Math.round(bat.percent / 10) * 10));
            this._cBatteryIcon.icon_name = `battery-level-${level}${bat.charging ? '-charging' : ''}-symbolic`;
        }

        // tiles
        for (const tile of this._cTiles) {
            const ok = tile.model.ok();
            tile.label.text = tile.model.label();
            if (ok && tile.model.on())
                tile.box.add_style_class_name('on');
            else
                tile.box.remove_style_class_name('on');
            tile.box.opacity = ok ? 255 : 110;
        }
        this._controlsPager(this._ctlTab);
    }

    // ---- the glass -----------------------------------------------------------------
    //
    // The open island is a see-through panel with what is behind it blurred
    // (Shell.BlurEffect). The blur is built once, on first use, and only on the
    // island while it is open. If the shell has no such effect (or the setting
    // glass-blur is off) the panel is simply more opaque.

    _makeBlur() {
        const effect = new Shell.BlurEffect({mode: Shell.BlurMode.BACKGROUND});
        let names = [];
        try {
            names = effect.constructor.list_properties().map(p => p.get_name());
        } catch (e) {
            // unknown: the defaults stay
        }
        if (!this._blurLogged) {
            this._blurLogged = true;
            log(`PixelPerch: blur effect properties: ${names.join(', ')}`);
        }
        if (names.includes('sigma'))
            effect.sigma = BLUR_SIGMA;
        else if (names.includes('radius'))
            effect.radius = BLUR_SIGMA * 2;
        if (names.includes('brightness'))
            effect.brightness = BLUR_BRIGHTNESS;
        return effect;
    }

    /**
     * The blur paints the whole rectangle of the actor it is on, which showed as
     * square dark patches behind the rounded bottom corners. So it is not on the
     * island itself but on two plain actors behind it, glued to the island's size:
     * one over the whole width down to where the corners start, and one under it
     * between the corners. The two corner squares stay unblurred (only see-through).
     */
    _glassReady() {
        if (this._glassTop !== undefined)
            return this._glassTop !== null;
        this._glassTop = null;
        const made = [];
        try {
            if (!this._settings.get_boolean('glass-blur'))
                return false;
            const source = this._actor;
            const radius = Math.ceil(26 * this._scale());
            const backing = () => {
                const actor = new St.Widget({style: 'background-color: rgba(0, 0, 0, 0.01);', reactive: false, opacity: 0});
                actor.add_effect_with_name('pixelperch-glass', this._makeBlur());
                return actor;
            };
            const bind = (actor, coordinate, offset) =>
                actor.add_constraint(new Clutter.BindConstraint({source, coordinate, offset}));
            const top = backing();
            bind(top, Clutter.BindCoordinate.X, 0);
            bind(top, Clutter.BindCoordinate.Y, 0);
            bind(top, Clutter.BindCoordinate.WIDTH, 0);
            bind(top, Clutter.BindCoordinate.HEIGHT, -radius);
            const bottom = backing();
            bottom.set_height(radius);
            bind(bottom, Clutter.BindCoordinate.X, radius);
            bind(bottom, Clutter.BindCoordinate.WIDTH, -2 * radius);
            bottom.add_constraint(new Clutter.AlignConstraint({source, align_axis: Clutter.AlignAxis.Y_AXIS, factor: 1.0}));
            for (const actor of [top, bottom]) {
                this._addGlassChrome(actor);
                made.push(actor);
                // below the island: it was added to the chrome first
                Main.layoutManager.uiGroup.set_child_below_sibling(actor, this._actor);
            }
            this._glassTop = top;
            this._glassBottom = bottom;
            return true;
        } catch (e) {
            log(`PixelPerch: no blur (${e.message}); the panel is just see-through`);
            for (const actor of made) {
                try {
                    Main.layoutManager.removeChrome(actor);
                    actor.destroy();
                } catch (_e) {
                    // already gone
                }
            }
            return false;
        }
    }

    _addGlassChrome(actor) {
        try {
            Main.layoutManager.addTopChrome(actor, {trackFullscreen: true});
        } catch (e) {
            actor.get_parent()?.remove_child(actor);
            Main.layoutManager.addTopChrome(actor, {});
        }
    }

    _setShown(shown) {
        this._actor.visible = shown;
        for (const glass of [this._glassTop, this._glassBottom])
            if (glass)
                glass.visible = shown;
    }

    _setGlass(on) {
        if (!this._actor || this._gone)
            return;
        if (on) {
            const ready = this._glassReady();
            if (ready) {
                for (const glass of [this._glassTop, this._glassBottom]) {
                    glass.remove_all_transitions();
                    glass.ease({opacity: 255, duration: 120, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
                }
                this._actor.remove_style_class_name('flat');
            } else {
                this._actor.add_style_class_name('flat');
            }
        } else {
            for (const glass of [this._glassTop, this._glassBottom]) {
                if (!glass)
                    continue;
                glass.remove_all_transitions();
                glass.opacity = 0;
            }
        }
    }

    // ---- the notifications page ------------------------------------------------------
    //
    // The shell keeps every notification that is waiting in its message tray (the list
    // that the date menu shows). The page reads that list, so nothing is stored here:
    // dismissing a card dismisses the real notification. The shell's tray API has changed
    // between versions, so every access is checked and a failure is written to the log.

    _buildNotifPage() {
        const VERTICAL = Clutter.Orientation.VERTICAL;
        this._notifPage = new St.BoxLayout({style_class: 'pixelperch-page pixelperch-notifpage', orientation: VERTICAL, x_expand: true, visible: false});
        this._notifItems = [];
        this._notifSig = '';
        this._notifArmed = null;

        const title = new St.Label({text: this._('Notifications'), style_class: 'pixelperch-ntitle', y_align: Clutter.ActorAlign.CENTER});
        this._notifCount = new St.Label({text: '0', style_class: 'pixelperch-ncount', y_align: Clutter.ActorAlign.CENTER});
        this._notifClear = new St.Button({
            label: this._('Clear all'),
            style_class: 'pixelperch-nclear',
            can_focus: false,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._connect(this._notifClear, 'clicked', () => this._clearNotifs());
        const header = new St.BoxLayout({style_class: 'pixelperch-nheader', x_expand: true});
        header.add_child(title);
        header.add_child(this._notifCount);
        header.add_child(new St.Widget({x_expand: true}));
        header.add_child(this._notifClear);

        this._notifList = new St.BoxLayout({style_class: 'pixelperch-nlist', orientation: VERTICAL, x_expand: true});
        this._notifScroll = new St.ScrollView({
            style_class: 'pixelperch-nscroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            x_expand: true,
            y_expand: true,
        });
        this._notifScroll.add_child(this._notifList);

        this._notifPage.add_child(header);
        this._notifPage.add_child(this._notifScroll);
    }

    _enterNotifs() {
        this._startNotifs();
        this._renderNotifs(true);
    }

    /** Listens to the message tray, once: sources come and go, and each one reports its notifications. */
    _startNotifs() {
        if (this._notifStarted)
            return;
        this._notifStarted = true;
        const tray = Main.messageTray;
        if (!tray) {
            log('PixelPerch: no message tray found; the Notifications page stays empty');
            return;
        }
        const listen = (object, signal, callback) => {
            try {
                this._notifIds.push([object, object.connect(signal, callback)]);
            } catch (e) {
                log(`PixelPerch: notifications: cannot listen to "${signal}": ${e.message}`);
            }
        };
        this._notifListen = listen;
        listen(tray, 'source-added', (_t, source) => {
            this._watchSource(source);
            this._queueNotifs();
        });
        listen(tray, 'source-removed', () => this._queueNotifs());
        for (const source of this._traySources())
            this._watchSource(source);
        const names = this._traySources().length;
        log(`PixelPerch: notifications: ${names} source(s) in the message tray`);
    }

    _watchSource(source) {
        if (!source || this._notifWatched.has(source))
            return;
        this._notifWatched.add(source);
        this._notifListen(source, 'notification-added', () => this._queueNotifs());
        this._notifListen(source, 'notification-removed', () => this._queueNotifs());
    }

    _traySources() {
        const tray = Main.messageTray;
        try {
            if (typeof tray?.getSources === 'function')
                return [...tray.getSources()];
            if (tray?._sources instanceof Map)
                return [...tray._sources.keys()];
            if (Array.isArray(tray?._sources))
                return [...tray._sources];
        } catch (e) {
            log(`PixelPerch: notifications: cannot list the sources: ${e.message}`);
        }
        return [];
    }

    _stopNotifs() {
        for (const [object, id] of this._notifIds) {
            try {
                object.disconnect(id);
            } catch (e) {
                // the source is gone already
            }
        }
        this._notifIds = [];
        this._notifWatched = new Set();
        this._notifStarted = false;
    }

    /** What is waiting now: [{group, title, body, at, source, notification}]. */
    _collectNotifs() {
        const items = [];
        for (const source of this._traySources()) {
            let group = '';
            try {
                group = plainText(source.title ?? source.name ?? '');
                for (const n of [...(source.notifications ?? [])]) {
                    let at = Date.now();
                    try {
                        const unix = n.datetime?.to_unix?.();
                        if (unix)
                            at = unix * 1000;
                    } catch (e) {
                        // no time: it counts as new
                    }
                    items.push({
                        group: group || this._('Notifications'),
                        title: plainText(n.title),
                        body: plainText(n.body),
                        at,
                        source,
                        notification: n,
                    });
                }
            } catch (e) {
                log(`PixelPerch: notifications: cannot read "${group}": ${e.message}`);
            }
        }
        return items;
    }

    /** Signals come in bursts: one redraw for all of them. */
    _queueNotifs() {
        if (!this._actor || this._gone || this._page !== 'notifications' || this._notifQueued)
            return;
        this._notifQueued = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
            this._notifQueued = 0;
            this._renderNotifs(false);
            return GLib.SOURCE_REMOVE;
        });
    }

    _renderNotifs(force) {
        if (!this._actor || this._gone || !this._notifList)
            return;
        const items = this._collectNotifs();
        const signature = items.map(i => `${i.group}|${i.title}|${i.body}|${i.at}|${this._age(i.at)}`).join('\n') +
            `#${this._notifArmed ?? ''}`;
        if (!force && signature === this._notifSig)
            return;
        this._notifSig = signature;
        this._notifItems = items;
        this._notifCount.text = `${items.length}`;
        this._notifClear.reactive = items.length > 0;
        this._notifClear.opacity = items.length > 0 ? 255 : 110;
        this._notifList.destroy_all_children();

        if (items.length === 0) {
            this._notifList.add_child(new St.Label({text: this._('No notifications'), style_class: 'pixelperch-search-hint'}));
            return;
        }
        for (const {group, items: inside} of groupNotifications(items)) {
            this._notifList.add_child(new St.Label({text: group, style_class: 'pixelperch-ngroup'}));
            for (const item of inside)
                this._notifList.add_child(this._notifCard(item));
        }
    }

    _notifCard(item) {
        const VERTICAL = Clutter.Orientation.VERTICAL;
        const card = new St.BoxLayout({style_class: 'pixelperch-ncard', x_expand: true});

        const title = new St.Label({text: item.title, style_class: 'pixelperch-ncardtitle'});
        title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        const text = new St.BoxLayout({orientation: VERTICAL, x_expand: true});
        text.add_child(title);
        if (item.body) {
            const body = new St.Label({text: item.body, style_class: 'pixelperch-ncardbody'});
            body.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            text.add_child(body);
        }
        // clicking the text opens what the notification is about
        const open = new St.Button({child: text, style_class: 'pixelperch-ncardtext', x_expand: true, can_focus: false});
        this._connect(open, 'clicked', () => this._openNotif(item));

        const age = new St.Label({text: this._age(item.at), style_class: 'pixelperch-nage', y_align: Clutter.ActorAlign.CENTER});
        const key = `${item.group}`;
        const mute = new St.Button({
            style_class: 'pixelperch-nbutton',
            child: new St.Icon({icon_name: 'notifications-disabled-symbolic', icon_size: 14}),
            can_focus: false,
            y_align: Clutter.ActorAlign.CENTER,
        });
        if (this._notifArmed === key)
            mute.add_style_class_name('armed');
        this._connect(mute, 'clicked', () => this._muteApp(item));
        const dismiss = new St.Button({
            style_class: 'pixelperch-nbutton',
            child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 12}),
            can_focus: false,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._connect(dismiss, 'clicked', () => this._dismissNotif(item));

        card.add_child(open);
        card.add_child(age);
        card.add_child(mute);
        card.add_child(dismiss);
        return card;
    }

    _dismissNotif(item) {
        try {
            item.notification.destroy();
        } catch (e) {
            log(`PixelPerch: notifications: cannot dismiss: ${e.message}`);
        }
        this._renderNotifs(false);
    }

    _openNotif(item) {
        try {
            item.notification.activate();
        } catch (e) {
            log(`PixelPerch: notifications: cannot open: ${e.message}`);
            return;
        }
        this.close();
    }

    _clearNotifs() {
        for (const item of this._collectNotifs()) {
            try {
                item.notification.destroy();
            } catch (e) {
                log(`PixelPerch: notifications: cannot dismiss: ${e.message}`);
            }
        }
        this._renderNotifs(false);
    }

    /**
     * Turns the app's notifications off, as GNOME Settings does (Notifications > the app >
     * off). Two clicks within three seconds: the first one marks the bell red. To turn
     * them on again, use GNOME Settings.
     */
    _muteApp(item) {
        const key = `${item.group}`;
        if (this._notifArmed !== key) {
            this._notifArmed = key;
            if (this._notifArmTimer)
                GLib.source_remove(this._notifArmTimer);
            this._notifArmTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 3000, () => {
                this._notifArmTimer = 0;
                this._notifArmed = null;
                this._renderNotifs(false);
                return GLib.SOURCE_REMOVE;
            });
            this._renderNotifs(false);
            return;
        }
        this._notifArmed = null;
        const source = item.source;
        let appId = '';
        try {
            appId = source.policy?.id ?? source.app?.get_id?.() ?? source._appId ?? '';
        } catch (e) {
            // no id: reported below
        }
        appId = String(appId).replace(/\.desktop$/, '');
        const schema = 'org.gnome.desktop.notifications.application';
        if (!appId || !Gio.SettingsSchemaSource.get_default()?.lookup(schema, true)) {
            log(`PixelPerch: notifications: cannot mute "${item.group}" (app id "${appId}", schema ${schema})`);
            this._renderNotifs(true);
            return;
        }
        try {
            const settings = new Gio.Settings({
                schema_id: schema,
                path: `/org/gnome/desktop/notifications/application/${canonicalAppId(appId)}/`,
            });
            settings.set_string('application-id', `${appId}.desktop`);
            settings.set_boolean('enable', false);
            Gio.Settings.sync();
        } catch (e) {
            log(`PixelPerch: notifications: cannot mute "${item.group}": ${e.message}`);
            this._renderNotifs(true);
            return;
        }
        for (const other of this._collectNotifs()) {
            if (other.source !== source)
                continue;
            try {
                other.notification.destroy();
            } catch (e) {
                log(`PixelPerch: notifications: cannot dismiss: ${e.message}`);
            }
        }
        this._renderNotifs(true);
    }

    /** Ages move on while the page is open: look again every 20 seconds (the redraw is skipped if nothing changed). */
    _syncNotifs() {
        const wanted = this._isOpen && this._page === 'notifications';
        if (wanted && !this._notifTimer) {
            this._notifTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 20000, () => {
                this._renderNotifs(false);
                return GLib.SOURCE_CONTINUE;
            });
        } else if (!wanted && this._notifTimer) {
            GLib.source_remove(this._notifTimer);
            this._notifTimer = 0;
        }
    }

    // ---- screen time ------------------------------------------------------------------
    //
    // The shell knows which window has the focus, so the extension itself counts: every
    // ten seconds, and whenever the focus changes, the time since the last count goes to
    // the app in front. Nothing is counted while the screen is locked, in the Overview or
    // after two minutes without a key or mouse movement. "Background" is time an app was
    // playing media (MPRIS) while another window was in front. The numbers are kept in
    // ~/.local/share/pixelperch/screentime.json (readable by you only) for 35 days.

    _screenTimeOn() {
        // reading a key the installed schema doesn't have would stop the shell: look first
        // (an update that only copied the extension files has the old schema)
        try {
            if (!this._settings?.settings_schema?.has_key('screen-time'))
                return false;
            return this._settings.get_boolean('screen-time');
        } catch (e) {
            return false;
        }
    }

    _startScreenTime() {
        if (this._stLog || !this._screenTimeOn())
            return;
        this._stLog = new UsageLog();
        this._stLoaded = false;
        this._stNoSave = false;
        this._stTicks = 0;
        this._stDesktop = new Map();
        const path = usagePath();
        loadUsage(path, this._cancellable, (loaded, error) => {
            if (!this._stLog)
                return;   // switched off while the file was read
            if (loaded) {
                this._stLog.merge(loaded);
            } else if (error instanceof SyntaxError) {
                // keep the unreadable file, and start a new one
                try {
                    Gio.File.new_for_path(path).move(Gio.File.new_for_path(`${path}.bad`), Gio.FileCopyFlags.OVERWRITE, null, null);
                    log(`PixelPerch: screen time: ${path} was not readable; kept as ${path}.bad`);
                } catch (e) {
                    this._stNoSave = true;
                    log(`PixelPerch: screen time: ${path} is not readable and can't be moved: ${e.message}`);
                }
            } else {
                this._stNoSave = true;   // better to count only until the logout than to replace what we couldn't read
                log(`PixelPerch: screen time: cannot read ${path}: ${error?.message}`);
            }
            this._stLoaded = true;
            this._renderScreenTime();
        });
        this._stTracker = Shell.WindowTracker.get_default();
        this._stFocus = this._stAppId(this._stTracker.focus_app);
        this._stSince = GLib.get_monotonic_time();
        this._stFocusSignal = this._stTracker.connect('notify::focus-app', () => {
            this._stFlush();
            this._stFocus = this._stAppId(this._stTracker?.focus_app);
        });
        this._stTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, ST_TICK_S, () => {
            this._stTick();
            return GLib.SOURCE_CONTINUE;
        });
    }

    /** Stops counting (the setting was turned off, or the shell is going away); what was counted is written first. */
    _stopScreenTime(sync) {
        if (!this._stLog)
            return;
        this._stFlush();
        this._stSave(sync);
        if (this._stFocusSignal && this._stTracker) {
            this._stTracker.disconnect(this._stFocusSignal);
        }
        this._stFocusSignal = 0;
        this._stTracker = null;
        if (this._stTimer) {
            GLib.source_remove(this._stTimer);
            this._stTimer = 0;
        }
        this._stLog = null;
        this._stDesktop = new Map();
    }

    /** The id of an app, or null for a window without a desktop file (those have no stable name). */
    _stAppId(app) {
        let id = null;
        try {
            id = app?.get_id?.() ?? null;
        } catch (e) {
            // no app
        }
        return id && !id.startsWith('window:') ? id : null;
    }

    _stActive() {
        try {
            if (Main.screenShield?.locked || Main.overview?.visible)
                return false;
            return global.backend.get_core_idle_monitor().get_idletime() < ST_IDLE_MS;
        } catch (e) {
            return true;
        }
    }

    _stTick() {
        this._stFlush();
        this._stTicks++;
        if (this._stTicks % 6 === 0)
            this._stSave(false);
    }

    /** Gives the time since the last count to the app in front (and to what played in the background). */
    _stFlush() {
        if (!this._stLog)
            return;
        const now = GLib.get_monotonic_time();
        const seconds = Math.min((now - this._stSince) / 1e6, 30);   // a long gap (suspend) is not counted
        this._stSince = now;
        if (!(seconds > 0))
            return;
        const day = usageDayKey(new Date());
        if (this._stFocus && this._stActive())
            this._stLog.add(day, this._stFocus, seconds, 'fg');
        for (const id of this._stPlayingIds()) {
            if (id !== this._stFocus)
                this._stLog.add(day, id, seconds, 'bg');
        }
        this._stDirty = true;
    }

    /** The desktop ids of the apps playing media now. */
    _stPlayingIds() {
        const ids = new Set();
        for (const [name, entry] of this._players ?? []) {
            if (!entry || entry.proxy.get_cached_property('PlaybackStatus')?.unpack() !== 'Playing')
                continue;
            const id = this._stDesktopId(name);
            if (id)
                ids.add(id);
        }
        return ids;
    }

    /** Which app a media player is (its DesktopEntry), asked once per player. */
    _stDesktopId(name) {
        if (this._stDesktop.has(name))
            return this._stDesktop.get(name);
        this._stDesktop.set(name, null);   // asking
        Gio.DBus.session.call(
            name, MPRIS_PATH, 'org.freedesktop.DBus.Properties', 'Get',
            new GLib.Variant('(ss)', ['org.mpris.MediaPlayer2', 'DesktopEntry']), new GLib.VariantType('(v)'),
            Gio.DBusCallFlags.NONE, 2000, this._cancellable,
            (conn, res) => {
                try {
                    const [entry] = conn.call_finish(res).recursiveUnpack();
                    const id = `${String(entry).replace(/\.desktop$/, '')}.desktop`;
                    if (entry && this._stDesktop && Shell.AppSystem.get_default().lookup_app(id))
                        this._stDesktop.set(name, id);
                } catch (e) {
                    // a player without a desktop entry can't be named: it isn't counted
                }
            });
        return null;
    }

    _stSave(sync) {
        if (!this._stLog || !this._stLoaded || this._stNoSave || !(this._stDirty || this._stForceSave))
            return;
        this._stLog.prune(new Date());
        this._stDirty = false;
        this._stForceSave = false;
        try {
            if (sync) {
                saveUsageSync(this._stLog, usagePath());
            } else {
                saveUsage(this._stLog, usagePath(), null, error => {
                    if (error) {
                        this._stDirty = true;
                        log(`PixelPerch: screen time: cannot save: ${error.message}`);
                    }
                });
            }
        } catch (e) {
            this._stDirty = true;
            log(`PixelPerch: screen time: cannot save: ${e.message}`);
        }
    }

    _buildScreenTimePage() {
        const VERTICAL = Clutter.Orientation.VERTICAL;
        this._stPage = new St.BoxLayout({style_class: 'pixelperch-page pixelperch-stpage', x_expand: true, visible: false});
        this._stMode = 'day';      // 'day' (one of the seven) or 'week'
        this._stDay = 6;           // which of the seven days: 6 is today
        this._stArmed = false;

        const pill = (label, mode) => {
            const button = new St.Button({label: this._(label), style_class: 'pixelperch-stpill', can_focus: false});
            this._connect(button, 'clicked', () => {
                this._stMode = mode;
                if (mode === 'day')
                    this._stDay = 6;
                this._renderScreenTime();
            });
            return button;
        };
        this._stToday = pill('Today', 'day');
        this._stWeek = pill('7 days', 'week');
        this._stTrash = this._iconButton('user-trash-symbolic', () => this._clearScreenTime(), 16);
        const pills = new St.BoxLayout({style_class: 'pixelperch-stpills', x_expand: true});
        pills.add_child(this._stToday);
        pills.add_child(this._stWeek);
        pills.add_child(new St.Widget({x_expand: true}));
        pills.add_child(this._stTrash);

        this._stTotal = new St.Label({text: '0 min', style_class: 'pixelperch-sttotal'});
        this._stDate = new St.Label({text: '', style_class: 'pixelperch-stdate'});
        this._stChart = new St.BoxLayout({style_class: 'pixelperch-stchart', x_expand: true});

        const left = new St.BoxLayout({style_class: 'pixelperch-stleft', orientation: VERTICAL});
        left.add_child(pills);
        left.add_child(this._stTotal);
        left.add_child(this._stDate);
        left.add_child(this._stChart);

        this._stList = new St.BoxLayout({style_class: 'pixelperch-stlist', orientation: VERTICAL, x_expand: true});
        this._stScroll = new St.ScrollView({
            style_class: 'pixelperch-stscroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            x_expand: true,
            y_expand: true,
        });
        this._stScroll.add_child(this._stList);

        this._stPage.add_child(left);
        this._stPage.add_child(this._stScroll);
    }

    _enterScreenTime() {
        this._stFlush();
        this._renderScreenTime();
    }

    _stAppInfo(id) {
        try {
            const app = Shell.AppSystem.get_default().lookup_app(id);
            if (app)
                return {name: app.get_name(), gicon: app.get_icon()};
        } catch (e) {
            // not installed any more
        }
        return {name: id.replace(/\.desktop$/, ''), gicon: null};
    }

    _renderScreenTime() {
        if (!this._actor || this._gone || !this._stPage)
            return;
        const VERTICAL = Clutter.Orientation.VERTICAL;
        const on = this._screenTimeOn();
        const usage = this._stLog ?? new UsageLog();
        const today = new Date();
        const keys = lastDayKeys(today, 7);
        const week = this._stMode === 'week';
        const picked = week ? keys : [keys[this._stDay]];

        for (const [button, active] of [[this._stToday, !week && this._stDay === 6], [this._stWeek, week]]) {
            if (active)
                button.add_style_class_name('active');
            else
                button.remove_style_class_name('active');
        }
        if (this._stArmed)
            this._stTrash.add_style_class_name('armed');
        else
            this._stTrash.remove_style_class_name('armed');

        this._stTotal.text = formatDuration(usage.total(picked));
        if (week) {
            this._stDate.text = this._('Last 7 days');
        } else {
            const [y, m, d] = keys[this._stDay].split('-').map(Number);
            this._stDate.text = GLib.DateTime.new_local(y, m, d, 0, 0, 0).format('%A %-d %B') ?? keys[this._stDay];
        }

        // the bars: one per day, the picked one (or all, for the week) in colour
        this._stChart.destroy_all_children();
        const totals = keys.map(key => usage.total([key]));
        const most = Math.max(...totals, 1);
        keys.forEach((key, i) => {
            const bar = new St.Widget({style_class: 'pixelperch-stbar'});
            bar.set_height(Math.max(4, Math.round(totals[i] / most * ST_BAR_MAX)));
            if (week || i === this._stDay)
                bar.add_style_class_name('on');
            const [y, m, d] = key.split('-').map(Number);
            const label = new St.Label({
                text: GLib.DateTime.new_local(y, m, d, 0, 0, 0).format('%a') ?? '',
                style_class: 'pixelperch-stdaylabel',
                x_align: Clutter.ActorAlign.CENTER,
            });
            if (i === 6)
                label.add_style_class_name('today');
            const column = new St.BoxLayout({orientation: VERTICAL, x_expand: true, y_expand: true});
            column.add_child(new St.Widget({y_expand: true}));
            column.add_child(bar);
            column.add_child(label);
            const button = new St.Button({child: column, style_class: 'pixelperch-stcolumn', x_expand: true, y_expand: true, can_focus: false});
            this._connect(button, 'clicked', () => {
                this._stMode = 'day';
                this._stDay = i;
                this._renderScreenTime();
            });
            this._stChart.add_child(button);
        });

        // the apps
        this._stList.destroy_all_children();
        if (!on) {
            this._stList.add_child(new St.Label({text: this._('Screen time is switched off'), style_class: 'pixelperch-search-hint'}));
            return;
        }
        const apps = usage.apps(picked).filter(app => app.fg + app.bg >= 30).slice(0, 20);
        if (apps.length === 0) {
            this._stList.add_child(new St.Label({text: this._('Nothing to show yet'), style_class: 'pixelperch-search-hint'}));
            return;
        }
        const longest = Math.max(...apps.map(app => app.fg), 1);
        for (const app of apps) {
            const info = this._stAppInfo(app.id);
            const icon = info.gicon
                ? new St.Icon({gicon: info.gicon, icon_size: 26, style_class: 'pixelperch-sticon', y_align: Clutter.ActorAlign.CENTER})
                : new St.Icon({icon_name: 'application-x-executable-symbolic', icon_size: 26, style_class: 'pixelperch-sticon', y_align: Clutter.ActorAlign.CENTER});
            const name = new St.Label({text: info.name, style_class: 'pixelperch-stname'});
            name.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            const fill = new St.Widget({style_class: 'pixelperch-stfill'});
            fill.set_width(app.fg > 0 ? Math.max(3, Math.round(app.fg / longest * ST_TRACK_W)) : 0);
            const track = new St.BoxLayout({style_class: 'pixelperch-sttrack'});
            track.add_child(fill);
            const middle = new St.BoxLayout({orientation: VERTICAL, x_expand: true});
            middle.add_child(name);
            middle.add_child(track);

            const right = new St.BoxLayout({orientation: VERTICAL, y_align: Clutter.ActorAlign.CENTER});
            right.add_child(new St.Label({text: formatDuration(app.fg), style_class: 'pixelperch-sttime', x_align: Clutter.ActorAlign.END}));
            if (app.bg >= 60)
                right.add_child(new St.Label({text: `+${formatDuration(app.bg)} ${this._('background')}`, style_class: 'pixelperch-stbg', x_align: Clutter.ActorAlign.END}));

            const row = new St.BoxLayout({style_class: 'pixelperch-strow', x_expand: true});
            row.add_child(icon);
            row.add_child(middle);
            row.add_child(right);
            this._stList.add_child(row);
        }
    }

    /** The bin: two clicks within three seconds, the first one turns it red. */
    _clearScreenTime() {
        if (!this._stArmed) {
            this._stArmed = true;
            if (this._stArmTimer)
                GLib.source_remove(this._stArmTimer);
            this._stArmTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 3000, () => {
                this._stArmTimer = 0;
                this._stArmed = false;
                this._renderScreenTime();
                return GLib.SOURCE_REMOVE;
            });
            this._renderScreenTime();
            return;
        }
        this._stArmed = false;
        if (this._stLog) {
            this._stLog.clear();
            this._stForceSave = true;
            this._stSave(false);
        }
        this._renderScreenTime();
    }

    /** While the page is open the numbers are looked at again every ten seconds. */
    _syncScreenTime() {
        const wanted = this._isOpen && this._page === 'screentime';
        if (wanted && !this._stPageTimer) {
            this._stPageTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, ST_TICK_S, () => {
                this._stFlush();
                this._renderScreenTime();
                return GLib.SOURCE_CONTINUE;
            });
        } else if (!wanted && this._stPageTimer) {
            GLib.source_remove(this._stPageTimer);
            this._stPageTimer = 0;
        }
    }

    _sizeFor(page) {
        if (page === 'home' || page === 'music' || page === 'search' || page === 'notes')
            return HOME_SIZE;
        if (page === 'clips')
            return CLIP_SIZE;
        if (page === 'sys')
            return SYS_SIZE;
        if (page === 'widgets')
            return WIDGETS_SIZE;
        if (page === 'wallpapers')
            return WALL_SIZE;
        if (page === 'controls')
            return CONTROLS_SIZE;
        if (page === 'notifications')
            return NOTIF_SIZE;
        if (page === 'screentime')
            return SCREENTIME_SIZE;
        return OPEN;
    }

    // ---- clipboard history ------------------------------------------------------
    //
    // The shell is the compositor, so it is told whenever the clipboard changes
    // (Meta.Selection "owner-changed") and can read it without a window of its
    // own. What is read goes to the daemon, which keeps the history (clips.json,
    // pictures as files in clips/). Copies a password manager marks as secret are
    // never read; the pause button stops the recording altogether.

    _startClipboard() {
        this._clipboard = St.Clipboard.get_default();
        try {
            this._selection = global.display.get_selection();
            this._selectionId = this._selection.connect('owner-changed', (_sel, type) => {
                if (type === Meta.SelectionType.SELECTION_CLIPBOARD)
                    this._clipChangedSoon();
            });
        } catch (e) {
            log(`PixelPerch: the clipboard cannot be watched: ${e.message}`);
        }
        this._loadClips();
    }

    _stopClipboard() {
        if (this._selection && this._selectionId) {
            this._selection.disconnect(this._selectionId);
            this._selectionId = 0;
        }
        this._selection = null;
    }

    /** Apps often set the clipboard several times in a row: the last one counts. */
    _clipChangedSoon() {
        if (this._clipPaused)
            return;
        if (this._clipTimer)
            GLib.source_remove(this._clipTimer);
        this._clipTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, CLIP_READ_MS, () => {
            this._clipTimer = 0;
            this._readClipboard();
            return GLib.SOURCE_REMOVE;
        });
    }

    _readClipboard() {
        const CLIPBOARD = St.ClipboardType.CLIPBOARD;
        let types = [];
        try {
            types = this._clipboard.get_mimetypes(CLIPBOARD);
        } catch (e) {
            log(`PixelPerch: clipboard types not read: ${e.message}`);
            return;
        }
        if (types.includes('x-kde-passwordManagerHint'))
            return;   // a password manager asked for this copy not to be kept
        const hasText = types.some(t => t === 'text/plain' || t === 'text/plain;charset=utf-8' || t === 'UTF8_STRING' || t === 'STRING');
        if (types.includes('text/uri-list')) {
            this._clipboard.get_content(CLIPBOARD, 'text/uri-list', (_c, bytes) => {
                const uris = new TextDecoder().decode(bytes?.get_data() ?? new Uint8Array())
                    .split(/\r?\n/).map(s => s.trim()).filter(s => s.startsWith('file://'));
                if (uris.length > 0)
                    this._clipAdd('file', uris.join('\n'), null);
                else if (hasText)
                    this._readClipText();
            });
        } else if (hasText) {
            this._readClipText();
        } else if (types.includes('image/png')) {
            this._clipboard.get_content(CLIPBOARD, 'image/png', (_c, bytes) => {
                const data = bytes?.get_data();
                if (data && data.length > 0 && data.length <= CLIP_MAX_IMAGE)
                    this._clipAdd('image', '', bytes);
            });
        }
    }

    _readClipText() {
        this._clipboard.get_text(St.ClipboardType.CLIPBOARD, (_c, text) => {
            if (!text || text.trim() === '')
                return;
            const link = /^https?:\/\/\S+$/.test(text.trim());
            this._clipAdd(link ? 'link' : 'text', link ? text.trim() : text, null);
        });
    }

    _clipAdd(kind, text, bytes) {
        const image = bytes
            ? GLib.Variant.new_from_bytes(new GLib.VariantType('ay'), bytes, true)
            : GLib.Variant.new_from_bytes(new GLib.VariantType('ay'), GLib.Bytes.new(new Uint8Array(0)), true);
        Gio.DBus.session.call(
            BUS_NAME, OBJ_PATH, IFACE, 'ClipAdd',
            GLib.Variant.new_tuple([GLib.Variant.new_string(kind), GLib.Variant.new_string(text), image]),
            new GLib.VariantType('(x)'),
            Gio.DBusCallFlags.NONE, 5000, this._cancellable,
            (conn, res) => {
                try {
                    conn.call_finish(res);
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        log(`PixelPerch: clipboard item not kept: ${e.message}`);
                    return;
                }
                if (this._page === 'clips')
                    this._loadClips();
            });
    }

    _loadClips() {
        Gio.DBus.session.call(
            BUS_NAME, OBJ_PATH, IFACE, 'ClipList', null, new GLib.VariantType('(a(xssxb))'),
            Gio.DBusCallFlags.NONE, 3000, this._cancellable,
            (conn, res) => {
                try {
                    const [list] = conn.call_finish(res).recursiveUnpack();
                    this._clips = list.map(([id, kind, text, at, pinned]) => ({id: Number(id), kind, text, at: Number(at), pinned}));
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        log(`PixelPerch: clipboard history not read: ${e.message}`);
                    return;
                }
                if (this._actor && this._page === 'clips')
                    this._renderClips();
            });
    }

    _clipCall(method, args) {
        Gio.DBus.session.call(
            BUS_NAME, OBJ_PATH, IFACE, method, args, null,
            Gio.DBusCallFlags.NONE, 3000, null,
            (conn, res) => {
                try {
                    conn.call_finish(res);
                } catch (e) {
                    log(`PixelPerch: ${method} failed: ${e.message}`);
                }
                this._loadClips();
            });
    }

    // -- the page

    _buildClipPage() {
        const VERTICAL = Clutter.Orientation.VERTICAL;
        this._clipPage = new St.BoxLayout({
            style_class: 'pixelperch-page',
            orientation: VERTICAL,
            x_expand: true,
            visible: false,
        });

        const bar = new St.BoxLayout({style_class: 'pixelperch-clipbar'});
        this._clipChips = [];
        for (const [id, label] of [['all', this._('All')], ['text', this._('Text')], ['link', this._('Links')], ['image', this._('Images')], ['file', this._('Files')]]) {
            const chip = new St.Button({label, style_class: 'pixelperch-chip', can_focus: false});
            chip.connect('clicked', () => {
                this._clipFilter = id;
                this._renderClips();
            });
            this._clipChips.push([id, chip]);
            bar.add_child(chip);
        }
        bar.add_child(new St.Widget({x_expand: true}));
        this._clipSearch = new St.Entry({
            style_class: 'pixelperch-clipsearch',
            hint_text: this._('Search'),
            primary_icon: new St.Icon({icon_name: 'system-search-symbolic', icon_size: 14}),
            can_focus: true,
            width: 130,
        });
        bar.add_child(this._clipSearch);
        this._clipPause = this._iconButton('media-playback-pause-symbolic', () => this._togglePause());
        this._clipTrash = this._iconButton('user-trash-symbolic', () => this._clearClips());
        bar.add_child(this._clipPause);
        bar.add_child(this._clipTrash);

        this._clipRow = new St.BoxLayout({style_class: 'pixelperch-cliprow'});
        this._clipScroll = new St.ScrollView({
            style_class: 'pixelperch-clipscroll',
            hscrollbar_policy: St.PolicyType.AUTOMATIC,
            vscrollbar_policy: St.PolicyType.NEVER,
            overlay_scrollbars: true,
            x_expand: true,
        });
        this._clipScroll.add_child(this._clipRow);
        // the wheel scrolls sideways, as the cards are in a row
        this._connect(this._clipScroll, 'scroll-event', (_a, event) => {
            const notches = this._wheelNotches(event);
            const adjustment = this._clipScroll.hadjustment ?? this._clipScroll.hscroll?.adjustment;
            if (notches === 0 || !adjustment)
                return Clutter.EVENT_PROPAGATE;
            adjustment.value += notches * 160;
            return Clutter.EVENT_STOP;
        });

        this._connect(this._clipSearch, 'button-press-event', () => {
            this._beginEdit(this._clipSearch);
            return Clutter.EVENT_PROPAGATE;
        });
        const text = this._clipSearch.clutter_text;
        this._connect(text, 'notify::text', () => {
            if (this._editing)
                this._armIdle();
            if (this._page === 'clips')
                this._renderClips();
        });
        this._connect(text, 'key-press-event', (_actor, event) => {
            if (event.get_key_symbol() === Clutter.KEY_Escape) {
                this._clipSearch.text = '';
                this._endEdit();
                return Clutter.EVENT_STOP;
            }
            this._armIdle();
            return Clutter.EVENT_PROPAGATE;
        });

        this._clipPage.add_child(bar);
        this._clipPage.add_child(this._clipScroll);
    }

    _enterClips() {
        this._loadClips();
        this._renderClips();
    }

    _leaveClips() {
        this._clipSearch.text = '';
        this._disarmClear();
    }

    _togglePause() {
        this._clipPaused = !this._clipPaused;
        this._renderClips();
    }

    /** Two clicks within three seconds: the first only asks. Pinned items stay. */
    _clearClips() {
        if (!this._clearArmed) {
            this._clearArmed = true;
            this._clipTrash.add_style_class_name('armed');
            this._clearTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 3000, () => {
                this._clearTimer = 0;
                this._disarmClear();
                return GLib.SOURCE_REMOVE;
            });
            return;
        }
        this._disarmClear();
        this._clipCall('ClipClear', null);
    }

    _disarmClear() {
        this._clearArmed = false;
        if (this._clearTimer) {
            GLib.source_remove(this._clearTimer);
            this._clearTimer = 0;
        }
        this._clipTrash?.remove_style_class_name('armed');
    }

    _age(ms) {
        const minutes = Math.max(0, Math.floor((Date.now() - ms) / 60000));
        if (minutes < 1)
            return this._('now');
        if (minutes < 60)
            return `${minutes}m`;
        if (minutes < 60 * 24)
            return `${Math.floor(minutes / 60)}h`;
        return `${Math.floor(minutes / 1440)}d`;
    }

    _renderClips() {
        if (!this._actor || this._gone)
            return;
        for (const [id, chip] of this._clipChips) {
            if (id === this._clipFilter)
                chip.add_style_class_name('active');
            else
                chip.remove_style_class_name('active');
        }
        this._clipPause.child.icon_name = this._clipPaused ? 'media-playback-start-symbolic' : 'media-playback-pause-symbolic';
        if (this._clipPaused)
            this._clipPause.add_style_class_name('armed');
        else
            this._clipPause.remove_style_class_name('armed');

        const needle = this._clipSearch.text.trim().toLowerCase();
        const shown = this._clips
            .filter(c => this._clipFilter === 'all' || c.kind === this._clipFilter)
            .filter(c => needle === '' || (c.kind !== 'image' && c.text.toLowerCase().includes(needle)))
            .slice(0, CLIP_SHOWN);
        this._clipRow.destroy_all_children();
        if (shown.length === 0) {
            const none = this._clipPaused ? this._('Recording is paused')
                : this._clips.length === 0 ? this._('Nothing copied yet') : this._('Nothing found');
            this._clipRow.add_child(new St.Label({text: none, style_class: 'pixelperch-search-hint', y_align: Clutter.ActorAlign.CENTER}));
            return;
        }
        for (const clip of shown)
            this._clipRow.add_child(this._clipCard(clip));
    }

    _clipCard(clip) {
        const VERTICAL = Clutter.Orientation.VERTICAL;
        const body = new St.BoxLayout({orientation: VERTICAL, x_expand: true, y_expand: true, clip_to_allocation: true, style_class: 'pixelperch-clipbody'});
        let kindIcon = 'text-x-generic-symbolic';

        if (clip.kind === 'image') {
            kindIcon = 'image-x-generic-symbolic';
            const uri = Gio.File.new_for_path(clip.text).get_uri();
            body.add_child(new St.Widget({
                style: `background-image: url("${uri}"); background-size: cover; border-radius: 9px;`,
                x_expand: true,
                y_expand: true,
            }));
        } else if (clip.kind === 'link') {
            kindIcon = 'emblem-web-symbolic';
            const host = clip.text.match(/^https?:\/\/([^/\s?#]+)/)?.[1] ?? clip.text;
            body.add_child(new St.Icon({icon_name: 'insert-link-symbolic', icon_size: 16, style_class: 'pixelperch-clipicon', x_align: Clutter.ActorAlign.START}));
            body.add_child(this._clipLabel(host, 'pixelperch-cliphost', 1));
            body.add_child(this._clipLabel(clip.text, 'pixelperch-cliplink', 3));
        } else if (clip.kind === 'file') {
            kindIcon = 'folder-symbolic';
            const uris = clip.text.split('\n');
            const file = Gio.File.new_for_uri(uris[0]);
            const isDir = file.query_file_type(Gio.FileQueryInfoFlags.NONE, null) === Gio.FileType.DIRECTORY;
            body.add_child(new St.Icon({icon_name: isDir ? 'folder-symbolic' : 'text-x-generic-symbolic', icon_size: 22, style_class: 'pixelperch-clipicon', x_align: Clutter.ActorAlign.START}));
            const name = file.get_basename() ?? uris[0];
            body.add_child(this._clipLabel(uris.length > 1 ? `${name} +${uris.length - 1}` : name, 'pixelperch-cliphost', 3));
        } else {
            body.add_child(this._clipLabel(clip.text.trim().slice(0, 220), 'pixelperch-cliptext', 5));
        }

        const footer = new St.BoxLayout({style_class: 'pixelperch-clipfoot'});
        footer.add_child(new St.Icon({icon_name: kindIcon, icon_size: 13, style_class: 'pixelperch-clipkind'}));
        footer.add_child(new St.Label({text: this._age(clip.at), style_class: 'pixelperch-clipage', y_align: Clutter.ActorAlign.CENTER}));
        footer.add_child(new St.Widget({x_expand: true}));
        const pin = new St.Button({
            style_class: 'pixelperch-clipbutton',
            child: new St.Icon({icon_name: 'view-pin-symbolic', icon_size: 14}),
            can_focus: false,
        });
        if (clip.pinned)
            pin.add_style_class_name('pinned');
        pin.connect('clicked', () => this._clipCall('ClipPin', new GLib.Variant('(xb)', [clip.id, !clip.pinned])));
        const remove = new St.Button({
            style_class: 'pixelperch-clipbutton',
            child: new St.Icon({icon_name: 'user-trash-symbolic', icon_size: 14}),
            can_focus: false,
        });
        remove.connect('clicked', () => this._clipCall('ClipRemove', new GLib.Variant('(x)', [clip.id])));
        footer.add_child(pin);
        footer.add_child(remove);

        const inner = new St.BoxLayout({orientation: VERTICAL, x_expand: true, y_expand: true});
        inner.add_child(body);
        inner.add_child(footer);
        const card = new St.Button({style_class: 'pixelperch-clipcard', child: inner, can_focus: false, reactive: true});
        card.connect('clicked', () => this._copyClip(clip));
        return card;
    }

    _clipLabel(text, styleClass, _lines) {
        const label = new St.Label({text, style_class: styleClass, x_expand: true});
        const t = label.clutter_text;
        t.line_wrap = true;
        t.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        t.ellipsize = Pango.EllipsizeMode.END;
        return label;
    }

    /** A click puts the item back on the clipboard, ready to paste. */
    _copyClip(clip) {
        const CLIPBOARD = St.ClipboardType.CLIPBOARD;
        try {
            if (clip.kind === 'image') {
                const [ok, data] = GLib.file_get_contents(clip.text);
                if (!ok)
                    return;
                this._clipboard.set_content(CLIPBOARD, 'image/png', GLib.Bytes.new(data));
            } else if (clip.kind === 'file') {
                this._clipboard.set_content(CLIPBOARD, 'text/uri-list', GLib.Bytes.new(new TextEncoder().encode(`${clip.text}\r\n`)));
            } else {
                this._clipboard.set_text(CLIPBOARD, clip.text);
            }
        } catch (e) {
            log(`PixelPerch: could not copy the item: ${e.message}`);
            return;
        }
        this._clipSearch.hint_text = `${this._('Copied')} ✓`;
        if (this._clipNoteTimer)
            GLib.source_remove(this._clipNoteTimer);
        this._clipNoteTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1500, () => {
            this._clipNoteTimer = 0;
            if (this._clipSearch)
                this._clipSearch.hint_text = this._('Search');
            return GLib.SOURCE_REMOVE;
        });
    }

    // ---- the system tab -----------------------------------------------------------
    //
    // The daemon reads /proc and /sys (SystemStats, TopApps); this only draws, and
    // asks once a second while the tab is on show. Closing an app asks all its
    // processes to end (SIGTERM) and takes two clicks. Only apps that a desktop file
    // describes are listed, so the shell and the session's own services never are.

    _buildSysPage() {
        const VERTICAL = Clutter.Orientation.VERTICAL;
        this._sysPage = new St.BoxLayout({
            style_class: 'pixelperch-page pixelperch-syspage',
            orientation: VERTICAL,
            x_expand: true,
            visible: false,
        });

        const cards = new St.BoxLayout({style_class: 'pixelperch-syscards', x_expand: true});
        this._sysCards = {};
        for (const [id, label, color] of [
            ['cpu', 'CPU', [0.133, 0.827, 0.933]],
            ['ram', 'RAM', [0.655, 0.545, 0.98]],
            ['gpu', 'GPU', [0.29, 0.87, 0.5]],
            ['disk', 'DISK', [0.984, 0.749, 0.141]],
            ['net', 'NET', [0.376, 0.647, 0.98]],
        ]) {
            const value = new St.Label({style_class: 'pixelperch-sysvalue', x_expand: true, x_align: Clutter.ActorAlign.END, text: '—'});
            const spark = new St.DrawingArea({style_class: 'pixelperch-spark', x_expand: true});
            const card = {id, color, hist: [], value, spark};
            this._connect(spark, 'repaint', () => this._paintSpark(card));
            const head = new St.BoxLayout();
            head.add_child(new St.Label({text: label, style_class: 'pixelperch-syslabel', y_align: Clutter.ActorAlign.CENTER}));
            head.add_child(value);
            const box = new St.BoxLayout({style_class: 'pixelperch-syscard', orientation: VERTICAL});
            box.add_child(head);
            box.add_child(spark);
            cards.add_child(box);
            this._sysCards[id] = card;
        }

        // the apps: sorted by CPU or memory
        this._sysChips = [];
        const header = new St.BoxLayout({style_class: 'pixelperch-sysheader', x_expand: true});
        header.add_child(new St.Label({text: this._('Apps'), style_class: 'pixelperch-sectiontitle', x_expand: true, y_align: Clutter.ActorAlign.CENTER}));
        for (const [id, label] of [['cpu', this._('CPU')], ['memory', this._('Memory')]]) {
            const chip = new St.Button({label, style_class: 'pixelperch-syschip', can_focus: false});
            chip.connect('clicked', () => {
                this._sysSort = id;
                this._renderSysChips();
                this._pollSys();
            });
            this._sysChips.push([id, chip]);
            header.add_child(chip);
        }
        this._sysOpen = this._systemMonitorInfo();
        if (this._sysOpen) {
            header.add_child(this._iconButton('window-new-symbolic', () => {
                try {
                    this._sysOpen.launch([], global.create_app_launch_context(0, -1));
                } catch (e) {
                    log(`PixelPerch: could not open the system monitor: ${e.message}`);
                }
            }, 16));
        }
        this._sysRows = new St.BoxLayout({style_class: 'pixelperch-sysrows', orientation: VERTICAL, x_expand: true});

        this._sysPage.add_child(cards);
        this._sysPage.add_child(header);
        this._sysPage.add_child(this._sysRows);
        this._renderSysChips();
    }

    _systemMonitorInfo() {
        for (const id of ['org.gnome.SystemMonitor.desktop', 'gnome-system-monitor.desktop']) {
            const info = GioUnix.DesktopAppInfo.new(id);
            if (info)
                return info;
        }
        return null;
    }

    _renderSysChips() {
        for (const [id, chip] of this._sysChips) {
            if (id === this._sysSort)
                chip.add_style_class_name('active');
            else
                chip.remove_style_class_name('active');
        }
    }

    _syncSys() {
        const wanted = this._isOpen && this._page === 'sys';
        if (wanted && !this._sysTimer) {
            this._pollSys();
            this._sysTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SYS_MS, () => {
                this._pollSys();
                return GLib.SOURCE_CONTINUE;
            });
        } else if (!wanted && this._sysTimer) {
            GLib.source_remove(this._sysTimer);
            this._sysTimer = 0;
        }
    }

    _pollSys() {
        Gio.DBus.session.call(
            BUS_NAME, OBJ_PATH, IFACE, 'SystemStats', null, new GLib.VariantType('(ddttbdddd)'),
            Gio.DBusCallFlags.NONE, 2000, this._cancellable,
            (conn, res) => {
                try {
                    const [cpu, ram, , , hasGpu, gpu, gpuTemp, disk, net] = conn.call_finish(res).recursiveUnpack();
                    if (this._actor)
                        this._showStats({cpu, ram, hasGpu, gpu, gpuTemp, disk, net});
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        log(`PixelPerch: SystemStats failed: ${e.message}`);
                }
            });
        Gio.DBus.session.call(
            BUS_NAME, OBJ_PATH, IFACE, 'TopApps',
            new GLib.Variant('(su)', [this._sysSort, 30]), new GLib.VariantType('(a(sdtu))'),
            Gio.DBusCallFlags.NONE, 2000, this._cancellable,
            (conn, res) => {
                try {
                    const [apps] = conn.call_finish(res).recursiveUnpack();
                    if (this._actor && this._page === 'sys')
                        this._showApps(apps.map(([key, cpu, mem]) => ({key, cpu, mem: Number(mem)})));
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        log(`PixelPerch: TopApps failed: ${e.message}`);
                }
            });
    }

    _rate(bytesPerSecond) {
        if (bytesPerSecond >= 1048576)
            return `${(bytesPerSecond / 1048576).toFixed(1)} MB/s`;
        return `${Math.round(bytesPerSecond / 1024)} KB/s`;
    }

    _size(bytes) {
        return bytes >= 1073741824 ? `${(bytes / 1073741824).toFixed(1)} GB` : `${Math.round(bytes / 1048576)} MB`;
    }

    _showStats(s) {
        const put = (id, text, sample) => {
            const card = this._sysCards[id];
            card.value.text = text;
            if (sample !== null) {
                card.hist.push(sample);
                if (card.hist.length > SYS_HISTORY)
                    card.hist.shift();
            }
            card.spark.queue_repaint();
        };
        put('cpu', `${Math.round(s.cpu)}%`, s.cpu);
        put('ram', `${Math.round(s.ram)}%`, s.ram);
        put('gpu', s.hasGpu ? `${Math.round(s.gpu)}%${s.gpuTemp >= 0 ? ` ${Math.round(s.gpuTemp)}°` : ''}` : '—', s.hasGpu ? s.gpu : null);
        put('disk', this._rate(s.disk), s.disk);
        put('net', this._rate(s.net), s.net);
    }

    /** A smooth line through the last samples, with a dot at its end. */
    _paintSpark(card) {
        const cr = card.spark.get_context();
        const [w, h] = card.spark.get_surface_size();
        const hist = card.hist;
        if (hist.length >= 2) {
            // percentages use the whole height; rates are scaled to the largest seen (at least 100 KB/s)
            const top = card.id === 'disk' || card.id === 'net' ? Math.max(102400, ...hist) : 100;
            const pad = 4;
            const points = hist.map((v, i) => [
                pad + (i / (SYS_HISTORY - 1)) * (w - 2 * pad) + (SYS_HISTORY - hist.length) / (SYS_HISTORY - 1) * (w - 2 * pad),
                h - pad - Math.min(1, v / top) * (h - 2 * pad),
            ]);
            const [r, g, b] = card.color;
            cr.setSourceRGBA(r, g, b, 1);
            cr.setLineWidth(2);
            cr.setLineCap(1);
            cr.setLineJoin(1);
            cr.moveTo(points[0][0], points[0][1]);
            for (let i = 1; i < points.length - 1; i++) {
                const mx = (points[i][0] + points[i + 1][0]) / 2;
                const my = (points[i][1] + points[i + 1][1]) / 2;
                cr.curveTo(points[i][0], points[i][1], points[i][0], points[i][1], mx, my);
            }
            const last = points[points.length - 1];
            cr.lineTo(last[0], last[1]);
            cr.stroke();
            cr.arc(last[0], last[1], 3, 0, 2 * Math.PI);
            cr.fill();
        }
        cr.$dispose();
    }

    /** The name and icon of an app from its id, or null when no visible desktop file describes it. */
    _resolveApp(key) {
        if (this._appNames.has(key))
            return this._appNames.get(key);
        const lower = key.toLowerCase();
        const id = key.startsWith('snap.') ? key.slice(5).replace(/\./g, '_') : key;
        let app = GioUnix.DesktopAppInfo.new(`${id}.desktop`) ?? GioUnix.DesktopAppInfo.new(`${lower}.desktop`);
        if (!app) {
            const match = this._installed().find(a => {
                if (a.panel)
                    return false;
                const aid = (a.app.get_id() ?? '').toLowerCase().replace(/\.desktop$/, '');
                const exe = (a.app.get_executable?.() ?? '').split('/').pop().toLowerCase();
                return aid === lower || aid.endsWith(`.${lower}`) || exe === lower;
            });
            app = match?.app ?? null;
        }
        const result = app && app.should_show() ? {name: app.get_name() ?? key, gicon: app.get_icon()} : null;
        this._appNames.set(key, result);
        return result;
    }

    _showApps(apps) {
        this._sysRows.destroy_all_children();
        const shown = [];
        for (const a of apps) {
            const info = this._resolveApp(a.key);
            if (info)
                shown.push({...a, ...info});
            if (shown.length >= SYS_ROWS)
                break;
        }
        for (const app of shown) {
            const row = new St.BoxLayout({style_class: 'pixelperch-sysrow'});
            row.add_child(app.gicon
                ? new St.Icon({gicon: app.gicon, icon_size: 22, y_align: Clutter.ActorAlign.CENTER})
                : new St.Icon({icon_name: 'application-x-executable-symbolic', icon_size: 22, y_align: Clutter.ActorAlign.CENTER}));
            const name = new St.Label({text: app.name, style_class: 'pixelperch-sysname', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
            name.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            row.add_child(name);
            row.add_child(new St.Label({text: `${app.cpu.toFixed(1)}%`, style_class: 'pixelperch-syscpu', y_align: Clutter.ActorAlign.CENTER}));
            row.add_child(new St.Label({text: this._size(app.mem), style_class: 'pixelperch-sysmem', y_align: Clutter.ActorAlign.CENTER}));
            const close = new St.Button({
                style_class: 'pixelperch-sysclose',
                child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 12}),
                can_focus: false,
            });
            if (this._closeArmed === app.key)
                close.add_style_class_name('armed');
            close.connect('clicked', () => this._closeApp(app.key));
            row.add_child(close);
            this._sysRows.add_child(row);
        }
        if (shown.length === 0) {
            this._sysRows.add_child(new St.Label({text: this._('Nothing to show yet'), style_class: 'pixelperch-search-hint'}));
        }
    }

    /** Two clicks within three seconds: the first one marks the app red. */
    _closeApp(key) {
        if (this._closeArmed !== key) {
            this._closeArmed = key;
            if (this._closeTimer2)
                GLib.source_remove(this._closeTimer2);
            this._closeTimer2 = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 3000, () => {
                this._closeTimer2 = 0;
                this._closeArmed = null;
                return GLib.SOURCE_REMOVE;
            });
            return;
        }
        this._closeArmed = null;
        Gio.DBus.session.call(
            BUS_NAME, OBJ_PATH, IFACE, 'CloseApp', new GLib.Variant('(s)', [key]), null,
            Gio.DBusCallFlags.NONE, 3000, null,
            (conn, res) => {
                try {
                    conn.call_finish(res);
                } catch (e) {
                    log(`PixelPerch: CloseApp failed: ${e.message}`);
                }
            });
    }

    // ---- search (Alt+Space) ------------------------------------------------
    //
    // Apps and settings come from GNOME's own list of desktop files; files from
    // the daemon's index of the home folder (so the island never walks the disk).
    // Empty, it shows what was opened last. Enter opens, Ctrl+Enter shows a
    // file's folder, Up/Down choose, Escape stops.

    _buildSearchPage() {
        const VERTICAL = Clutter.Orientation.VERTICAL;
        this._searchPage = new St.BoxLayout({
            style_class: 'pixelperch-page pixelperch-searchpage',
            orientation: VERTICAL,
            x_expand: true,
            visible: false,
        });
        this._searchEntry = new St.Entry({
            style_class: 'pixelperch-searchbar',
            hint_text: this._('Search'),
            primary_icon: new St.Icon({icon_name: 'system-search-symbolic', icon_size: 18}),
            can_focus: true,
            x_expand: true,
        });
        this._resultsTitle = new St.Label({style_class: 'pixelperch-sectiontitle', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        this._clearRecent = new St.Button({label: this._('Clear'), style_class: 'pixelperch-sectionlink', can_focus: false, visible: false});
        this._connect(this._clearRecent, 'clicked', () => this._searchCall('ClearRecent', null));
        const header = new St.BoxLayout({style_class: 'pixelperch-sectionbar', x_expand: true});
        header.add_child(this._resultsTitle);
        header.add_child(this._clearRecent);

        // two columns of five, filled column by column
        this._columns = [0, 1].map(() => new St.BoxLayout({style_class: 'pixelperch-column', orientation: VERTICAL, x_expand: true}));
        this._results = new St.BoxLayout({style_class: 'pixelperch-results', x_expand: true});
        for (const column of this._columns)
            this._results.add_child(column);
        this._resultButtons = [];

        this._searchPage.add_child(this._searchEntry);
        this._searchPage.add_child(header);
        this._searchPage.add_child(this._results);

        const text = this._searchEntry.clutter_text;
        this._connect(this._searchEntry, 'button-press-event', () => {
            this._beginEdit(this._searchEntry);
            return Clutter.EVENT_PROPAGATE;
        });
        this._connect(text, 'notify::text', () => this._onSearchTextChanged());
        this._connect(text, 'key-press-event', (_actor, event) => this._onSearchKey(event));
    }

    /** "Clear" and the x of a recent item: the daemon forgets, then the list is made again. */
    _searchCall(method, args) {
        Gio.DBus.session.call(
            BUS_NAME, OBJ_PATH, IFACE, method, args, null,
            Gio.DBusCallFlags.NONE, 3000, null,
            (conn, res) => {
                try {
                    conn.call_finish(res);
                } catch (e) {
                    log(`PixelPerch: ${method} failed: ${e.message}`);
                }
                if (this._actor && this._page === 'search' && this._searchEntry.text.trim() === '')
                    this._runSearch();
            });
    }

    _onSearchKey(event) {
        const key = event.get_key_symbol();
        this._armIdle();
        if (key === Clutter.KEY_Escape) {
            this._searchEntry.text = '';
            this._endEdit();
            return Clutter.EVENT_STOP;
        }
        if (key === Clutter.KEY_Down || key === Clutter.KEY_Up) {
            this._moveSelection(key === Clutter.KEY_Down ? 1 : -1);
            return Clutter.EVENT_STOP;
        }
        if ((key === Clutter.KEY_Left || key === Clutter.KEY_Right) && this._searchEntry.text === '') {
            this._moveColumn(key === Clutter.KEY_Right ? 1 : -1);
            return Clutter.EVENT_STOP;
        }
        if (key === Clutter.KEY_Return || key === Clutter.KEY_KP_Enter || key === Clutter.KEY_ISO_Enter) {
            const ctrl = (event.get_state() & Clutter.ModifierType.CONTROL_MASK) !== 0;
            this._activateResult(this._selected, ctrl);
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    /** The shortcut: opens the island on the search page, or closes it again. */
    _toggleSearch() {
        if (this._isOpen && this._page === 'search' && this._editing) {
            this._searchEntry.text = '';
            this._endEdit();
            return;
        }
        this._showPage('search');
        this.open();
        this._beginEdit(this._searchEntry);
    }

    _enterSearch() {
        this._apps = null;          // the installed apps are read again each time
        this._selected = 0;
        this._searchEntry.text = '';
        this._cancelSearchTimer();  // emptying the entry started one; the search runs now
        this._runSearch();
        if (this._isOpen)
            this._beginEdit(this._searchEntry);
    }

    _leaveSearch() {
        this._searchEntry.text = '';
        this._cancelSearchTimer();
        this._searchToken++;
        for (const column of this._columns)
            column.destroy_all_children();
        this._resultButtons = [];
        this._rows = [];
    }

    _cancelSearchTimer() {
        if (this._searchTimer) {
            GLib.source_remove(this._searchTimer);
            this._searchTimer = 0;
        }
    }

    _onSearchTextChanged() {
        if (this._page !== 'search')
            return;
        if (this._editing)
            this._armIdle();
        this._cancelSearchTimer();
        this._searchTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SEARCH_MS, () => {
            this._searchTimer = 0;
            this._runSearch();
            return GLib.SOURCE_REMOVE;
        });
    }

    _runSearch() {
        const query = this._searchEntry.text.trim();
        const token = ++this._searchToken;
        if (query === '') {
            this._showRecent(token);
            return;
        }
        const apps = this._searchApps(query);
        this._setResults(this._withWeb(apps, [], query));
        if (query.length < 2)
            return;
        Gio.DBus.session.call(
            BUS_NAME, OBJ_PATH, IFACE, 'SearchFiles',
            new GLib.Variant('(su)', [query, MAX_RESULTS]), new GLib.VariantType('(a(ssb))'),
            Gio.DBusCallFlags.NONE, 3000, this._cancellable,
            (conn, res) => {
                if (token !== this._searchToken || !this._actor)
                    return;   // typed on since
                let files = [];
                try {
                    [files] = conn.call_finish(res).recursiveUnpack();
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        log(`PixelPerch: file search failed: ${e.message}`);
                    return;
                }
                const rows = files.map(([name, path, dir]) => this._fileRow(name, path, dir));
                this._setResults(this._withWeb(apps, rows, query));
            });
    }

    /** At most MAX_RESULTS: up to five apps, files after them, then "search the web". */
    _withWeb(apps, files, query) {
        const maxApps = Math.min(apps.length, files.length > 0 ? 5 : MAX_RESULTS);
        const rows = apps.slice(0, maxApps);
        rows.push(...files.slice(0, MAX_RESULTS - rows.length));
        rows.push(this._webRow(query));
        return rows;
    }

    _showRecent(token) {
        this._setResults([], null, true);
        Gio.DBus.session.call(
            BUS_NAME, OBJ_PATH, IFACE, 'RecentItems',
            null, new GLib.VariantType('(a(ss))'),
            Gio.DBusCallFlags.NONE, 3000, this._cancellable,
            (conn, res) => {
                if (token !== this._searchToken || !this._actor)
                    return;
                let items = [];
                try {
                    [items] = conn.call_finish(res).recursiveUnpack();
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        log(`PixelPerch: recent items not read: ${e.message}`);
                    return;
                }
                const rows = [];
                for (const [kind, id] of items) {
                    let row = null;
                    if (kind === 'app')
                        row = this._appRowById(id);
                    else if (kind === 'file')
                        row = GLib.file_test(id, GLib.FileTest.EXISTS) ? this._fileRow(GLib.path_get_basename(id), id, GLib.file_test(id, GLib.FileTest.IS_DIR)) : null;
                    else if (kind === 'web')
                        row = this._webRow(id);
                    if (row)
                        rows.push(row);
                    if (rows.length >= ROWS_PER_COLUMN * 2)
                        break;
                }
                this._setResults(rows, rows.length === 0 ? this._('Type to search apps, settings and files') : null, true);
            });
    }

    // -- what can be found

    _fit(text, word) {
        const at = text.indexOf(word);
        if (at < 0)
            return null;
        if (at === 0)
            return 0;
        return /[\p{L}\p{N}]/u.test(text[at - 1]) ? 2 : 1;
    }

    _installed() {
        if (this._apps)
            return this._apps;
        this._apps = [];
        for (const app of Gio.AppInfo.get_all()) {
            const panel = app instanceof GioUnix.DesktopAppInfo && app.has_key('X-GNOME-Settings-Panel');
            if (!panel && !app.should_show())
                continue;
            this._apps.push({
                app,
                panel,
                name: (app.get_name() ?? '').toLowerCase(),
                extra: [
                    app instanceof GioUnix.DesktopAppInfo ? app.get_generic_name() : null,
                    app instanceof GioUnix.DesktopAppInfo ? (app.get_keywords() ?? []).join(' ') : null,
                    app.get_executable?.() ?? null,
                ].filter(Boolean).join(' ').toLowerCase(),
            });
        }
        return this._apps;
    }

    _searchApps(query) {
        const words = query.toLowerCase().split(/\s+/).filter(Boolean);
        const hits = [];
        for (const a of this._installed()) {
            let score = 0;
            for (const w of words) {
                let f = this._fit(a.name, w);
                if (f === null) {
                    f = this._fit(a.extra, w);
                    f = f === null ? null : 3;   // found only in the keywords: after the names
                }
                if (f === null) {
                    score = null;
                    break;
                }
                score = Math.max(score, f);
            }
            if (score !== null)
                hits.push({score, len: a.name.length, a});
        }
        hits.sort((x, y) => x.score - y.score || x.len - y.len);
        return hits.map(h => this._appRow(h.a.app, h.a.panel));
    }

    // -- the rows

    _appRow(app, panel) {
        return {
            kind: 'app',
            title: app.get_name() ?? app.get_id() ?? '?',
            label: panel ? this._('Settings') : this._('App'),
            gicon: app.get_icon(),
            icon: 'application-x-executable-symbolic',
            remember: ['app', app.get_id() ?? ''],
            open: () => app.launch([], global.create_app_launch_context(0, -1)),
        };
    }

    _appRowById(id) {
        const app = GioUnix.DesktopAppInfo.new(id);
        if (!app)
            return null;
        return this._appRow(app, app.has_key('X-GNOME-Settings-Panel'));
    }

    _fileRow(name, path, dir) {
        return {
            kind: 'file',
            title: name,
            label: GLib.path_get_dirname(path).replace(GLib.get_home_dir(), '~'),
            icon: dir ? 'folder-symbolic' : 'text-x-generic-symbolic',
            remember: ['file', path],
            open: () => this._launchUri(Gio.File.new_for_path(path).get_uri()),
            reveal: () => this._reveal(path),
        };
    }

    _webRow(query) {
        return {
            kind: 'web',
            title: this._('Search the web for “%s”').replace('%s', query),
            label: '',
            icon: 'web-browser-symbolic',
            remember: ['web', query],
            open: () => this._launchUri(`https://www.google.com/search?q=${encodeURIComponent(query)}`),
        };
    }

    _launchUri(uri) {
        try {
            Gio.AppInfo.launch_default_for_uri_async(uri, global.create_app_launch_context(0, -1), null, (_o, res) => {
                try {
                    Gio.AppInfo.launch_default_for_uri_finish(res);
                } catch (e) {
                    log(`PixelPerch: could not open ${uri}: ${e.message}`);
                }
            });
        } catch (e) {
            log(`PixelPerch: could not open ${uri}: ${e.message}`);
        }
    }

    /** Shows the file in the file manager; if that is not possible, opens its folder. */
    _reveal(path) {
        const uri = Gio.File.new_for_path(path).get_uri();
        Gio.DBus.session.call(
            'org.freedesktop.FileManager1', '/org/freedesktop/FileManager1', 'org.freedesktop.FileManager1', 'ShowItems',
            new GLib.Variant('(ass)', [[uri], 'pixelperch']), null,
            Gio.DBusCallFlags.NONE, 3000, null,
            (conn, res) => {
                try {
                    conn.call_finish(res);
                } catch (e) {
                    this._launchUri(Gio.File.new_for_path(GLib.path_get_dirname(path)).get_uri());
                }
            });
    }

    // -- showing them

    _setResults(rows, hint = null, recent = false) {
        this._rows = rows;
        this._selected = Math.min(this._selected ?? 0, Math.max(0, rows.length - 1));
        for (const column of this._columns)
            column.destroy_all_children();
        this._resultButtons = [];
        this._resultsTitle.text = recent ? this._('Recent') : (rows.length > 0 ? this._('Results') : '');
        this._clearRecent.visible = recent && rows.length > 0;
        if (rows.length === 0 && hint) {
            this._columns[0].add_child(new St.Label({text: hint, style_class: 'pixelperch-search-hint'}));
            return;
        }
        rows.slice(0, ROWS_PER_COLUMN * 2).forEach((row, i) => {
            const icon = row.gicon
                ? new St.Icon({gicon: row.gicon, icon_size: 20})
                : new St.Icon({icon_name: row.icon, icon_size: 20});
            const box = new St.BoxLayout({x_expand: true});
            box.add_child(icon);
            const title = new St.Label({text: row.title, style_class: 'pixelperch-result-title', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
            title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            box.add_child(title);
            if (recent) {
                const remove = new St.Button({
                    style_class: 'pixelperch-remove',
                    child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 12}),
                    can_focus: false,
                });
                remove.connect('clicked', () => this._searchCall('RemoveRecent', new GLib.Variant('(ss)', row.remember)));
                box.add_child(remove);
            } else if (row.label) {
                const kind = new St.Label({text: row.label, style_class: 'pixelperch-result-kind', y_align: Clutter.ActorAlign.CENTER});
                kind.clutter_text.ellipsize = Pango.EllipsizeMode.START;
                box.add_child(kind);
            }
            const button = new St.Button({
                style_class: 'pixelperch-result',
                child: box,
                x_expand: true,
                can_focus: false,
                reactive: true,
            });
            button.connect('clicked', () => this._activateResult(i, false));
            button.connect('notify::hover', () => {
                if (button.hover)
                    this._select(i);
            });
            this._columns[Math.floor(i / ROWS_PER_COLUMN)].add_child(button);
            this._resultButtons.push(button);
        });
        this._select(this._selected);
    }

    _select(i) {
        this._selected = i;
        this._resultButtons.forEach((button, n) => {
            if (n === i)
                button.add_style_pseudo_class('selected');
            else
                button.remove_style_pseudo_class('selected');
        });
    }

    _moveSelection(delta) {
        const n = this._resultButtons.length;
        if (n === 0)
            return;
        this._select((this._selected + delta + n) % n);
    }

    /** Left and right: the same row of the other column, or the last one there. */
    _moveColumn(direction) {
        const n = this._resultButtons.length;
        if (n === 0)
            return;
        const column = Math.floor(this._selected / ROWS_PER_COLUMN);
        const target = column + direction;
        if (target < 0 || target > 1)
            return;
        const row = this._selected % ROWS_PER_COLUMN;
        this._select(Math.min(n - 1, target * ROWS_PER_COLUMN + row));
    }

    _activateResult(i, reveal) {
        const row = this._rows?.[i];
        if (!row)
            return;
        try {
            if (reveal && row.reveal)
                row.reveal();
            else
                row.open();
        } catch (e) {
            log(`PixelPerch: could not open "${row.title}": ${e.message}`);
            return;
        }
        Gio.DBus.session.call(
            BUS_NAME, OBJ_PATH, IFACE, 'AddRecent',
            new GLib.Variant('(ss)', row.remember), null,
            Gio.DBusCallFlags.NONE, 3000, null, null);
        this._searchEntry.text = '';
        this._selected = 0;
        this._endEdit();
    }

    // -- the shortcut

    /**
     * Alt+Space is GNOME's "window menu". While the search shortcut is ours, the
     * window menu gives it up; the old setting is kept in our own settings so it
     * comes back even if the shell dies before disable() runs.
     */
    _bindShortcut() {
        this._restoreWindowMenu();
        const ours = this._settings.get_strv('search-shortcut');
        if (ours.length === 0)
            return;
        const wm = new Gio.Settings({schema_id: 'org.gnome.desktop.wm.keybindings'});
        const current = wm.get_strv('activate-window-menu');
        if (current.some(a => ours.includes(a))) {
            this._settings.set_strv('window-menu-backup', current);
            wm.set_strv('activate-window-menu', current.filter(a => !ours.includes(a)));
        }
        Main.wm.addKeybinding('search-shortcut', this._settings, Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
            Shell.ActionMode.NORMAL | Shell.ActionMode.POPUP, () => this._toggleSearch());
        this._shortcutBound = true;
    }

    _unbindShortcut() {
        if (this._shortcutBound) {
            Main.wm.removeKeybinding('search-shortcut');
            this._shortcutBound = false;
        }
        this._restoreWindowMenu();
    }

    _restoreWindowMenu() {
        const backup = this._settings.get_strv('window-menu-backup');
        if (backup.length === 0)
            return;
        new Gio.Settings({schema_id: 'org.gnome.desktop.wm.keybindings'}).set_strv('activate-window-menu', backup);
        this._settings.set_strv('window-menu-backup', []);
    }

    // ---- music (MPRIS) ----------------------------------------------------------
    //
    // Every player that speaks MPRIS (Spotify, browsers, VLC, Rhythmbox...) shows
    // up on the session bus as org.mpris.MediaPlayer2.<name>. The one that is
    // playing is shown; with none playing, the one that played last.

    _iconButton(iconName, callback, size = 18) {
        const button = new St.Button({
            style_class: 'pixelperch-button',
            child: new St.Icon({icon_name: iconName, icon_size: size}),
            can_focus: false,
        });
        this._connect(button, 'clicked', callback);
        return button;
    }

    _buildMusicPage() {
        const VERTICAL = Clutter.Orientation.VERTICAL;
        this._musicPage = new St.BoxLayout({
            style_class: 'pixelperch-page pixelperch-musicpage',
            orientation: VERTICAL,
            x_expand: true,
            visible: false,
        });

        // the cover, with a small badge in the accent colour at its corner
        this._cover = new St.Bin({
            style_class: 'pixelperch-cover',
            child: new St.Icon({icon_name: 'audio-x-generic-symbolic', icon_size: 32}),
        });
        this._badge = new St.Bin({
            style_class: 'pixelperch-badge',
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.END,
            child: new St.Icon({icon_name: 'audio-x-generic-symbolic', icon_size: 16}),
        });
        this._badge.translation_x = 8;
        this._badge.translation_y = 8;
        const coverBox = new St.Widget({layout_manager: new Clutter.BinLayout(), y_align: Clutter.ActorAlign.CENTER});
        coverBox.add_child(this._cover);
        coverBox.add_child(this._badge);

        this._title = new St.Label({style_class: 'pixelperch-music-title'});
        this._artist = new St.Label({style_class: 'pixelperch-music-artist'});
        for (const label of [this._title, this._artist])
            label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        const info = new St.BoxLayout({
            style_class: 'pixelperch-music-info',
            orientation: VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        info.add_child(this._title);
        info.add_child(this._artist);

        // controls, and the volume under them
        this._prev = this._iconButton('media-skip-backward-symbolic', () => this._playerCall('Previous'), 22);
        this._play = this._iconButton('media-playback-start-symbolic', () => this._playerCall('PlayPause'), 32);
        this._next = this._iconButton('media-skip-forward-symbolic', () => this._playerCall('Next'), 22);
        const controls = new St.BoxLayout({style_class: 'pixelperch-controls', x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER});
        for (const button of [this._prev, this._play, this._next])
            controls.add_child(button);

        this._volumeArea = new St.DrawingArea({style_class: 'pixelperch-volume', reactive: true, x_expand: true});
        this._connect(this._volumeArea, 'repaint', () => this._paintVolume());
        this._volumeRow = new St.BoxLayout({style_class: 'pixelperch-volumerow', y_align: Clutter.ActorAlign.CENTER});
        this._volumeRow.add_child(new St.Icon({icon_name: 'audio-volume-medium-symbolic', icon_size: 14, style_class: 'pixelperch-volumeicon', y_align: Clutter.ActorAlign.CENTER}));
        this._volumeRow.add_child(this._volumeArea);
        this._dragSlider(this._volumeArea, 'volume', (fraction, done) => this._setVolume(fraction, done));

        const right = new St.BoxLayout({style_class: 'pixelperch-musicright', orientation: VERTICAL, y_align: Clutter.ActorAlign.CENTER});
        right.add_child(controls);
        right.add_child(this._volumeRow);

        const top = new St.BoxLayout({style_class: 'pixelperch-music-top', x_expand: true});
        top.add_child(coverBox);
        top.add_child(info);
        top.add_child(right);

        // The seek bar: a wave for what has been played, a straight line for the rest.
        this._seekArea = new St.DrawingArea({style_class: 'pixelperch-seek-area', reactive: true, x_expand: true});
        this._connect(this._seekArea, 'repaint', () => this._paintSeek());
        this._dragSlider(this._seekArea, 'seek', (fraction, done) => this._dragSeek(fraction, done));

        this._elapsed = new St.Label({style_class: 'pixelperch-time-small', x_expand: true});
        this._remaining = new St.Label({style_class: 'pixelperch-time-small'});
        const times = new St.BoxLayout({x_expand: true});
        times.add_child(this._elapsed);
        times.add_child(this._remaining);

        // the line of the lyrics being sung, and the next one
        this._lyricNow = new St.Label({style_class: 'pixelperch-lyric-now', x_align: Clutter.ActorAlign.CENTER});
        this._lyricNext = new St.Label({style_class: 'pixelperch-lyric-next', x_align: Clutter.ActorAlign.CENTER});
        for (const label of [this._lyricNow, this._lyricNext])
            label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        const lyrics = new St.BoxLayout({style_class: 'pixelperch-lyrics', orientation: VERTICAL, x_expand: true});
        lyrics.add_child(this._lyricNow);
        lyrics.add_child(this._lyricNext);

        this._musicPage.add_child(top);
        this._musicPage.add_child(this._seekArea);
        this._musicPage.add_child(times);
        this._musicPage.add_child(lyrics);
    }

    /**
     * Makes a drawing area a slider: a press sets the value and dragging goes on
     * setting it (the pointer is grabbed meanwhile); `done` is true on release.
     */
    _dragSlider(area, which, onValue) {
        const fractionAt = event => {
            const [x, y] = event.get_coords();
            const [ok, local] = area.transform_stage_point(x, y);
            return ok && area.width > 0 ? Math.min(1, Math.max(0, local / area.width)) : 0;
        };
        this._connect(area, 'button-press-event', (_actor, event) => {
            this._dragging = which;
            onValue(fractionAt(event), false);
            let grab = null;
            try {
                grab = global.stage.grab(area);
            } catch (e) {
                grab = null;   // click only
            }
            if (!grab) {
                this._dragging = null;
                onValue(fractionAt(event), true);
                return Clutter.EVENT_STOP;
            }
            const moveId = area.connect('motion-event', (_a, motion) => {
                onValue(fractionAt(motion), false);
                return Clutter.EVENT_STOP;
            });
            const upId = area.connect('button-release-event', (_a, release) => {
                area.disconnect(moveId);
                area.disconnect(upId);
                grab.dismiss();
                this._dragging = null;
                onValue(fractionAt(release), true);
                return Clutter.EVENT_STOP;
            });
            return Clutter.EVENT_STOP;
        });
    }

    _accentRGB() {
        return this._accent ?? [0.133, 0.827, 0.933];
    }

    _accentCss() {
        const [r, g, b] = this._accentRGB().map(c => Math.round(c * 255));
        return `rgb(${r}, ${g}, ${b})`;
    }

    _applyAccent(accent) {
        this._accent = accent;
        if (!this._actor || this._gone)
            return;
        const css = this._accentCss();
        this._artist.set_style(`color: ${css};`);
        this._badge.set_style(`background-color: ${css};`);
        this._seekArea.queue_repaint();
        this._volumeArea.queue_repaint();
    }

    /** A bright colour taken from the cover: the more colourful and light a pixel, the more it counts. */
    _accentFromFile(path) {
        try {
            const pixbuf = GdkPixbuf.Pixbuf.new_from_file_at_scale(path, 24, 24, false);
            const px = pixbuf.get_pixels();
            const n = pixbuf.get_n_channels();
            const stride = pixbuf.get_rowstride();
            let sr = 0, sg = 0, sb = 0, sw = 0;
            for (let y = 0; y < pixbuf.get_height(); y++) {
                for (let x = 0; x < pixbuf.get_width(); x++) {
                    const i = y * stride + x * n;
                    const r = px[i] / 255, g = px[i + 1] / 255, b = px[i + 2] / 255;
                    const max = Math.max(r, g, b), min = Math.min(r, g, b);
                    const w = (max > 0 ? (max - min) / max : 0) ** 2 * max + 0.0005;
                    sr += r * w;
                    sg += g * w;
                    sb += b * w;
                    sw += w;
                }
            }
            if (sw <= 0)
                return null;
            const [r, g, b] = [sr / sw, sg / sw, sb / sw];
            // to hue, then back with a fixed lightness and at least some colour
            const max = Math.max(r, g, b), min = Math.min(r, g, b);
            const d = max - min;
            let h = 0;
            if (d > 0) {
                if (max === r)
                    h = ((g - b) / d) % 6;
                else if (max === g)
                    h = (b - r) / d + 2;
                else
                    h = (r - g) / d + 4;
            }
            h = (h * 60 + 360) % 360;
            const l0 = (max + min) / 2;
            const s0 = d === 0 ? 0 : d / (1 - Math.abs(2 * l0 - 1));
            const s = Math.min(0.95, Math.max(0.55, s0));
            const l = 0.72;
            const c = (1 - Math.abs(2 * l - 1)) * s;
            const x = c * (1 - Math.abs((h / 60) % 2 - 1));
            const m = l - c / 2;
            const [rr, gg, bb] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
            return [rr + m, gg + m, bb + m];
        } catch (e) {
            return null;
        }
    }

    _paintSeek() {
        const area = this._seekArea;
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        const fraction = this._length > 0 ? Math.min(1, Math.max(0, this._pos / this._length)) : 0;
        const x = 2 + fraction * (w - 4);
        const mid = h / 2;
        const [r, g, b] = this._accentRGB();
        cr.setLineCap(1);   // round
        cr.setLineWidth(3);
        cr.setSourceRGBA(1, 1, 1, 0.22);
        cr.moveTo(x, mid);
        cr.lineTo(w - 2, mid);
        cr.stroke();
        if (fraction > 0) {
            cr.setSourceRGBA(r, g, b, 1);
            cr.moveTo(2, mid);
            for (let px = 2; px <= x; px += 1)
                cr.lineTo(px, mid + 3 * Math.sin((px - 2) * 2 * Math.PI / 14));
            cr.stroke();
        }
        cr.setSourceRGBA(1, 1, 1, 1);
        cr.setLineWidth(4);
        cr.moveTo(x, mid - 8);
        cr.lineTo(x, mid + 8);
        cr.stroke();
        cr.$dispose();
    }

    _paintVolume() {
        const area = this._volumeArea;
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        const x = 6 + this._vol * (w - 12);
        const mid = h / 2;
        const [r, g, b] = this._accentRGB();
        cr.setLineCap(1);
        cr.setLineWidth(4);
        cr.setSourceRGBA(1, 1, 1, 0.22);
        cr.moveTo(x, mid);
        cr.lineTo(w - 4, mid);
        cr.stroke();
        cr.setSourceRGBA(r, g, b, 1);
        cr.moveTo(4, mid);
        cr.lineTo(x, mid);
        cr.stroke();
        cr.setSourceRGBA(1, 1, 1, 1);
        cr.arc(x, mid, 6, 0, 2 * Math.PI);
        cr.fill();
        cr.$dispose();
    }

    _dragSeek(fraction, done) {
        if (this._length <= 0)
            return;
        this._pos = fraction * this._length;   // shown at once; the player is told on release
        this._drawSeek();
        if (done)
            this._seekTo(fraction);
    }

    _setVolume(fraction, done) {
        if (!this._hasVolume)
            return;
        this._vol = fraction;
        this._volumeArea.queue_repaint();
        const name = this._current;
        if (!name)
            return;
        // Not on every pixel of a drag: about ten times a second, and at the end.
        const now = GLib.get_monotonic_time();
        if (!done && now - (this._volSent ?? 0) < 100000)
            return;
        this._volSent = now;
        Gio.DBus.session.call(
            name, MPRIS_PATH, 'org.freedesktop.DBus.Properties', 'Set',
            new GLib.Variant('(ssv)', [PLAYER_IFACE, 'Volume', new GLib.Variant('d', fraction)]), null,
            Gio.DBusCallFlags.NONE, 1000, null, null);
    }

    // ---- lyrics (LRCLIB) -----------------------------------------------------------
    //
    // Synced lyrics are fetched from lrclib.net by artist, title, album and length,
    // once per song, and kept in ~/.cache/pixelperch/lyrics (also when none were
    // found). This is the only thing besides the covers that goes to the network,
    // and the setting `lyrics` turns it off.

    _loadLyrics(title, artist, album, lengthUs) {
        const token = ++this._lyricToken;
        this._lyrics = [];
        this._updateLyric();
        if (!this._settings.get_boolean('lyrics') || !title || !artist)
            return;
        const key = [artist, title, album, Math.round(lengthUs / 1e6)].join('\u0001');
        const dir = GLib.build_filenamev([GLib.get_user_cache_dir(), 'pixelperch', 'lyrics']);
        const path = GLib.build_filenamev([dir, `${GLib.compute_checksum_for_string(GLib.ChecksumType.SHA1, key, -1)}.lrc`]);
        if (GLib.file_test(path, GLib.FileTest.EXISTS)) {
            try {
                const [ok, data] = GLib.file_get_contents(path);
                if (ok) {
                    this._lyrics = this._parseLrc(new TextDecoder().decode(data));
                    this._updateLyric();
                }
            } catch (e) {
                // read again next time
            }
            return;
        }
        const query = [['track_name', title], ['artist_name', artist], ['album_name', album], ['duration', Math.round(lengthUs / 1e6)]]
            .filter(([, v]) => v !== '' && v !== 0)
            .map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
        let message;
        try {
            message = Soup.Message.new('GET', `https://lrclib.net/api/get?${query}`);
        } catch (e) {
            return;
        }
        if (!message)
            return;
        message.get_request_headers().append('User-Agent', 'PixelPerch-Linux/0.1 (https://github.com/Rover1218/PixelPerch)');
        this._soup ??= new Soup.Session({timeout: 10});
        this._soup.send_and_read_async(message, GLib.PRIORITY_DEFAULT, this._cancellable, (session, res) => {
            try {
                const bytes = session.send_and_read_finish(res);
                const status = message.get_status();
                if (status !== Soup.Status.OK && status !== Soup.Status.NOT_FOUND)
                    return;   // a failure to reach it: asked again next time
                let synced = '';
                if (status === Soup.Status.OK)
                    synced = JSON.parse(new TextDecoder().decode(bytes.get_data())).syncedLyrics ?? '';
                GLib.mkdir_with_parents(dir, 0o755);
                GLib.file_set_contents(path, synced);   // empty = known to have none
                if (token === this._lyricToken && this._actor) {
                    this._lyrics = this._parseLrc(synced);
                    this._updateLyric();
                }
            } catch (e) {
                if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    log(`PixelPerch: lyrics not loaded: ${e.message}`);
            }
        });
    }

    /** "[01:23.45] text" lines into [{t: ms, text}], in time order. */
    _parseLrc(text) {
        const lines = [];
        for (const raw of text.split('\n')) {
            const stamps = [...raw.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)];
            if (stamps.length === 0)
                continue;
            const words = raw.replace(/\[[^\]]*\]/g, '').trim();
            for (const s of stamps)
                lines.push({t: Math.round((Number(s[1]) * 60 + Number(s[2])) * 1000), text: words});
        }
        return lines.sort((a, b) => a.t - b.t);
    }

    _updateLyric() {
        if (!this._actor || this._gone)
            return;
        const lines = this._lyrics ?? [];
        if (lines.length === 0) {
            this._lyricNow.text = '';
            this._lyricNext.text = '';
            return;
        }
        const ms = this._pos / 1000;
        let at = -1;
        for (let i = 0; i < lines.length && lines[i].t <= ms; i++)
            at = i;
        const next = lines.slice(at + 1).find(l => l.text !== '');
        this._lyricNow.text = at >= 0 ? lines[at].text : '';
        this._lyricNext.text = next?.text ?? '';
    }

    _startMusic() {
        this._players = new Map();
        this._renderMusic();
        Gio.DBus.session.call(
            'org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'ListNames',
            null, new GLib.VariantType('(as)'),
            Gio.DBusCallFlags.NONE, 2000, this._cancellable,
            (conn, res) => {
                try {
                    const [names] = conn.call_finish(res).deepUnpack();
                    for (const name of names.filter(n => n.startsWith(MPRIS_PREFIX)))
                        this._addPlayer(name);
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        log(`PixelPerch: listing players failed: ${e.message}`);
                }
            });
        // Players come and go: a name appearing or vanishing on the bus.
        this._ownerSub = Gio.DBus.session.signal_subscribe(
            'org.freedesktop.DBus', 'org.freedesktop.DBus', 'NameOwnerChanged',
            '/org/freedesktop/DBus', null, Gio.DBusSignalFlags.NONE,
            (_conn, _sender, _path, _iface, _signal, params) => {
                const [name, , newOwner] = params.deepUnpack();
                if (!name.startsWith(MPRIS_PREFIX))
                    return;
                if (newOwner)
                    this._addPlayer(name);
                else
                    this._removePlayer(name);
            });
    }

    _stopMusic() {
        if (this._ownerSub) {
            Gio.DBus.session.signal_unsubscribe(this._ownerSub);
            this._ownerSub = 0;
        }
        for (const entry of this._players?.values() ?? []) {
            if (entry)
                entry.proxy.disconnect(entry.id);
        }
        this._players = null;
        this._current = null;
        this._soup?.abort();
        this._soup = null;
    }

    _addPlayer(name) {
        if (!this._players || this._players.has(name))
            return;
        this._players.set(name, null);   // connecting
        Gio.DBusProxy.new_for_bus(
            Gio.BusType.SESSION, Gio.DBusProxyFlags.NONE, null,
            name, MPRIS_PATH, PLAYER_IFACE, this._cancellable,
            (_source, res) => {
                try {
                    const proxy = Gio.DBusProxy.new_for_bus_finish(res);
                    if (!this._players?.has(name))
                        return;   // it went away while connecting
                    const id = proxy.connect('g-properties-changed', () => this._onPlayerChanged(name));
                    this._players.set(name, {proxy, id, active: 0});
                    this._onPlayerChanged(name);
                } catch (e) {
                    if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        return;
                    log(`PixelPerch: player ${name} not usable: ${e.message}`);
                    this._players?.delete(name);
                }
            });
    }

    _removePlayer(name) {
        const entry = this._players?.get(name);
        if (entry)
            entry.proxy.disconnect(entry.id);
        this._players?.delete(name);
        if (this._current === name) {
            this._pickPlayer();
            this._renderMusic();
            this._syncPoll();
        }
    }

    _onPlayerChanged(name) {
        const entry = this._players?.get(name);
        if (!entry || !this._actor)
            return;
        if (entry.proxy.get_cached_property('PlaybackStatus')?.unpack() === 'Playing')
            entry.active = Date.now();
        this._pickPlayer();
        this._renderMusic();
        this._syncPoll();
    }

    /** The player that is playing; failing that, the one that played last. */
    _pickPlayer() {
        let best = null;
        let bestScore = -1;
        for (const [name, entry] of this._players ?? []) {
            if (!entry)
                continue;
            const playing = entry.proxy.get_cached_property('PlaybackStatus')?.unpack() === 'Playing';
            const score = (playing ? 1e15 : 0) + entry.active;
            if (score > bestScore) {
                best = name;
                bestScore = score;
            }
        }
        this._current = best;
    }

    _currentProxy() {
        return this._players?.get(this._current)?.proxy ?? null;
    }

    _renderMusic() {
        // At logout the shell destroys its actors before disable() runs, and a player
        // closing at that moment must not draw into them.
        if (!this._actor || this._gone || !this._play?.child)
            return;
        const proxy = this._currentProxy();
        if (!proxy) {
            this._length = 0;
            this._pos = 0;
            this._trackId = null;
            this._title.text = this._('Nothing playing');
            this._artist.text = '';
            this._play.child.icon_name = 'media-playback-start-symbolic';
            for (const button of [this._prev, this._play, this._next]) {
                button.reactive = false;
                button.opacity = 90;
            }
            if (this._artUrl !== null) {
                this._artUrl = null;
                this._loadArt(null);
            }
            this._hasVolume = false;
            this._volumeRow.opacity = 90;
            this._volumeArea.reactive = false;
            if (this._lyricKey !== null) {
                this._lyricKey = null;
                this._lyrics = [];
                this._lyricToken++;
            }
            this._drawSeek();
            return;
        }

        const metadata = proxy.get_cached_property('Metadata')?.recursiveUnpack() ?? {};
        const title = metadata['xesam:title'] || this._('Unknown title');
        const artist = metadata['xesam:artist'];
        const trackId = metadata['mpris:trackid'] ?? null;
        if (title !== this._title.text || trackId !== this._trackId)
            this._pos = 0;
        this._title.text = title;
        this._artist.text = Array.isArray(artist) ? artist.join(', ') : (artist ?? '');
        this._trackId = trackId;
        this._length = Number(metadata['mpris:length'] ?? 0);

        const playing = proxy.get_cached_property('PlaybackStatus')?.unpack() === 'Playing';
        this._play.child.icon_name = playing ? 'media-playback-pause-symbolic' : 'media-playback-start-symbolic';
        const can = property => proxy.get_cached_property(property)?.unpack() ?? true;
        for (const [button, ok] of [[this._prev, can('CanGoPrevious')], [this._play, true], [this._next, can('CanGoNext')]]) {
            button.reactive = ok;
            button.opacity = ok ? 255 : 90;
        }

        const volume = proxy.get_cached_property('Volume')?.unpack();
        this._hasVolume = typeof volume === 'number';
        this._volumeRow.opacity = this._hasVolume ? 255 : 90;
        this._volumeArea.reactive = this._hasVolume;
        if (this._hasVolume && this._dragging !== 'volume') {
            this._vol = Math.min(1, Math.max(0, volume));
            this._volumeArea.queue_repaint();
        }

        const album = metadata['xesam:album'] ?? '';
        const lyricKey = [title, this._artist.text, album, trackId].join('\u0001');
        if (lyricKey !== this._lyricKey) {
            this._lyricKey = lyricKey;
            this._loadLyrics(metadata['xesam:title'] ?? '', this._artist.text, album, this._length);
        }

        const art = metadata['mpris:artUrl'] ?? null;
        if (art !== this._artUrl) {
            this._artUrl = art;
            this._loadArt(art);
        }
        this._drawSeek();
    }

    _playerCall(method) {
        this._currentProxy()?.call(method, null, Gio.DBusCallFlags.NONE, 1000, null, null);
    }

    // ---- the seek bar -------------------------------------------------------

    _formatTime(microseconds) {
        const total = Math.max(0, Math.floor(microseconds / 1e6));
        const h = Math.floor(total / 3600);
        const m = Math.floor(total / 60) % 60;
        const s = String(total % 60).padStart(2, '0');
        return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
    }

    _drawSeek() {
        if (!this._actor || this._gone)
            return;
        const length = this._length;
        const pos = Math.min(Math.max(this._pos, 0), length > 0 ? length : 0);
        this._elapsed.text = this._formatTime(pos);
        this._remaining.text = length > 0 ? `-${this._formatTime(length - pos)}` : '';
        this._seekArea.queue_repaint();
        this._updateLyric();
    }

    /** Players don't announce their position, so it is asked for every second while it can be seen. */
    _syncPoll() {
        this._syncSys();
        this._syncNotifs();
        this._syncScreenTime();
        this._syncWidgets();
        const playing = this._currentProxy()?.get_cached_property('PlaybackStatus')?.unpack() === 'Playing';
        const wanted = this._isOpen && this._page === 'music' && playing;
        if (wanted && !this._pollTimer) {
            this._pollTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, POSITION_MS, () => {
                this._pollPosition();
                return GLib.SOURCE_CONTINUE;
            });
        } else if (!wanted && this._pollTimer) {
            GLib.source_remove(this._pollTimer);
            this._pollTimer = 0;
        }
    }

    _pollPosition() {
        const name = this._current;
        if (!name)
            return;
        Gio.DBus.session.call(
            name, MPRIS_PATH, 'org.freedesktop.DBus.Properties', 'Get',
            new GLib.Variant('(ss)', [PLAYER_IFACE, 'Position']), new GLib.VariantType('(v)'),
            Gio.DBusCallFlags.NONE, 1000, this._cancellable,
            (conn, res) => {
                try {
                    const [position] = conn.call_finish(res).recursiveUnpack();
                    if (name === this._current && this._actor && this._dragging !== 'seek') {
                        this._pos = Number(position);
                        this._drawSeek();
                    }
                } catch (e) {
                    // A player that can't say where it is leaves the bar where it was.
                }
            });
    }

    _seekTo(fraction) {
        const proxy = this._currentProxy();
        if (!proxy || this._length <= 0)
            return;
        const pos = Math.round(fraction * this._length);
        let method = 'Seek';
        let args = new GLib.Variant('(x)', [pos - this._pos]);
        if (this._trackId && GLib.Variant.is_object_path(this._trackId)) {
            method = 'SetPosition';
            args = new GLib.Variant('(ox)', [this._trackId, pos]);
        }
        proxy.call(method, args, Gio.DBusCallFlags.NONE, 1000, null, null);
        this._pos = pos;
        this._drawSeek();
    }

    // ---- the cover ------------------------------------------------------------

    _setCover(uri) {
        if (!this._actor || this._gone)
            return;
        if (uri) {
            this._cover.set_style(`background-image: url("${uri.replaceAll('"', '%22')}"); background-size: 112px 112px;`);
            this._cover.child.visible = false;
            this._applyAccent(this._accentFromFile(Gio.File.new_for_uri(uri).get_path() ?? ''));
        } else {
            this._cover.set_style(null);
            this._cover.child.visible = true;
            this._applyAccent(null);
        }
    }

    /** A local file is used as it is; a web address is fetched once into ~/.cache/pixelperch/art. */
    _loadArt(url) {
        const token = ++this._artToken;
        if (!url) {
            this._setCover(null);
            return;
        }
        if (url.startsWith('file://')) {
            this._setCover(url);
            return;
        }
        if (!/^https?:\/\//.test(url)) {
            this._setCover(null);
            return;
        }
        const dir = GLib.build_filenamev([GLib.get_user_cache_dir(), 'pixelperch', 'art']);
        const path = GLib.build_filenamev([dir, GLib.compute_checksum_for_string(GLib.ChecksumType.SHA1, url, -1)]);
        if (GLib.file_test(path, GLib.FileTest.EXISTS)) {
            this._setCover(`file://${path}`);
            return;
        }
        this._setCover(null);   // until it has arrived
        let message;
        try {
            message = Soup.Message.new('GET', url);
        } catch (e) {
            return;
        }
        if (!message)
            return;
        this._soup ??= new Soup.Session({timeout: 10});
        this._soup.send_and_read_async(message, GLib.PRIORITY_DEFAULT, this._cancellable, (session, res) => {
            try {
                const bytes = session.send_and_read_finish(res);
                if (message.get_status() !== Soup.Status.OK)
                    return;
                GLib.mkdir_with_parents(dir, 0o755);
                GLib.file_set_contents(path, bytes.get_data());
                if (token === this._artToken)
                    this._setCover(`file://${path}`);
            } catch (e) {
                if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    log(`PixelPerch: cover not loaded: ${e.message}`);
            }
        });
    }

    // ---- the daemon -------------------------------------------------------

    _subscribe() {
        this._signalSub = Gio.DBus.session.signal_subscribe(
            BUS_NAME, IFACE, 'ReminderDue', OBJ_PATH, null,
            Gio.DBusSignalFlags.NONE,
            (_conn, _sender, _path, _iface, _signal, params) => {
                const [what] = params.deepUnpack();
                this._announce(what);
            });
    }

    /** A reminder's time has come: the island opens by itself and says it. */
    _announce(what) {
        if (!this._actor || this._gone)
            return;
        this._announcing = true;
        this._showPage('home');
        this._goToday();
        this._reminder.text = `⏰ ${what}`;
        this._reminder.add_style_class_name('announce');
        this._reminder.show();
        if (this._announceTimer)
            GLib.source_remove(this._announceTimer);
        this._announceTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ANNOUNCE_MS, () => {
            this._announceTimer = 0;
            this._announcing = false;
            if (!this._actor.hover)
                this.close();
            this._refreshReminder();
            return GLib.SOURCE_REMOVE;
        });
        this.open();
    }
}

export default class PixelPerchExtension extends Extension {
    enable() {
        this._island = new Island(this);
        this._island.enable();
    }

    disable() {
        this._island?.destroy();
        this._island = null;
    }
}
