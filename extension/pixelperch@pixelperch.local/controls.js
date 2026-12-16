// What the Controls page shows and changes: volume, brightness, battery and the
// quick toggles (Wi-Fi, Bluetooth, airplane mode, energy saver and a few settings).
// No widgets in here: the page reads the fields and is told by onChange when one
// changed. Every part is optional: a computer without Wi-Fi, a backlight or a
// battery just has that part marked as not available.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const PROPS = 'org.freedesktop.DBus.Properties';
const NM = {name: 'org.freedesktop.NetworkManager', path: '/org/freedesktop/NetworkManager', iface: 'org.freedesktop.NetworkManager'};
const NM_ACTIVE = 'org.freedesktop.NetworkManager.Connection.Active';
const NM_DEVICE = 'org.freedesktop.NetworkManager.Device';
const BLUEZ = {name: 'org.bluez', path: '/org/bluez/hci0', iface: 'org.bluez.Adapter1'};
/** The lowest brightness the slider sets, in percent. */
const BRIGHTNESS_MIN = 5;
const GSD_POWER = {name: 'org.gnome.SettingsDaemon.Power', path: '/org/gnome/SettingsDaemon/Power', iface: 'org.gnome.SettingsDaemon.Power.Screen'};
const GSD_RFKILL = {name: 'org.gnome.SettingsDaemon.Rfkill', path: '/org/gnome/SettingsDaemon/Rfkill', iface: 'org.gnome.SettingsDaemon.Rfkill'};
const UPOWER = {name: 'org.freedesktop.UPower', path: '/org/freedesktop/UPower/devices/DisplayDevice', iface: 'org.freedesktop.UPower.Device'};
// power-profiles-daemon has had two names
const PROFILES = [
    {name: 'org.freedesktop.UPower.PowerProfiles', path: '/org/freedesktop/UPower/PowerProfiles', iface: 'org.freedesktop.UPower.PowerProfiles'},
    {name: 'net.hadess.PowerProfiles', path: '/net/hadess/PowerProfiles', iface: 'net.hadess.PowerProfiles'},
];

/** Toggles that are a setting of the desktop. `on`/`off` are the values to write. */
export const SETTING_TOGGLES = {
    night: {schema: 'org.gnome.settings-daemon.plugins.color', key: 'night-light-enabled', kind: 'bool'},
    dark: {schema: 'org.gnome.desktop.interface', key: 'color-scheme', kind: 'text', on: 'prefer-dark', off: 'default'},
    dnd: {schema: 'org.gnome.desktop.notifications', key: 'show-banners', kind: 'bool', invert: true},
    large: {schema: 'org.gnome.desktop.interface', key: 'text-scaling-factor', kind: 'number', on: 1.25, off: 1.0},
    contrast: {schema: 'org.gnome.desktop.a11y.interface', key: 'high-contrast', kind: 'bool'},
    osk: {schema: 'org.gnome.desktop.a11y.applications', key: 'screen-keyboard-enabled', kind: 'bool'},
    reader: {schema: 'org.gnome.desktop.a11y.applications', key: 'screen-reader-enabled', kind: 'bool'},
};

/** One property of a D-Bus object: done(value), or done(null) if it could not be read. */
export function getProp(bus, target, iface, prop, cancellable, done) {
    bus.call(target.name, target.path, PROPS, 'Get', new GLib.Variant('(ss)', [iface, prop]), new GLib.VariantType('(v)'),
        Gio.DBusCallFlags.NONE, 2000, cancellable, (conn, res) => {
            try {
                done(conn.call_finish(res).get_child_value(0).get_variant().recursiveUnpack());
            } catch (e) {
                if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    done(null);
            }
        });
}

