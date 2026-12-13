// The numbers behind the Screen time page: how long each app was in front (fg) and how long it
// was playing media while another window was in front (bg), per day, in seconds. Plain data and
// plain functions, so that they can be tested without the shell.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

export const KEEP_DAYS = 35;
const MAX_ID = 200;
const MAX_SECONDS = 86400 * 2;   // one app can't have more than that in a day

/** "2026-12-13" for a Date, in local time. */
export function dayKey(date) {
    const two = n => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

/** The keys of the last n days, oldest first, today last. */
export function lastDayKeys(today, n) {
    const keys = [];
    for (let i = n - 1; i >= 0; i--)
        keys.push(dayKey(new Date(today.getFullYear(), today.getMonth(), today.getDate() - i)));
    return keys;
}

/** "5 h 21 min", "2 h", "41 min", "<1 min" (and "0 min" for nothing at all). */
export function formatDuration(seconds) {
    const total = Math.max(0, Math.round(Number(seconds) || 0));
    if (total === 0)
        return '0 min';
    const minutes = Math.floor(total / 60);
    if (minutes < 1)
        return '<1 min';
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    if (hours === 0)
        return `${minutes} min`;
    return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

export class UsageLog {
    constructor() {
        this.days = {};   // "2026-12-13" -> {"firefox.desktop": {fg, bg}}
    }

    add(day, appId, seconds, kind) {
        if (!appId || typeof appId !== 'string' || !(seconds > 0) || (kind !== 'fg' && kind !== 'bg'))
            return;
        const apps = this.days[day] ??= {};
        const entry = apps[appId.slice(0, MAX_ID)] ??= {fg: 0, bg: 0};
        entry[kind] = Math.min(MAX_SECONDS, entry[kind] + seconds);
    }

    /** Adds what another log (from the file) holds to this one. */
    merge(other) {
        for (const [day, apps] of Object.entries(other.days)) {
            for (const [id, entry] of Object.entries(apps)) {
                this.add(day, id, entry.fg, 'fg');
                this.add(day, id, entry.bg, 'bg');
            }
        }
    }

    /** Apps for the given days added together: [{id, fg, bg}], the most used first. */
    apps(days) {
        const sums = new Map();
        for (const day of days) {
            for (const [id, entry] of Object.entries(this.days[day] ?? {})) {
                const sum = sums.get(id) ?? {id, fg: 0, bg: 0};
                sum.fg += entry.fg;
                sum.bg += entry.bg;
                sums.set(id, sum);
            }
        }
        return [...sums.values()].sort((a, b) => b.fg - a.fg || b.bg - a.bg || a.id.localeCompare(b.id));
    }

    /** Time in front, over the given days. */
    total(days) {
        return this.apps(days).reduce((sum, app) => sum + app.fg, 0);
    }

    /** Forgets days older than KEEP_DAYS before today. */
    prune(today) {
        const keep = new Set(lastDayKeys(today, KEEP_DAYS));
        for (const day of Object.keys(this.days)) {
            if (!keep.has(day))
                delete this.days[day];
        }
    }

    clear() {
        this.days = {};
    }

    isEmpty() {
        return Object.keys(this.days).length === 0;
    }

    toJSON() {
        const days = {};
        for (const [day, apps] of Object.entries(this.days)) {
            days[day] = {};
            for (const [id, entry] of Object.entries(apps))
                days[day][id] = {fg: Math.round(entry.fg), bg: Math.round(entry.bg)};
        }
        return {version: 1, days};
    }

    /** Reads what toJSON wrote. Anything that doesn't look right is left out, never an error. */
    static fromJSON(data) {
        const log = new UsageLog();
        const days = data && typeof data === 'object' ? data.days : null;
        if (!days || typeof days !== 'object')
            return log;
        for (const [day, apps] of Object.entries(days)) {
            if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !apps || typeof apps !== 'object')
                continue;
            for (const [id, entry] of Object.entries(apps)) {
                if (!entry || typeof entry !== 'object')
                    continue;
                const fg = Number(entry.fg);
                const bg = Number(entry.bg);
                log.add(day, id, Number.isFinite(fg) && fg > 0 ? fg : 0, 'fg');
                log.add(day, id, Number.isFinite(bg) && bg > 0 ? bg : 0, 'bg');
            }
        }
        return log;
    }
}

/** Where the numbers are kept, next to the notes and reminders. */
export function usagePath() {
    const base = GLib.getenv('PIXELPERCH_DATA') || GLib.build_filenamev([GLib.get_user_data_dir(), 'pixelperch']);
    return GLib.build_filenamev([base, 'screentime.json']);
}

function encode(log) {
    return new TextEncoder().encode(JSON.stringify(log.toJSON()));
}

function ensureFolder(path) {
    GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o700);
}

/** Writes the file (private to the user); done(error or null) is called when it is on disk. */
export function saveUsage(log, path, cancellable, done) {
    try {
        ensureFolder(path);
        Gio.File.new_for_path(path).replace_contents_async(
            encode(log), null, false, Gio.FileCreateFlags.PRIVATE, cancellable,
            (file, res) => {
                try {
                    file.replace_contents_finish(res);
                    done?.(null);
                } catch (e) {
                    done?.(e);
                }
            });
    } catch (e) {
        done?.(e);
    }
}

/** The same, waiting for it: used when the shell is shutting down. */
export function saveUsageSync(log, path) {
    ensureFolder(path);
    Gio.File.new_for_path(path).replace_contents(encode(log), null, false, Gio.FileCreateFlags.PRIVATE, null);
}

/** Reads the file: callback(log), an empty log when there is none yet, or (null, error) when it can't be read. */
export function loadUsage(path, cancellable, callback) {
    Gio.File.new_for_path(path).load_contents_async(cancellable, (file, res) => {
        try {
            const [, bytes] = file.load_contents_finish(res);
            callback(UsageLog.fromJSON(JSON.parse(new TextDecoder().decode(bytes))), null);
        } catch (e) {
            if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                callback(new UsageLog(), null);
            else
                callback(null, e);
        }
    });
}