/** All the properties of an interface as an object, or null. */
export function getAll(bus, target, iface, cancellable, done) {
    bus.call(target.name, target.path, PROPS, 'GetAll', new GLib.Variant('(s)', [iface]), new GLib.VariantType('(a{sv})'),
        Gio.DBusCallFlags.NONE, 2000, cancellable, (conn, res) => {
            try {
                done(conn.call_finish(res).get_child_value(0).recursiveUnpack());
            } catch (e) {
                if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    done(null);
            }
        });
}

/** Sets a property; `value` is a GLib.Variant of the right type. */
export function setProp(bus, target, iface, prop, value, cancellable, done = () => {}) {
    bus.call(target.name, target.path, PROPS, 'Set', new GLib.Variant('(ssv)', [iface, prop, value]), null,
        Gio.DBusCallFlags.NONE, 2000, cancellable, (conn, res) => {
            try {
                conn.call_finish(res);
                done(true);
            } catch (e) {
                if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    done(false);
            }
        });
}

export class Controls {
    /**
     * @param {() => void} onChange called (once, a moment after) when anything changed
     * @param {Gio.Cancellable} cancellable
     * @param {{session?: Gio.DBusConnection, system?: Gio.DBusConnection}} buses for tests
     */
    constructor(onChange, cancellable, buses = {}) {
        this._onChange = onChange;
        this._cancellable = cancellable;
        this._session = buses.session ?? Gio.DBus.session;
        this._system = buses.system ?? Gio.DBus.system;
        this._shell = buses.shell ?? null;   // the shell's `Main`: GNOME 49 and later keep the brightness there
        this._scaleHooked = null;            // the brightness scale whose changes we listen to
        this._subs = [];          // [bus, id]
        this._handlers = [];      // [object, id]
        this._timers = new Map();
        this._changeTimer = 0;
        this._started = false;
        this._gone = false;

        this.volume = {ok: false, frac: 0, muted: false, device: '', outputs: 0};
        this.brightness = {ok: false, percent: 0};
        this.battery = {ok: false, percent: 0, charging: false};
        this.wifi = {ok: false, on: false, name: ''};
        this.bluetooth = {ok: false, on: false};
        this.airplane = {ok: false, on: false};
        this.saver = {ok: false, on: false};
        this._profiles = null;     // which name power-profiles-daemon answered to
        this._settings = new Map();
    }

    start() {
        if (this._started)
            return;
        this._started = true;
        this._startVolume();
        this._readAll();
        this._watch(this._session, GSD_POWER.name, () => this._readBrightness());
        this._watch(this._session, GSD_RFKILL.name, () => this._readAirplane());
        this._watch(this._system, UPOWER.name, () => this._readBattery());
        this._watch(this._system, BLUEZ.name, () => this._readBluetooth());
        this._watch(this._system, NM.name, () => this._readWifi());
        for (const p of PROFILES)
            this._watch(this._system, p.name, () => this._readSaver());
        for (const [id, def] of Object.entries(SETTING_TOGGLES)) {
            const source = Gio.SettingsSchemaSource.get_default();
            if (!source?.lookup(def.schema, true) || !source.lookup(def.schema, true).has_key(def.key))
                continue;
            const settings = new Gio.Settings({schema_id: def.schema});
            this._settings.set(id, settings);
            this._handlers.push([settings, settings.connect(`changed::${def.key}`, () => this._changed())]);
        }
    }

    stop() {
        this._gone = true;
        for (const [bus, id] of this._subs)
            bus.signal_unsubscribe(id);
        this._subs = [];
        for (const [object, id] of this._handlers) {
            try {
                object.disconnect(id);
            } catch (e) {
                // the object is gone already
            }
        }
        this._handlers = [];
        this._scaleHooked = null;
        for (const id of this._timers.values())
            GLib.source_remove(id);
        this._timers.clear();
        if (this._changeTimer) {
            GLib.source_remove(this._changeTimer);
            this._changeTimer = 0;
        }
        if (this._ownMixer) {
            try {
                this._mixer.close();
            } catch (e) {
                // already closed
            }
        }
        this._mixer = null;
    }

    // -- plumbing

    _changed() {
        if (this._gone || this._changeTimer)
            return;
        this._changeTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 60, () => {
            this._changeTimer = 0;
            if (!this._gone)
                this._onChange();
            return GLib.SOURCE_REMOVE;
        });
    }

    /** Reads again (after a moment) whenever a service on the bus says a property changed. */
    _watch(bus, sender, read) {
        const id = bus.signal_subscribe(sender, null, 'PropertiesChanged', null, null, Gio.DBusSignalFlags.NONE, () => {
            if (this._timers.has(read))
                GLib.source_remove(this._timers.get(read));
            this._timers.set(read, GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
                this._timers.delete(read);
                read();
                return GLib.SOURCE_REMOVE;
            }));
        });
        this._subs.push([bus, id]);
    }

    _readAll() {
        this._readBrightness();
        this._readAirplane();
        this._readBattery();
        this._readBluetooth();
        this._readWifi();
        this._readSaver();
    }

    // -- brightness
    //
    // GNOME 49 moved the screen brightness from gnome-settings-daemon into the shell: the
    // D-Bus interface org.gnome.SettingsDaemon.Power.Screen is gone, and the value is
    // Main.brightnessManager.globalScale (0 to 1). That scale is missing when no screen
    // can be dimmed from software (a desktop with an ordinary monitor). Older versions
    // still answer on D-Bus, so that stays as the way for them.

    /** The shell's brightness scale, or null. */
    _scale() {
        try {
            return this._shell?.brightnessManager?.globalScale ?? null;
        } catch (e) {
            return null;
        }
    }

    _readBrightness() {
        const scale = this._scale();
        if (scale) {
            if (this._scaleHooked !== scale) {
                try {
                    this._handlers.push([scale, scale.connect('notify::value', () => this._readBrightness())]);
                    this._scaleHooked = scale;
                } catch (e) {
                    log(`PixelPerch: cannot listen to the brightness: ${e.message}`);
                }
            }
            const value = Number(scale.value);
            this.brightness = Number.isFinite(value)
                ? {ok: true, percent: Math.round(Math.min(1, Math.max(0, value)) * 100)}
                : {ok: false, percent: 0};
            this._changed();
            return;
        }
        getProp(this._session, GSD_POWER, GSD_POWER.iface, 'Brightness', this._cancellable, value => {
            this.brightness = {ok: typeof value === 'number' && value >= 0, percent: typeof value === 'number' ? Math.max(0, value) : 0};
            this._changed();
        });
    }

    /** Looks again: the shell's scale can appear later than the page (a monitor plugged in). */
    refresh() {
        this._readBrightness();
    }

    setBrightness(percent) {
        if (!this.brightness.ok)
            return;
        // never to zero: a black screen can't be brought back with this slider
        const value = Math.min(100, Math.max(BRIGHTNESS_MIN, Math.round(percent)));
        this.brightness.percent = value;
        const scale = this._scale();
        if (scale) {
            try {
                scale.value = value / 100;
            } catch (e) {
                log(`PixelPerch: cannot set the brightness: ${e.message}`);
            }
            return;
        }
        setProp(this._session, GSD_POWER, GSD_POWER.iface, 'Brightness', new GLib.Variant('i', value), this._cancellable);
    }

    // -- battery

    _readBattery() {
        getAll(this._system, UPOWER, UPOWER.iface, this._cancellable, all => {
            const present = !!all && all.IsPresent === true && typeof all.Percentage === 'number';
            // State: 1 charging, 4 fully charged, 5 waiting to charge
            this.battery = {ok: present, percent: present ? Math.round(all.Percentage) : 0, charging: present && [1, 4, 5].includes(all.State)};
            this._changed();
        });
    }

    // -- Wi-Fi

    _readWifi() {
        getAll(this._system, NM, NM.iface, this._cancellable, all => {
            if (!all || typeof all.WirelessEnabled !== 'boolean') {
                this.wifi = {ok: false, on: false, name: ''};
                this._changed();
                return;
            }
            const on = all.WirelessEnabled;
            const devices = all.Devices ?? [];
            const active = all.ActiveConnections ?? [];
            const finish = (hasWifi, name) => {
                this.wifi = {ok: hasWifi, on, name: on ? name : ''};
                this._changed();
            };
            // is there a Wi-Fi device (type 2), and what is the Wi-Fi connection called
            let pending = devices.length + active.length;
            let hasWifi = false;
            let name = '';
            if (pending === 0) {
                finish(false, '');
                return;
            }
            const one = () => {
                if (--pending === 0)
                    finish(hasWifi, name);
            };
            for (const path of devices) {
                getProp(this._system, {...NM, path}, NM_DEVICE, 'DeviceType', this._cancellable, type => {
                    if (type === 2)
                        hasWifi = true;
                    one();
                });
            }
            for (const path of active) {
                getAll(this._system, {...NM, path}, NM_ACTIVE, this._cancellable, props => {
                    if (props?.Type === '802-11-wireless' && !name)
                        name = String(props.Id ?? '');
                    one();
                });
            }
        });
    }

    toggleWifi() {
        if (!this.wifi.ok)
            return;
        this.wifi.on = !this.wifi.on;
        this._changed();
        setProp(this._system, NM, NM.iface, 'WirelessEnabled', new GLib.Variant('b', this.wifi.on), this._cancellable);
    }

    // -- Bluetooth

    _readBluetooth() {
        getProp(this._system, BLUEZ, BLUEZ.iface, 'Powered', this._cancellable, value => {
            this.bluetooth = {ok: typeof value === 'boolean', on: value === true};
            this._changed();
        });
    }

    toggleBluetooth() {
        if (!this.bluetooth.ok)
            return;
        this.bluetooth.on = !this.bluetooth.on;
        this._changed();
        setProp(this._system, BLUEZ, BLUEZ.iface, 'Powered', new GLib.Variant('b', this.bluetooth.on), this._cancellable);
    }

    // -- airplane mode

    _readAirplane() {
        getAll(this._session, GSD_RFKILL, GSD_RFKILL.iface, this._cancellable, all => {
            this.airplane = {ok: !!all && all.HasAirplaneMode === true && typeof all.AirplaneMode === 'boolean', on: all?.AirplaneMode === true};
            this._changed();
        });
    }

    toggleAirplane() {
        if (!this.airplane.ok)
            return;
        this.airplane.on = !this.airplane.on;
        this._changed();
        setProp(this._session, GSD_RFKILL, GSD_RFKILL.iface, 'AirplaneMode', new GLib.Variant('b', this.airplane.on), this._cancellable);
    }

    // -- energy saver (power-profiles-daemon)

    _readSaver(index = 0) {
        const target = PROFILES[index];
        getProp(this._system, target, target.iface, 'ActiveProfile', this._cancellable, value => {
            if (typeof value !== 'string') {
                if (index + 1 < PROFILES.length) {
                    this._readSaver(index + 1);
                    return;
                }
                this.saver = {ok: false, on: false};
                this._changed();
                return;
            }
            this._profiles = target;
            this.saver = {ok: true, on: value === 'power-saver'};
            this._changed();
        });
    }

    toggleSaver() {
        if (!this.saver.ok || !this._profiles)
            return;
        this.saver.on = !this.saver.on;
        this._changed();
        setProp(this._system, this._profiles, this._profiles.iface, 'ActiveProfile',
            new GLib.Variant('s', this.saver.on ? 'power-saver' : 'balanced'), this._cancellable);
    }

    // -- toggles that are settings

    settingAvailable(id) {
        return this._settings.has(id);
    }

    settingOn(id) {
        const settings = this._settings.get(id);
        const def = SETTING_TOGGLES[id];
        if (!settings)
            return false;
        switch (def.kind) {
        case 'bool':
            return settings.get_boolean(def.key) !== !!def.invert;
        case 'text':
            return settings.get_string(def.key) === def.on;
        default:
            return settings.get_double(def.key) > def.off + 0.001;
        }
    }

    toggleSetting(id) {
        const settings = this._settings.get(id);
        const def = SETTING_TOGGLES[id];
        if (!settings)
            return;
        const on = !this.settingOn(id);
        switch (def.kind) {
        case 'bool':
            settings.set_boolean(def.key, on !== !!def.invert);
            break;
        case 'text':
            settings.set_string(def.key, on ? def.on : def.off);
            break;
        default:
            settings.set_double(def.key, on ? def.on : def.off);
        }
        this._changed();
    }

    // -- volume (the shell's sound control, libgnome-volume-control)

    async _startVolume() {
        try {
            try {
                const volumeModule = await import('resource:///org/gnome/shell/ui/status/volume.js');
                if (typeof volumeModule.getMixerControl === 'function')
                    this._mixer = volumeModule.getMixerControl();
            } catch (e) {
                // the shell's own is not offered: one of our own below
            }
            if (!this._mixer) {
                const Gvc = (await import('gi://Gvc')).default;
                this._mixer = new Gvc.MixerControl({name: 'PixelPerch'});
                this._ownMixer = true;
                this._mixer.open();
            }
        } catch (e) {
            log(`PixelPerch: no sound control: ${e.message}`);
            return;
        }
        if (this._gone)
            return;
        const mixer = this._mixer;
        for (const signal of ['default-sink-changed', 'stream-added', 'stream-removed', 'state-changed']) {
            try {
                this._handlers.push([mixer, mixer.connect(signal, () => this._readVolume())]);
            } catch (e) {
                // a signal this version does not have
            }
        }
        this._readVolume();
    }

    /** Looks at the default output again, and follows its changes. */
    _readVolume() {
        if (this._gone || !this._mixer)
            return;
        const sink = this._mixer.get_default_sink?.() ?? null;
        if (sink !== this._sink) {
            if (this._sinkHandlers) {
                for (const id of this._sinkHandlers)
                    this._sink?.disconnect(id);
            }
            this._sinkHandlers = [];
            this._sink = sink;
            if (sink) {
                for (const signal of ['notify::volume', 'notify::is-muted', 'notify::port'])
                    this._sinkHandlers.push(sink.connect(signal, () => this._readVolume()));
            }
        }
        if (!sink) {
            this.volume = {ok: false, frac: 0, muted: false, device: '', outputs: 0};
            this._changed();
            return;
        }
        const norm = this._mixer.get_vol_max_norm();
        const sinks = this._mixer.get_sinks?.() ?? [];
        this.volume = {
            ok: norm > 0,
            frac: norm > 0 ? Math.min(1, sink.volume / norm) : 0,
            muted: !!sink.is_muted,
            device: sink.port?.human_port || sink.description || '',
            outputs: sinks.length,
        };
        this._changed();
    }

    setVolume(frac) {
        if (!this._sink || !this._mixer)
            return;
        const norm = this._mixer.get_vol_max_norm();
        const value = Math.round(Math.min(1, Math.max(0, frac)) * norm);
        this._sink.volume = value;
        this._sink.push_volume();
        if (this._sink.is_muted && value > 0)
            this._sink.change_is_muted(false);
        this.volume.frac = Math.min(1, Math.max(0, frac));
    }

    toggleMute() {
        if (!this._sink)
            return;
        this._sink.change_is_muted(!this._sink.is_muted);
    }

    /** The next output device becomes the default. */
    nextOutput() {
        const sinks = this._mixer?.get_sinks?.() ?? [];
        if (sinks.length < 2 || !this._sink)
            return;
        const at = sinks.findIndex(s => s.id === this._sink.id);
        this._mixer.set_default_sink(sinks[(at + 1) % sinks.length]);
    }
}
