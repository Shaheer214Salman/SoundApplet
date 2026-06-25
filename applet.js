// ============================================================
//  sound@brahim — Premium Sound Applet
//  Now Playing card + Volume slider with amplification
//  Author: Brahim Salem — Linux Mint 22.x / Cinnamon 5.x-6.x
// ============================================================

const GLib      = imports.gi.GLib;
const GdkPixbuf = imports.gi.GdkPixbuf;
const Gio       = imports.gi.Gio;
const St        = imports.gi.St;
const Clutter   = imports.gi.Clutter;
const Cairo     = imports.cairo;
const Main      = imports.ui.main;
const Mainloop  = imports.mainloop;

const { TextIconApplet, AllowedLayout, AppletPopupMenu } = imports.ui.applet;
const { PopupMenuManager, PopupMenuSection }             = imports.ui.popupMenu;
const { SignalManager }                                  = imports.misc.signalManager;
const { AppletSettings }                                 = imports.ui.settings;
const Tooltips = imports.ui.tooltips;

// ── helpers ──────────────────────────────────────────────────
function sh(cmd) {
    try {
        let [ok, out] = GLib.spawn_command_line_sync(cmd);
        if (ok && out) return imports.byteArray.toString(out).trim();
    } catch(e) {}
    return '';
}
function run(cmd) {
    try { GLib.spawn_command_line_async(cmd); } catch(e) {}
}
function shStatus(cmd) {
    try {
        let [ok, out, err, status] = GLib.spawn_command_line_sync(cmd);
        return {
            ok: ok && status === 0,
            status: status,
            stdout: out ? imports.byteArray.toString(out).trim() : '',
            stderr: err ? imports.byteArray.toString(err).trim() : ''
        };
    } catch(e) {
        return { ok: false, status: -1, stdout: '', stderr: String(e) };
    }
}
function sym(name, size) {
    return new St.Icon({ icon_name: name, icon_type: St.IconType.SYMBOLIC, icon_size: size || 16 });
}

// ── EasyEffects ──────────────────────────────────────────────
//
// All calls into EasyEffects's CLI are non-blocking. `easyeffects
// --load-preset` / `--presets` talk to an already-running instance
// fast, but when EasyEffects is closed the same command cold-starts
// the whole GTK app, which can take 1-3+ seconds. We use
// Gio.Subprocess with async communicate so this never freezes
// Cinnamon's main loop, cold-start or not.
function asyncRunCapture(argv, cb) {
    try {
        let proc = Gio.Subprocess.new(
            argv,
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
        );
        proc.communicate_utf8_async(null, null, (proc_, res) => {
            try {
                let [, stdout, stderr] = proc_.communicate_utf8_finish(res);
                let status = proc_.get_exit_status();
                cb({ ok: status === 0, status: status, stdout: (stdout || '').trim(), stderr: (stderr || '').trim() });
            } catch(e) {
                cb({ ok: false, status: -1, stdout: '', stderr: String(e) });
            }
        });
    } catch(e) {
        cb({ ok: false, status: -1, stdout: '', stderr: String(e) });
    }
}

// Async, non-blocking preset load. cb(true/false). We do NOT gate
// this on a `pgrep -x easyeffects` liveness check — that can report
// "not running" even when EasyEffects is genuinely up (e.g. Flatpak),
// silently skipping every live reload. The actual `--presets` /
// `--load-preset` calls are the real source of truth.
function loadEasyEffectsPresetAsync(presetName, cb) {
    cb = cb || function(){};
    if (!presetName) { cb(false); return; }
    asyncRunCapture(['easyeffects', '--presets'], (listed) => {
        if (!listed.ok) {
            global.log('Sound Applet: EasyEffects — could not list presets: ' + listed.stderr);
            cb(false);
            return;
        }
        let names = listed.stdout
            .split('\n')
            .map(l => l.replace(/^(Output|Input) Presets:\s*/i, ''))
            .join(',')
            .split(',')
            .map(s => s.trim())
            .filter(Boolean);
        if (names.indexOf(presetName) === -1) {
            global.log('Sound Applet: EasyEffects — preset "' + presetName + '" not found. Available: ' + names.join(', '));
            cb(false);
            return;
        }
        asyncRunCapture(['easyeffects', '--load-preset', presetName], (result) => {
            if (result.ok) {
                global.log('Sound Applet: EasyEffects — loaded preset "' + presetName + '"');
            } else {
                global.log('Sound Applet: EasyEffects — load-preset failed (exit ' + result.status + '): ' + result.stderr);
            }
            cb(result.ok);
        });
    });
}

function checkEasyEffectsRunning() {
    return !!sh('pgrep -x easyeffects');
}

const EASYEFFECTS_PRESET_PATH = GLib.get_home_dir() + '/.config/easyeffects/output/';

function readEasyEffectsPreset(presetName) {
    try {
        let path = EASYEFFECTS_PRESET_PATH + presetName + '.json';
        let [ok, contents] = GLib.file_get_contents(path);
        if (!ok) return null;
        return JSON.parse(imports.byteArray.toString(contents));
    } catch(e) {
        global.log('Sound Applet: EasyEffects — failed to read preset: ' + e);
        return null;
    }
}

function writeEasyEffectsPreset(presetName, data) {
    try {
        let path = EASYEFFECTS_PRESET_PATH + presetName + '.json';
        GLib.file_set_contents(path, JSON.stringify(data, null, 4));
        return true;
    } catch(e) {
        global.log('Sound Applet: EasyEffects — failed to write preset: ' + e);
        return false;
    }
}

// Finds the band key (e.g. 'band0', 'band9') whose "type" matches the
// requested shelf type ('Lo-shelf' or 'Hi-shelf') — NOT a hardcoded
// index, since different presets put these at different positions.
function findBandByType(channelObj, shelfType) {
    if (!channelObj) return null;
    let keys = Object.keys(channelObj).filter(k => /^band\d+$/.test(k));
    keys.sort((a, b) => parseInt(a.slice(4), 10) - parseInt(b.slice(4), 10));
    for (let k of keys) {
        if (channelObj[k] && channelObj[k].type === shelfType) return k;
    }
    return null;
}

function setEasyEffectsBandGain(presetName, shelfType, gainDb, cb) {
    cb = cb || function(){};
    let data = readEasyEffectsPreset(presetName);
    if (!data || !data.output || !data.output['equalizer#0']) {
        global.log('Sound Applet: EasyEffects — preset "' + presetName + '" missing equalizer#0');
        cb(false);
        return;
    }
    let eq = data.output['equalizer#0'];
    let touched = false;
    for (let ch of ['left', 'right']) {
        let band = findBandByType(eq[ch], shelfType);
        if (band) { eq[ch][band].gain = gainDb; touched = true; }
    }
    if (!touched) {
        global.log('Sound Applet: EasyEffects — no ' + shelfType + ' band found in preset "' + presetName + '"');
        cb(false);
        return;
    }
    if (!writeEasyEffectsPreset(presetName, data)) { cb(false); return; }
    loadEasyEffectsPresetAsync(presetName, cb);
}

function getEasyEffectsBandGain(presetName, shelfType) {
    let data = readEasyEffectsPreset(presetName);
    if (!data || !data.output || !data.output['equalizer#0']) return null;
    let eq = data.output['equalizer#0'];
    let band = findBandByType(eq.left, shelfType);
    if (band && typeof eq.left[band].gain === 'number') return eq.left[band].gain;
    return null;
}


// ── GLib.Variant recursive unwrap ────────────────────────────
function unpackV(v) {
    if (v === null || v === undefined) return v;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v;
    if (typeof v.unpack === 'function') return unpackV(v.unpack());
    if (typeof v.deepUnpack === 'function') {
        const u = v.deepUnpack();
        if (u !== v) return unpackV(u);
    }
    if (Array.isArray(v)) return v.map(x => unpackV(x));
    if (typeof v === 'object') {
        const out = {};
        for (const k of Object.keys(v)) out[k] = unpackV(v[k]);
        return out;
    }
    return v;
}

// ── Cairo slider — macOS pill style (chameleonic accent) ────
function mkCairoSlider(maxVal, ampAt, onValueChanged, accentColor) {
    const H = 28;
    const R = H / 2;

    const wrap = new St.DrawingArea({ reactive: true, style: 'height:' + H + 'px;' });
    wrap._value  = 0;
    wrap._maxVal = maxVal;
    wrap._ampAt  = ampAt || null;
    wrap._cb     = onValueChanged;
    wrap._dragging = false;
    wrap._accent = accentColor || [0.10, 0.53, 1.0];

    wrap.connect('repaint', (area) => {
        const cr    = area.get_context();
        const alloc = area.get_allocation_box();
        const W     = alloc.x2 - alloc.x1;
        if (W < 2) { cr.$dispose(); return; }

        const val   = wrap._value;
        const max   = wrap._maxVal;
        const amp   = wrap._ampAt;
        const x100  = amp ? W * (amp / max) : W;
        const xFill = Math.min(W, (val / max) * W);
        const KR    = R - 2;
        const KX    = Math.max(KR + 2, Math.min(W - KR - 2, xFill));
        const [ar, ag, ab] = wrap._accent;

        cr.setOperator(Cairo.Operator.CLEAR); cr.paint();
        cr.setOperator(Cairo.Operator.OVER);

        function pill(x, y, w, h) {
            if (w <= 0) return;
            const pr = Math.min(h / 2, w / 2);
            cr.newPath();
            cr.arc(x + pr,     y + pr,     pr, Math.PI,     3*Math.PI/2);
            cr.arc(x + w - pr, y + pr,     pr, 3*Math.PI/2, 0);
            cr.arc(x + w - pr, y + h - pr, pr, 0,           Math.PI/2);
            cr.arc(x + pr,     y + h - pr, pr, Math.PI/2,   Math.PI);
            cr.closePath();
        }

        // Track
        pill(0, 0, W, H);
        cr.setSourceRGBA(1, 1, 1, 0.18); cr.fill();

        // Red zone bg
        if (amp && x100 < W) {
            pill(0, 0, W, H); cr.clip();
            cr.rectangle(x100, 0, W - x100, H);
            cr.setSourceRGBA(1.0, 0.18, 0.18, 0.20); cr.fill();
            cr.resetClip();
        }

        // Accent fill
        if (xFill > 0) {
            const xBlue = Math.min(xFill, x100);
            if (xBlue > 0) {
                pill(0, 0, W, H); cr.clip();
                cr.rectangle(0, 0, xBlue, H);
                cr.setSourceRGBA(ar, ag, ab, 0.92); cr.fill();
                cr.resetClip();
            }
            if (amp && xFill > x100) {
                pill(0, 0, W, H); cr.clip();
                cr.rectangle(x100, 0, xFill - x100, H);
                cr.setSourceRGBA(Math.min(1, ar*1.2), Math.min(1, ag*0.8), Math.min(1, ab*0.8), 0.90); cr.fill();
                cr.resetClip();
            }
        }

        // 100% tick
        if (amp && x100 > 0 && x100 < W) {
            cr.newPath();
            cr.moveTo(x100, 3); cr.lineTo(x100, H - 3);
            cr.setSourceRGBA(1, 1, 1, 0.50); cr.setLineWidth(1.5); cr.stroke();
        }

        // Knob - white with accent glow
        cr.newPath();
        cr.arc(KX, H / 2, KR, 0, 2 * Math.PI);
        cr.setSourceRGBA(1, 1, 1, 0.97); cr.fill();
        cr.newPath();
        cr.arc(KX, H / 2, KR, 0, 2 * Math.PI);
        cr.setSourceRGBA(ar*0.8, ag*0.8, ab*0.8, 0.3); cr.setLineWidth(2.5); cr.stroke();
        cr.newPath();
        cr.arc(KX, H / 2, KR, 0, 2 * Math.PI);
        cr.setSourceRGBA(0, 0, 0, 0.14); cr.setLineWidth(0.8); cr.stroke();

        cr.$dispose();
    });

    wrap.setValue = function(v) {
        const c = Math.max(0, Math.min(wrap._maxVal, v));
        if (c === wrap._value) return;
        wrap._value = c;
        wrap.queue_repaint();
    };

    wrap.setAccent = function(color) {
        wrap._accent = color || [0.10, 0.53, 1.0];
        wrap.queue_repaint();
    };

    function posToVal(area, eventX) {
        const alloc = area.get_allocation_box();
        const W = alloc.x2 - alloc.x1;
        const [ax] = area.get_transformed_position();
        return Math.max(0, Math.min(1, (eventX - ax) / W)) * wrap._maxVal;
    }

    wrap.connect('button-press-event', (a, ev) => {
        wrap._dragging = true;
        let [bx] = ev.get_coords();
        let v = posToVal(a, bx);
        wrap.setValue(v); 
        if (wrap._cb) wrap._cb(v);
        return Clutter.EVENT_STOP;
    });
    
    wrap.connect('motion-event', (a, ev) => {
        if (!wrap._dragging) return Clutter.EVENT_PROPAGATE;
        let [bx] = ev.get_coords();
        let v = posToVal(a, bx);
        wrap.setValue(v); 
        if (wrap._cb) wrap._cb(v);
        return Clutter.EVENT_STOP;
    });
    
    wrap.connect('button-release-event', () => { 
        wrap._dragging = false; 
        return Clutter.EVENT_STOP; 
    });

    let scrollTimer = null;
    wrap.connect('scroll-event', (a, ev) => {
        const step = wrap._maxVal * 0.04;
        const dir  = ev.get_scroll_direction();
        let nv = wrap._value;
        if (dir === Clutter.ScrollDirection.UP   || dir === Clutter.ScrollDirection.RIGHT)
            nv = Math.min(wrap._maxVal, nv + step);
        else if (dir === Clutter.ScrollDirection.DOWN || dir === Clutter.ScrollDirection.LEFT)
            nv = Math.max(0, nv - step);
        else return Clutter.EVENT_STOP;
        wrap.setValue(nv);
        if (scrollTimer) { Mainloop.source_remove(scrollTimer); scrollTimer = null; }
        const cap = nv;
        scrollTimer = Mainloop.timeout_add(80, () => { if (wrap._cb) wrap._cb(cap); scrollTimer = null; return false; });
        return Clutter.EVENT_STOP;
    });

    return wrap;
}

// ── toggle switch — small pill switch (chameleonic accent) ──
function mkToggleSwitch(initial, onToggle, accentColor) {
    const W = 36, H = 20, R = H / 2;
    const wrap = new St.DrawingArea({ reactive: true, style: 'width:' + W + 'px; height:' + H + 'px;' });
    wrap._on = !!initial;
    wrap._cb = onToggle;
    wrap._accent = accentColor || [0.10, 0.53, 1.0];

    wrap.connect('repaint', (area) => {
        const cr = area.get_context();
        const [ar, ag, ab] = wrap._accent;
        
        cr.setOperator(Cairo.Operator.CLEAR); cr.paint();
        cr.setOperator(Cairo.Operator.OVER);

        cr.newPath();
        cr.arc(R,     R, R, Math.PI/2,  3*Math.PI/2);
        cr.arc(W - R, R, R, -Math.PI/2, Math.PI/2);
        cr.closePath();
        if (wrap._on) {
            cr.setSourceRGBA(ar, ag, ab, 0.95);
        } else {
            cr.setSourceRGBA(1, 1, 1, 0.18);
        }
        cr.fill();

        const kx = wrap._on ? W - R : R;
        cr.newPath();
        cr.arc(kx, R, R - 3, 0, 2 * Math.PI);
        cr.setSourceRGBA(1, 1, 1, 0.97); cr.fill();
        
        if (wrap._on) {
            cr.newPath();
            cr.arc(kx, R, R - 3, 0, 2 * Math.PI);
            cr.setSourceRGBA(ar*0.5, ag*0.5, ab*0.5, 0.3); cr.setLineWidth(2); cr.stroke();
        }

        cr.$dispose();
    });

    wrap.connect('button-press-event', () => {
        if (!wrap.reactive) return Clutter.EVENT_STOP;
        wrap._on = !wrap._on;
        wrap.queue_repaint();
        if (wrap._cb) wrap._cb(wrap._on);
        return Clutter.EVENT_STOP;
    });

    wrap.setOn = function(v) { wrap._on = !!v; wrap.queue_repaint(); };
    wrap.setAccent = function(color) {
        wrap._accent = color || [0.10, 0.53, 1.0];
        wrap.queue_repaint();
    };
    return wrap;
}

// ── hardware sink resolution ─────────────────────────────────
// Volume must always target the real hardware output, not whatever
// happens to be @DEFAULT_SINK@ at the moment. Apps like EasyEffects
// (and our own PipeWire EQ backend, a bit further down) reassign the
// default sink to a virtual node when they start up. EasyEffects in
// particular passes audio through to hardware near-flat, so its own
// virtual sink's "volume" control doesn't reliably attenuate the
// final sound — once it becomes @DEFAULT_SINK@, the applet's slider
// silently stops affecting what you actually hear. Pinning to the
// real ALSA hardware sink instead keeps the applet in control no
// matter what other software has claimed the system default.
let _hwSinkCache = { name: null, timestamp: 0 };
const HW_SINK_TTL = 4000;
const VIRTUAL_SINK_PATTERNS = [
    /easyeffects/i, /eq_brahim/i, /\bnull\b/i, /\.monitor$/i,
    /sound[_-]?applet/i
];

function resolveHardwareSink() {
    let now = Date.now();
    if (_hwSinkCache.name && (now - _hwSinkCache.timestamp) < HW_SINK_TTL) {
        return _hwSinkCache.name;
    }
    let out = sh('pactl list short sinks');
    let best = null;
    if (out) {
        let names = out.split('\n')
            .filter(Boolean)
            .map(line => line.split('\t')[1])
            .filter(Boolean)
            .filter(n => !VIRTUAL_SINK_PATTERNS.some(re => re.test(n)));
        // Prefer a genuine ALSA hardware sink; fall back to whatever's left.
        best = names.find(n => /^alsa_output/.test(n)) || names[0] || null;
    }
    _hwSinkCache.name = best;
    _hwSinkCache.timestamp = now;
    return best;
}

// What every volume call should actually target. Falls back to
// @DEFAULT_SINK@ only if no real hardware sink could be found at all
// (e.g. a system with no ALSA sinks visible to PulseAudio/PipeWire).
function targetSink() {
    return resolveHardwareSink() || '@DEFAULT_SINK@';
}

// ── volume ───────────────────────────────────────────────────
let _lastVolume = -1;
let _lastMuted  = false;
let _volumeCache = { volume: 50, muted: false, timestamp: 0 };
const CACHE_TTL = 200;

function getVolume() {
    let now = Date.now();
    if (_volumeCache.timestamp > 0 && (now - _volumeCache.timestamp) < CACHE_TTL) {
        return _volumeCache.volume;
    }
    
    let out = sh('pactl get-sink-volume ' + targetSink());
    if (out) {
        let m = out.match(/(\d+)%/);
        if (m) { 
            _lastVolume = Math.min(parseInt(m[1], 10), 150);
            _volumeCache.volume = _lastVolume;
            _volumeCache.timestamp = now;
            return _lastVolume;
        }
    }
    let am = sh('amixer get Master');
    if (am) {
        let m = am.match(/\[(\d+)%\]/);
        if (m) { 
            _lastVolume = Math.min(parseInt(m[1], 10), 150);
            _volumeCache.volume = _lastVolume;
            _volumeCache.timestamp = now;
            return _lastVolume;
        }
    }
    if (_lastVolume === -1) _lastVolume = 50;
    _volumeCache.volume = _lastVolume;
    _volumeCache.timestamp = now;
    return _lastVolume;
}

function getMuted() {
    let now = Date.now();
    if (_volumeCache.timestamp > 0 && (now - _volumeCache.timestamp) < CACHE_TTL) {
        return _volumeCache.muted;
    }
    
    let out = sh('pactl get-sink-mute ' + targetSink());
    if (out.indexOf('Mute: yes') !== -1) { 
        _lastMuted = true;
        _volumeCache.muted = true;
        _volumeCache.timestamp = now;
        return true;
    }
    if (out.indexOf('Mute: no')  !== -1) { 
        _lastMuted = false;
        _volumeCache.muted = false;
        _volumeCache.timestamp = now;
        return false;
    }
    _volumeCache.muted = _lastMuted;
    _volumeCache.timestamp = now;
    return _lastMuted;
}

function setVolume(pct) {
    pct = Math.round(Math.min(Math.max(pct, 0), 150));
    let sink = targetSink();
    if (pct === 0) {
        run('pactl set-sink-mute ' + sink + ' 1');
        _lastMuted = true;
        _volumeCache.muted = true;
        _volumeCache.volume = 0;
        _volumeCache.timestamp = Date.now();
    } else {
        if (_lastMuted) { 
            run('pactl set-sink-mute ' + sink + ' 0'); 
            _lastMuted = false;
            _volumeCache.muted = false;
        }
        _lastVolume = pct;
        _volumeCache.volume = pct;
        _volumeCache.timestamp = Date.now();
        run('pactl set-sink-volume ' + sink + ' ' + pct + '%');
    }
}

function toggleMute() {
    _lastMuted = !_lastMuted;
    _volumeCache.muted = _lastMuted;
    _volumeCache.timestamp = Date.now();
    run('pactl set-sink-mute ' + targetSink() + ' ' + (_lastMuted ? '1' : '0'));
    return _lastMuted;
}

function volIconName(vol, muted) {
    if (muted || vol === 0) return 'audio-volume-muted-symbolic';
    if (vol <= 33)  return 'audio-volume-low-symbolic';
    if (vol <= 66)  return 'audio-volume-medium-symbolic';
    return 'audio-volume-high-symbolic';
}

// ── equalizer (ALSA tone controls) ────────────────────────────
let _alsaControlsCache = null;
function getAlsaControlNames() {
    if (_alsaControlsCache) return _alsaControlsCache;
    let out = sh('amixer scontrols');
    let names = [];
    if (out) {
        let re = /'([^']+)'/g, m;
        while ((m = re.exec(out))) names.push(m[1]);
    }
    _alsaControlsCache = names;
    return names;
}
function findAlsaControl(candidates) {
    let names = getAlsaControlNames();
    for (let c of candidates) if (names.indexOf(c) !== -1) return c;
    return null;
}
function getAlsaPercent(name) {
    if (!name) return null;
    let out = sh('amixer get "' + name + '"');
    let m = out.match(/\[(\d+)%\]/);
    return m ? parseInt(m[1], 10) : null;
}
function setAlsaPercent(name, pct) {
    if (!name) return;
    pct = Math.max(0, Math.min(100, Math.round(pct)));
    run('amixer set "' + name + '" ' + pct + '%');
}
function getAlsaSwitch(name) {
    if (!name) return false;
    let out = sh('amixer get "' + name + '"');
    return /\[on\]/.test(out);
}
function setAlsaSwitch(name, on) {
    if (!name) return;
    run('amixer set "' + name + '" ' + (on ? 'on' : 'off'));
}

// ── equalizer (PipeWire filter-chain — software fallback) ────
const PW_FILTER_NAME   = 'filter.eq_brahim';
const PW_SINK_IN_NAME   = 'eq_brahim.in';
const PW_SINK_OUT_NAME  = 'eq_brahim.out';
const PW_CONF_DIR  = GLib.get_home_dir() + '/.config/pipewire/filter-chain.conf.d';
const PW_CONF_PATH = PW_CONF_DIR + '/sound-brahim-eq.conf';

function pwAvailable() {
    let path = sh('command -v pw-cli 2>/dev/null');
    if (!path) {
        global.log('Sound Applet: PipeWire EQ — "command -v pw-cli" returned nothing (not on PATH for Cinnamon\'s process)');
    } else {
        global.log('Sound Applet: PipeWire EQ — found pw-cli at: ' + path);
    }
    return !!path;
}

function pwGetDefaultSink() {
    return sh('pactl get-default-sink 2>/dev/null') || null;
}

function writePwFilterConf() {
    const conf =
        'context.modules = [\n' +
        '    { name = libpipewire-module-filter-chain\n' +
        '        args = {\n' +
        '            node.description = "Equalizer (Sound Applet)"\n' +
        '            media.name        = "Equalizer (Sound Applet)"\n' +
        '            node.name         = "' + PW_FILTER_NAME + '"\n' +
        '            filter.graph = {\n' +
        '                nodes = [\n' +
        '                    { type = builtin name = bass   label = bq_lowshelf  control = { Freq = 150.0  Slope = 0.7 Gain = 0.0 } }\n' +
        '                    { type = builtin name = treble label = bq_highshelf control = { Freq = 6000.0 Slope = 0.7 Gain = 0.0 } }\n' +
        '                ]\n' +
        '                links   = [ { output = "bass:Out" input = "treble:In" } ]\n' +
        '                inputs  = [ "bass:In" ]\n' +
        '                outputs = [ "treble:Out" ]\n' +
        '            }\n' +
        '            audio.channels = 2\n' +
        '            audio.position = [ FL FR ]\n' +
        '            capture.props = {\n' +
        '                node.name      = "' + PW_SINK_IN_NAME + '"\n' +
        '                media.class    = "Audio/Sink"\n' +
        '                audio.channels = 2\n' +
        '                audio.position = [ FL FR ]\n' +
        '            }\n' +
        '            playback.props = {\n' +
        '                node.name      = "' + PW_SINK_OUT_NAME + '"\n' +
        '                node.passive   = true\n' +
        '                audio.channels = 2\n' +
        '                audio.position = [ FL FR ]\n' +
        '            }\n' +
        '        }\n' +
        '    }\n' +
        ']\n';
    try {
        sh('mkdir -p "' + PW_CONF_DIR + '"');
        let f = Gio.File.new_for_path(PW_CONF_PATH);
        f.replace_contents(conf, null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
        return true;
    } catch (e) {
        global.log('Sound Applet: failed to write filter-chain conf: ' + e);
        return false;
    }
}

function pwNodeExists(nodeName) {
    return !!sh('pw-cli ls Node 2>/dev/null | grep -F \'"' + nodeName + '"\'');
}

function pwFindNodeId(nodeName) {
    let out = sh(
        'pw-cli ls Node 2>/dev/null | grep -B 8 \'node.name = "' + nodeName + '"\'' +
        ' | grep -m1 -E "^[[:space:]]*id [0-9]+" | grep -oE "[0-9]+" | head -1'
    );
    return out || null;
}

// Returns the node ID that actually carries the bass:Gain/treble:Gain
// Props for this filter-chain instance, trying multiple candidate
// node names. The module-level `node.name` (PW_FILTER_NAME) is tried
// first since it's the most semantically correct target, but on at
// least one real-world test the filter-chain's biquad controls
// surfaced on the CAPTURE-side node (PW_SINK_IN_NAME) instead — so we
// fall back to that if the module-level name doesn't resolve to a node
// at all, or resolves to one whose Props don't actually contain a
// Gain control matching this prefix.
function pwFindGainControlNodeId(controlPrefix) {
    let candidates = [PW_FILTER_NAME, PW_SINK_IN_NAME, PW_SINK_OUT_NAME];
    for (let name of candidates) {
        let id = pwFindNodeId(name);
        if (!id) {
            global.log('Sound Applet: PipeWire EQ — node "' + name + '" not found, trying next candidate');
            continue;
        }
        let propsOut = sh('pw-cli e ' + id + ' Props 2>/dev/null');
        if (propsOut && propsOut.indexOf('"' + controlPrefix + ':Gain"') !== -1) {
            global.log('Sound Applet: PipeWire EQ — gain control confirmed on node "' + name + '" (id ' + id + ')');
            return id;
        }
        global.log('Sound Applet: PipeWire EQ — node "' + name + '" (id ' + id + ') exists but has no "' + controlPrefix + ':Gain" Prop, trying next candidate');
    }
    global.log('Sound Applet: PipeWire EQ — no candidate node exposes "' + controlPrefix + ':Gain", gain control will not work');
    return null;
}

function pwSetControl(nodeId, paramName, value) {
    if (!nodeId) return;
    run('pw-cli s ' + nodeId + ' Props \'{ params = [ "' + paramName + '", ' + value.toFixed(2) + ' ] }\'');
}

// Async version — NEVER blocks Cinnamon's main loop. The previous
// version used GLib.usleep() in a loop directly inside _init(), which
// froze all of Cinnamon (not just this applet) for up to ~3.2 seconds
// every time the applet loaded or Cinnamon restarted. cb(nodeId|null)
// is called once we know the result, instead of returning synchronously.
function setupPipewireEqAsync(cb) {
    cb = cb || function(){};
    if (!pwAvailable()) {
        global.log('Sound Applet: PipeWire EQ — pw-cli not found on PATH, cannot continue');
        cb(null);
        return;
    }
    if (!writePwFilterConf()) {
        global.log('Sound Applet: PipeWire EQ — failed to write filter-chain config file');
        cb(null);
        return;
    }
    global.log('Sound Applet: PipeWire EQ — config written to ' + PW_CONF_PATH + ', waiting for node "' + PW_SINK_IN_NAME + '" to appear…');

    let attemptsLeft = 8;
    function poll() {
        let exists = pwNodeExists(PW_SINK_IN_NAME);
        global.log('Sound Applet: PipeWire EQ — poll: node "' + PW_SINK_IN_NAME + '" exists = ' + exists + ' (attempts left: ' + attemptsLeft + ')');
        if (exists) {
            let id = pwFindGainControlNodeId('bass');
            if (id) { cb(id); return; }
        }
        attemptsLeft--;
        if (attemptsLeft <= 0) {
            global.log('Sound Applet: PipeWire EQ — gave up after all retries, removing config and falling back to "none"');
            try { Gio.File.new_for_path(PW_CONF_PATH).delete(null); } catch (e) {}
            cb(null);
            return;
        }
        Mainloop.timeout_add(400, () => { poll(); return false; });
    }
    poll();
}

// Back-compat sync wrapper — NOT used in _init() anymore (see
// setupPipewireEqAsync above). Kept only in case something else in the
// file still calls it; safe to remove once confirmed unused.
function setupPipewireEq() {
    if (!pwAvailable()) return null;
    if (!writePwFilterConf()) return null;

    for (let i = 0; i < 8; i++) {
        GLib.usleep(400 * 1000);
        if (pwNodeExists(PW_SINK_IN_NAME)) {
            let id = pwFindGainControlNodeId('bass');
            if (id) return id;
        }
    }
    try { Gio.File.new_for_path(PW_CONF_PATH).delete(null); } catch (e) {}
    return null;
}

// ── MPRIS ────────────────────────────────────────────────────
function findMprisPlayers(cb) {
    try {
        Gio.DBus.session.call(
            'org.freedesktop.DBus', '/org/freedesktop/DBus',
            'org.freedesktop.DBus', 'ListNames',
            null, new GLib.VariantType('(as)'),
            Gio.DBusCallFlags.NONE, 2000, null, (conn, res) => {
                try {
                    const raw = conn.call_finish(res).deepUnpack();
                    const names = Array.isArray(raw[0]) ? raw[0] : raw;
                    cb(names.filter(n => String(n).startsWith('org.mpris.MediaPlayer2.')).map(String));
                } catch(e) { cb([]); }
            });
    } catch(e) { cb([]); }
}

function getMprisInfo(busName, cb) {
    try {
        Gio.DBus.session.call(
            busName, '/org/mpris/MediaPlayer2',
            'org.freedesktop.DBus.Properties', 'GetAll',
            new GLib.Variant('(s)', ['org.mpris.MediaPlayer2.Player']),
            null, Gio.DBusCallFlags.NONE, 3000, null, (conn, res) => {
                try {
                    const raw = unpackV(conn.call_finish(res));
                    let props = raw;
                    while (Array.isArray(props) && props.length === 1) props = props[0];
                    const meta   = props['Metadata'] || {};
                    const status = String(props['PlaybackStatus'] || 'Stopped');
                    let title   = String(unpackV(meta['xesam:title']) || '');
                    let artists = unpackV(meta['xesam:artist']) || [];
                    if (!Array.isArray(artists)) artists = artists ? [String(artists)] : [];
                    let artist  = artists.map(String).join(', ');
                    if (!title && meta['xesam:url'])
                        title = String(meta['xesam:url']).replace(/^https?:\/\//, '').split('/')[0];
                    let appName = busName.replace('org.mpris.MediaPlayer2.', '').split('.')[0];
                    appName = appName.charAt(0).toUpperCase() + appName.slice(1);
                    let artUrl = String(unpackV(meta['mpris:artUrl']) || '');
                    let position = 0, length = 0;
                    try {
                        let rp = unpackV(props['Position']); if (rp != null) position = Number(rp);
                        let rl = unpackV(meta['mpris:length']); if (rl != null) length = Number(rl);
                    } catch(e2) {}
                    cb({ title, artist, status, appName, busName, artUrl, position, length });
                } catch(e) { cb(null); }
            });
    } catch(e) { cb(null); }
}

function loadArtwork(artUrl, cb) {
    if (!artUrl) { cb(null); return; }
    try {
        if (artUrl.startsWith('file://')) {
            let path = artUrl.replace('file://', '');
            try { path = decodeURIComponent(path); } catch(e) {}
            if (GLib.file_test(path, GLib.FileTest.EXISTS)) {
                try { cb(GdkPixbuf.Pixbuf.new_from_file_at_scale(path, 480, 480, true)); return; } catch(e) {}
            }
        } else if (artUrl.startsWith('http')) {
            let hash = artUrl.replace(/[^a-z0-9]/gi, '').substring(0, 32);
            let tmp = '/tmp/sound-brahim-art-' + hash + '.jpg';
            if (GLib.file_test(tmp, GLib.FileTest.EXISTS)) {
                try { cb(GdkPixbuf.Pixbuf.new_from_file_at_scale(tmp, 480, 480, true)); return; } catch(e) {}
            }
            GLib.spawn_command_line_async('wget -q -O "' + tmp + '" "' + artUrl + '"');
            Mainloop.timeout_add(800, () => {
                try { cb(GdkPixbuf.Pixbuf.new_from_file_at_scale(tmp, 480, 480, true)); }
                catch(e) { cb(null); }
                return false;
            });
            return;
        }
    } catch(e) {}
    cb(null);
}

function dominantColor(pix) {
    if (!pix) return [0.2, 0.5, 1.0];
    try {
        let w = pix.get_width(), h = pix.get_height();
        let pixels = pix.get_pixels();
        let nc = pix.get_n_channels(), rs = pix.get_rowstride();
        let rS = 0, gS = 0, bS = 0, n = 0;
        for (let y = 0; y < h; y += 8) for (let x = 0; x < w; x += 8) {
            let i = y * rs + x * nc;
            let r = pixels[i]/255, g = pixels[i+1]/255, b = pixels[i+2]/255;
            if (Math.max(r,g,b) - Math.min(r,g,b) > 0.2 && Math.max(r,g,b) > 0.3)
                { rS += r; gS += g; bS += b; n++; }
        }
        return n ? [rS/n, gS/n, bS/n] : [0.2, 0.5, 1.0];
    } catch(e) { return [0.2, 0.5, 1.0]; }
}

function sendMprisCmd(busName, method) {
    try {
        Gio.DBus.session.call(busName, '/org/mpris/MediaPlayer2',
            'org.mpris.MediaPlayer2.Player', method,
            null, null, Gio.DBusCallFlags.NONE, 1000, null, null);
    } catch(e) {}
}

// ════════════════════════════════════════════════════════════
//  APPLET
// ════════════════════════════════════════════════════════════
const SoundApplet = class SoundApplet extends TextIconApplet {

    constructor(metadata, orientation, panelHeight, instanceId) {
        super(orientation, panelHeight, instanceId);
        this.setAllowedLayout(AllowedLayout.BOTH);

        try {
            let css = metadata.path + '/stylesheet.css';
            if (GLib.file_test(css, GLib.FileTest.EXISTS)) {
                St.ThemeContext.get_for_stage(global.stage).get_theme().load_stylesheet(css);
                this._css = css;
            }
        } catch(e) {}

        // Settings
        this._settings = new AppletSettings(this, metadata.uuid, instanceId);
        this._settings.bind('color-theme',      'colorTheme',    this._applyTheme.bind(this));
        this._settings.bind('use-custom-icon',  'useCustomIcon', this._updatePanelIcon.bind(this));
        this._settings.bind('custom-icon',      'customIcon',   this._updatePanelIcon.bind(this));
        this._settings.bind('panel-label',      'panelLabel',   this._updatePanelIcon.bind(this));
        
        // EQ persistence
        this._settings.bind('eq-bass-boost', 'eqBassBoost', null);
        this._settings.bind('eq-loudness',   'eqLoudness',  null);
        this._settings.bind('eq-surround',   'eqSurround',  null);
        this._settings.bind('eq-bass',       'eqBass',      null);
        this._settings.bind('eq-treble',     'eqTreble',    null);

        // EQ Backend selector + EasyEffects settings. Changing either
        // re-evaluates which backend is active and refreshes the EQ
        // card's status message — this is the part that was missing
        // before: the settings existed in the schema, but nothing in
        // this file was listening for them.
        this._settings.bind('eq-backend', 'eqBackendSetting', this._onEqSettingsChanged.bind(this));
        this._settings.bind('enable-easyeffects',   'enableEasyEffects',  this._onEqSettingsChanged.bind(this));
        this._settings.bind('easyeffects-preset',   'easyEffectsPreset',  this._onEqSettingsChanged.bind(this));
        this._settings.bind('easyeffects-auto-load','easyEffectsAutoLoad', null);
        this._settings.bind('eq-backend-status',    'eqBackendStatus',    null);

        this.colorTheme = this.colorTheme || 'win11-dark';

        this._updatePanelIcon();
        this.set_applet_tooltip('Sound');

        this.menuManager = new PopupMenuManager(this);
        this.menu = new AppletPopupMenu(this, orientation);
        this.menuManager.addMenu(this.menu);
        this.menu.setCustomStyleClass('gs-menu');

        this.signals      = new SignalManager(null);
        this.activePlayer = null;
        this.mediaTimer   = null;
        this._posTimer    = null;
        this._tooltipTimer = null;

        this._npPixbuf     = null;
        this._npAccent     = [0.2, 0.5, 1.0];
        this._npArtUrl     = '';
        this._npPos        = 0;
        this._npLen        = 0;
        this._npAppName    = '';
        this._npIsPlaying  = false;
        this._npTitleText  = 'No Media';
        this._npArtistText = '';

        this._buildUI();
        this._connectSignals();

        // Connect scroll event to the applet actor
        this.actor.connect('scroll-event', (actor, event) => {
            this.on_applet_scroll_event(event);
            return Clutter.EVENT_STOP;
        });
        
        // Initial volume refresh
        this._refreshVolume();
    }

    _updatePanelIcon() {
        try {
            if (this.useCustomIcon && this.customIcon) {
                if (GLib.path_is_absolute(this.customIcon) &&
                        GLib.file_test(this.customIcon, GLib.FileTest.EXISTS))
                    this.set_applet_icon_path(this.customIcon);
                else
                    this.set_applet_icon_symbolic_name(this.customIcon);
            } else {
                this.set_applet_icon_symbolic_name('audio-speakers-symbolic');
            }
        } catch(e) { this.set_applet_icon_symbolic_name('audio-speakers-symbolic'); }
        let lbl = (this.panelLabel || '').substring(0, 30);
        this.set_applet_label(lbl);
        this.hide_applet_label(!lbl);
    }

    _applyTheme() {
        if (!this.shell) return;
        for (let c of ['gs-theme-win11-light', 'gs-theme-win11-dark', 'gs-theme-desktop'])
            this.shell.remove_style_class_name(c);
        if      (this.colorTheme === 'win11-light') this.shell.add_style_class_name('gs-theme-win11-light');
        else if (this.colorTheme === 'win11-dark')  this.shell.add_style_class_name('gs-theme-win11-dark');
        else                                        this.shell.add_style_class_name('gs-theme-desktop');
    }

    _buildUI() {
        let section = new PopupMenuSection();

        // Shell — equalizer column + (media + volume) column
        this.shell = new St.BoxLayout({
            vertical: true,
            style_class: 'gs-shell',
            style: 'width:480px; padding:12px; spacing:10px;'
        });
        this._applyTheme();

        // ── Now Playing card ─────────────────────────────────────
        this._npCard = new St.BoxLayout({
            vertical: true,
            style_class: 'gs-np-card',
            style: 'padding:0; spacing:0; border-radius:12px;'
        });

        // Art canvas
        this._npArtCanvas = new St.DrawingArea({ reactive: false });
        this._npArtCanvas.set_style('min-height:200px;');

        this._npArtCanvas.connect('repaint', (area) => {
            const cr    = area.get_context();
            const alloc = area.get_allocation_box();
            const W = alloc.x2 - alloc.x1, H = alloc.y2 - alloc.y1;
            if (W < 2 || H < 2) { cr.$dispose(); return; }
            const R = 12;

            cr.newPath();
            cr.moveTo(R, 0);
            cr.lineTo(W-R, 0); cr.arc(W-R, R,   R, -Math.PI/2, 0);
            cr.lineTo(W, H-R); cr.arc(W-R, H-R, R, 0,          Math.PI/2);
            cr.lineTo(R, H);   cr.arc(R,   H-R, R, Math.PI/2,  Math.PI);
            cr.lineTo(0, R);   cr.arc(R,   R,   R, Math.PI,    3*Math.PI/2);
            cr.closePath(); cr.clip();

            if (this._npPixbuf) {
                let pw = this._npPixbuf.get_width(), ph = this._npPixbuf.get_height();
                let scale = Math.max(W/pw, H/ph);
                cr.save();
                cr.translate((W - pw*scale)/2, (H - ph*scale)/2);
                cr.scale(scale, scale);
                imports.gi.Gdk.cairo_set_source_pixbuf(cr, this._npPixbuf, 0, 0);
                cr.paint(); cr.restore();
            } else {
                let [ar, ag, ab] = this._npAccent;
                let g = new Cairo.LinearGradient(0, 0, 0, H);
                g.addColorStopRGBA(0, Math.min(1,ar*0.7+0.1), Math.min(1,ag*0.6+0.05), Math.min(1,ab*0.8+0.08), 1);
                g.addColorStopRGBA(1, 0.08, 0.08, 0.15, 1);
                cr.setSource(g); cr.rectangle(0,0,W,H); cr.fill();
                cr.setFontSize(72); cr.selectFontFace('Sans', Cairo.FontSlant.NORMAL, Cairo.FontWeight.NORMAL);
                cr.setSourceRGBA(1,1,1,0.12); cr.moveTo(W/2-26, H*0.56); cr.showText('♫');
            }

            // Scrim
            let scrim = new Cairo.LinearGradient(0, H*0.25, 0, H);
            scrim.addColorStopRGBA(0, 0,0,0, 0);
            scrim.addColorStopRGBA(0.55, 0,0,0, 0.55);
            scrim.addColorStopRGBA(1, 0,0,0, 0.90);
            cr.setSource(scrim); cr.rectangle(0,0,W,H); cr.fill();

            // App name
            cr.setFontSize(9); cr.selectFontFace('Sans', Cairo.FontSlant.NORMAL, Cairo.FontWeight.NORMAL);
            cr.setSourceRGBA(1,1,1,0.52); cr.moveTo(14, H-60);
            cr.showText((this._npAppName || 'NOT PLAYING').toUpperCase());

            // Title
            let title = (this._npTitleText || 'No Media');
            if (title.length > 22) title = title.substring(0,20) + '…';
            cr.setFontSize(15); cr.selectFontFace('Sans', Cairo.FontSlant.NORMAL, Cairo.FontWeight.BOLD);
            cr.setSourceRGBA(1,1,1,0.97); cr.moveTo(14, H-38); cr.showText(title);

            // Artist
            let artist = this._npArtistText || '';
            if (artist.length > 26) artist = artist.substring(0,24) + '…';
            cr.setFontSize(10); cr.selectFontFace('Sans', Cairo.FontSlant.NORMAL, Cairo.FontWeight.NORMAL);
            cr.setSourceRGBA(1,1,1,0.62); cr.moveTo(14, H-20); cr.showText(artist);

            cr.$dispose();
        });

        this._npCard.add(this._npArtCanvas, { expand: true });

        // Progress bar
        this._npProgress  = new St.DrawingArea({ style: 'height:20px;', reactive: true });
        this._npTimeLeft  = new St.Label({ text: '0:00', style_class: 'gs-np-time' });
        this._npTimeRight = new St.Label({ text: '0:00', style_class: 'gs-np-time' });

        this._npProgress.connect('repaint', (area) => {
            const cr = area.get_context();
            const alloc = area.get_allocation_box();
            const W = alloc.x2 - alloc.x1, H = alloc.y2 - alloc.y1;
            if (W < 2 || H < 2) { cr.$dispose(); return; }
            const TH = 3, ty = (H-TH)/2;
            const frac = this._npLen > 0 ? Math.min(1, this._npPos/this._npLen) : 0;
            let [ar,ag,ab] = this._npAccent;
            cr.setOperator(Cairo.Operator.CLEAR); cr.paint();
            cr.setOperator(Cairo.Operator.OVER);
            cr.rectangle(0,ty,W,TH); cr.setSourceRGBA(0.2,0.2,0.2,0.22); cr.fill();
            if (frac > 0) { cr.rectangle(0,ty,W*frac,TH); cr.setSourceRGBA(ar,ag,ab,0.92); cr.fill(); }
            let kx = Math.max(5, Math.min(W-5, W*frac));
            cr.arc(kx, H/2, 5, 0, 2*Math.PI); cr.setSourceRGBA(1,1,1,0.95); cr.fill();
            // Accent glow on knob
            cr.arc(kx, H/2, 7, 0, 2*Math.PI);
            cr.setSourceRGBA(ar, ag, ab, 0.15); cr.fill();
            cr.$dispose();
        });

        this._npProgress.connect('button-press-event', (a, ev) => {
            if (!this.activePlayer || this._npLen <= 0) return Clutter.EVENT_STOP;
            let [bx] = ev.get_coords(), [ax] = a.get_transformed_position();
            let frac = Math.max(0, Math.min(1, (bx-ax)/a.get_width()));
            this._npPos = Math.round(frac * this._npLen);
            this._npProgress.queue_repaint(); this._updateTimeLabels();
            try {
                Gio.DBus.session.call(this.activePlayer, '/org/mpris/MediaPlayer2',
                    'org.freedesktop.DBus.Properties', 'Set',
                    new GLib.Variant('(ssv)', ['org.mpris.MediaPlayer2.Player','Position',
                        new GLib.Variant('x', this._npPos)]),
                    null, Gio.DBusCallFlags.NONE, 1000, null, null);
            } catch(e) {}
            return Clutter.EVENT_STOP;
        });

        let progressRow = new St.BoxLayout({ style: 'padding:4px 10px 2px 10px; spacing:6px;' });
        progressRow.add(this._npTimeLeft,  { expand: false });
        progressRow.add(this._npProgress,  { expand: true  });
        progressRow.add(this._npTimeRight, { expand: false });
        this._npCard.add(progressRow);

        // Controls
        let npCtrl = new St.BoxLayout({ style: 'padding:4px 10px 12px 10px; spacing:0;' });

        this.prevBtn = new St.Button({
            reactive: true,
            style: 'background: transparent; border: none; border-radius: 24px; padding: 8px; margin: 0; min-width: 40px; min-height: 40px;'
        });
        this.prevBtn.set_child(sym('media-skip-backward-symbolic', 16));
        this.prevBtn.connect('enter-event', () => {
            this.prevBtn.set_style('background: rgba(255,255,255,0.15); border: none; border-radius: 24px; padding: 8px; margin: 0; min-width: 40px; min-height: 40px;');
        });
        this.prevBtn.connect('leave-event', () => {
            this.prevBtn.set_style('background: transparent; border: none; border-radius: 24px; padding: 8px; margin: 0; min-width: 40px; min-height: 40px;');
        });

        this.playBtn = new St.Button({
            reactive: true,
            style: 'background-color: rgba(255,255,255,0.2); border: none; border-radius: 28px; padding: 0; margin: 0 12px; min-width: 56px; min-height: 56px;'
        });
        let pIc = sym('media-playback-start-symbolic', 28);
        pIc.set_style('color: white;');
        this.playBtn.set_child(pIc);
        this.playBtn.connect('enter-event', () => {
            this.playBtn.set_style('background-color: rgba(255,255,255,0.35); border: none; border-radius: 28px; padding: 0; margin: 0 12px; min-width: 56px; min-height: 56px;');
        });
        this.playBtn.connect('leave-event', () => {
            this.playBtn.set_style('background-color: rgba(255,255,255,0.2); border: none; border-radius: 28px; padding: 0; margin: 0 12px; min-width: 56px; min-height: 56px;');
        });

        this.nextBtn = new St.Button({
            reactive: true,
            style: 'background: transparent; border: none; border-radius: 24px; padding: 8px; margin: 0; min-width: 40px; min-height: 40px;'
        });
        this.nextBtn.set_child(sym('media-skip-forward-symbolic', 16));
        this.nextBtn.connect('enter-event', () => {
            this.nextBtn.set_style('background: rgba(255,255,255,0.15); border: none; border-radius: 24px; padding: 8px; margin: 0; min-width: 40px; min-height: 40px;');
        });
        this.nextBtn.connect('leave-event', () => {
            this.nextBtn.set_style('background: transparent; border: none; border-radius: 24px; padding: 8px; margin: 0; min-width: 40px; min-height: 40px;');
        });

        npCtrl.add(this.prevBtn, { expand: true  });
        npCtrl.add(this.playBtn, { expand: false });
        npCtrl.add(this.nextBtn, { expand: true  });
        this._npCard.add(npCtrl);

        // ── Volume slider ────────────────────────────────────────
        let volCard = new St.BoxLayout({
            vertical: true, style_class: 'gs-slider-card',
            style: 'spacing:6px; padding:10px 14px;'
        });

        let volHeader = new St.BoxLayout({ style: 'spacing:8px;' });
        this._volIcon = new St.Button({ reactive: true,
            style: 'background:transparent; border:none; border-radius:50%; padding:2px;' });
        this._volIconImg = sym('audio-volume-high-symbolic', 18);
        this._volIcon.set_child(this._volIconImg);
        this._volIcon.connect('clicked', () => {
            _lastMuted = toggleMute();
            this._updateVolIcon();
        });
        volHeader.add(this._volIcon, { expand: false });
        volHeader.add(new St.Label({ text: 'Volume', style_class: 'gs-slider-label', style:'padding-top:2px;' }), { expand: true });
        volCard.add(volHeader);

        this._volSlider = mkCairoSlider(150, 100, v => {
            setVolume(v);
            this._updateVolIcon();
        }, this._npAccent);
        volCard.add(this._volSlider);

        // ── Visualizer (chameleonic accent bars, white peak) ────
        this._vizCard = new St.BoxLayout({
            vertical: true,
            style_class: 'gs-slider-card',
            style: 'padding:8px 14px; spacing:0;'
        });
        this._vizCanvas = new St.DrawingArea({ reactive: false, style: 'height:54px;' });

        const VIZ_N = 14;
        this._vizBars = [];
        for (let i = 0; i < VIZ_N; i++) {
            let env = 0.32 + 0.68 * Math.sin(Math.PI * (i + 0.5) / VIZ_N);
            let h0  = env * 0.45;
            this._vizBars.push({
                h: h0, target: h0, env: env,
                speed: 0.10 + Math.random() * 0.22,
                peak: h0, peakHold: 0
            });
        }

        this._vizCanvas.connect('repaint', (area) => {
            const cr    = area.get_context();
            const alloc = area.get_allocation_box();
            const W = alloc.x2 - alloc.x1, H = alloc.y2 - alloc.y1;
            if (W < 2 || H < 2) { cr.$dispose(); return; }

            cr.setOperator(Cairo.Operator.CLEAR); cr.paint();
            cr.setOperator(Cairo.Operator.OVER);

            const n      = this._vizBars.length;
            const gap    = 3;
            const barW   = (W - gap * (n - 1)) / n;
            const radius = Math.min(barW / 2, 3);
            const maxH   = H - 6;
            const [ar, ag, ab] = this._npAccent;

            function pill(x, y, w, h, r) {
                if (w <= 0 || h <= 0) return;
                r = Math.min(r, w / 2, h / 2);
                cr.newPath();
                cr.arc(x + r,     y + r,     r, Math.PI,     3*Math.PI/2);
                cr.arc(x + w - r, y + r,     r, 3*Math.PI/2, 0);
                cr.arc(x + w - r, y + h - r, r, 0,           Math.PI/2);
                cr.arc(x + r,     y + h - r, r, Math.PI/2,   Math.PI);
                cr.closePath();
            }

            for (let i = 0; i < n; i++) {
                const bar = this._vizBars[i];
                const bh  = Math.max(3, bar.h * maxH);
                const x   = i * (barW + gap);
                const y   = H - bh - 2;

                // Bar - uses accent color
                pill(x, y, barW, bh, radius);
                cr.setSourceRGBA(ar, ag, ab, 0.92);
                cr.fill();

                // Bar glow
                pill(x, y, barW, bh, radius);
                cr.setSourceRGBA(ar, ag, ab, 0.15);
                cr.fill();

                // Peak-hold cap - STAYS WHITE
                if (bar.peak > bar.h + 0.015) {
                    const py = H - (bar.peak * maxH) - 5;
                    cr.newPath();
                    cr.rectangle(x, py, barW, 2);
                    cr.setSourceRGBA(1, 1, 1, 0.85); // WHITE
                    cr.fill();
                }
            }

            cr.$dispose();
        });

        this._vizCard.add(this._vizCanvas, { expand: true, x_fill: true, y_fill: true });

        // ── Right column ────────────────────────────────────────
        let rightCol = new St.BoxLayout({ vertical: true, style: 'spacing:10px;' });
        rightCol.add(this._npCard);
        rightCol.add(this._vizCard);
        rightCol.add(volCard);

        // ── Left column: Equalizer ──────────────────────────────
        this._eqCard = new St.BoxLayout({
            vertical: true,
            style_class: 'gs-eq-card',
            style: 'width:150px; padding:12px; spacing:10px;'
        });

        // Detect hardware tone controls
        this._bassCtrl      = findAlsaControl(['Bass', 'Tone Control - Bass', 'Bass Control']);
        this._trebleCtrl    = findAlsaControl(['Treble', 'Tone Control - Treble', 'Treble Control']);
        this._bassBoostCtrl = findAlsaControl(['Bass Boost']);
        this._loudnessCtrl  = findAlsaControl(['Loudness Equalization', 'Loudness']);
        this._surroundCtrl  = findAlsaControl(['3D Control - Switch', '3D Control', 'Surround']);
        this._eqEnabled     = true;

        // Backend selection. Respects the "EQ Backend" setting
        // (eqBackendSetting: 'pipewire' or 'easyeffects') — this is
        // the part that was previously missing entirely: the settings
        // page existed, but nothing in this file read it, so picking
        // "EasyEffects" in Settings did nothing and the EQ silently
        // stayed on whatever auto-detected backend it found first.
        this._eqBackend       = 'none';
        this._pwFilterNodeId  = null;
        this._pwOrigDefaultSink = null;
        this._eqStatusBtn      = null; // set below once the badge exists

        let wantsEasyEffects = (this.eqBackendSetting === 'easyeffects');

        if (wantsEasyEffects) {
            this._eqBackend = 'easyeffects';
        } else if (this._bassCtrl || this._trebleCtrl) {
            this._eqBackend = 'alsa';
        } else {
            this._pwOrigDefaultSink = pwGetDefaultSink();
            this._eqBackend = 'pending';
            setupPipewireEqAsync((nodeId) => {
                this._pwFilterNodeId = nodeId;
                if (nodeId) {
                    this._eqBackend = 'pipewire';
                    run('pactl set-default-sink "' + PW_SINK_IN_NAME + '"');
                    this._pushPwGains();
                } else {
                    this._eqBackend = 'none';
                }
                this._refreshEqStatusLabel();
            });
        }

        let eqHeader = new St.BoxLayout({ style: 'spacing:6px;' });
        eqHeader.add(new St.Label({ text: 'Equalizer', style_class: 'gs-slider-label', style: 'padding-top:3px;' }), { expand: true });
        this._eqEnableSwitch = mkToggleSwitch(true, (on) => this._setEqEnabled(on), this._npAccent);
        eqHeader.add(this._eqEnableSwitch, { expand: false });
        this._eqCard.add(eqHeader);

        this._eqCard.add(new St.Label({ text: 'Bass', style_class: 'gs-slider-label' }));
        this._bassSlider = mkCairoSlider(100, null, v => {
            this._setTone('bass', v);
        }, this._npAccent);
        this._eqCard.add(this._bassSlider);

        this._eqCard.add(new St.Label({ text: 'Treble', style_class: 'gs-slider-label' }));
        this._trebleSlider = mkCairoSlider(100, null, v => {
            this._setTone('treble', v);
        }, this._npAccent);
        this._eqCard.add(this._trebleSlider);

        // Initial values. For 'alsa' backend, prefer reading the real
        // hardware level (source of truth). For 'easyeffects', read
        // the current gain out of the preset file if one exists. For
        // every other backend there's no external source of truth, so
        // we restore the last value WE saved (eqBass/eqTreble) instead
        // — this is what makes the sliders "remember where you left
        // them" across applet/Cinnamon reloads.
        this._toneDebounceId = null;
        if (this._eqBackend === 'alsa') {
            let bassPct = this._bassCtrl ? getAlsaPercent(this._bassCtrl) : null;
            if (bassPct !== null) this._bassSlider.setValue(bassPct);
            let treblePct = this._trebleCtrl ? getAlsaPercent(this._trebleCtrl) : null;
            if (treblePct !== null) this._trebleSlider.setValue(treblePct);
        } else if (this._eqBackend === 'easyeffects') {
            let presetName = this.easyEffectsPreset || 'applet';
            let bassDb = getEasyEffectsBandGain(presetName, 'Lo-shelf');
            if (bassDb !== null) this._bassSlider.setValue((bassDb / 12) * 50 + 50);
            let trebleDb = getEasyEffectsBandGain(presetName, 'Hi-shelf');
            if (trebleDb !== null) this._trebleSlider.setValue((trebleDb / 12) * 50 + 50);
        } else {
            if (typeof this.eqBass === 'number')   this._bassSlider.setValue(this.eqBass);
            if (typeof this.eqTreble === 'number') this._trebleSlider.setValue(this.eqTreble);
        }
        if (this._eqBackend === 'pipewire') {
            this._pushPwGains();
        }

        let eqExtra = new St.BoxLayout({ vertical: true, style: 'spacing:8px; margin-top:2px;' });
        const addEqToggleRow = (label, ctrlName, settingsProp, initial) => {
            let row = new St.BoxLayout({ style: 'spacing:6px;' });
            row.add(new St.Label({
                text: label,
                style_class: 'gs-slider-label',
                style: 'padding-top:3px;'
            }), { expand: true });
            let sw = mkToggleSwitch(initial, (on) => {
                this[settingsProp] = on;
                if (this._eqBackend === 'alsa' && ctrlName) {
                    setAlsaSwitch(ctrlName, on);
                } else if (this._eqBackend === 'pipewire' && settingsProp !== 'eqSurround') {
                    this._pushPwGains();
                } else if (this._eqBackend === 'easyeffects' && settingsProp !== 'eqSurround') {
                    this._pushEasyEffectsGain('bass',   this._bassSlider._value);
                    this._pushEasyEffectsGain('treble', this._trebleSlider._value);
                }
                global.log('Sound Applet: ' + label + ' set to ' + (on ? 'on' : 'off'));
            }, this._npAccent);
            row.add(sw, { expand: false });
            eqExtra.add(row);
            return sw;
        };
        this._bassBoostSwitch = addEqToggleRow('Bass Boost', this._bassBoostCtrl, 'eqBassBoost', this.eqBassBoost || false);
        this._loudnessSwitch  = addEqToggleRow('Loudness',   this._loudnessCtrl,  'eqLoudness',  this.eqLoudness  || false);
        this._surroundSwitch  = addEqToggleRow('Surround',   this._surroundCtrl,  'eqSurround',  this.eqSurround  || false);
        this._eqCard.add(eqExtra, { expand: true, y_fill: true });

        // ── Bottom row: Sound Settings circle (left/center) + EQ/
        // EasyEffects status badge (right corner) ─────────────────
        let settingsTileRow = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            style: 'padding:12px 0 4px 0;'
        });

        // Get accent color for the circle background
        let [ar, ag, ab] = this._npAccent;
        let accentRgb = 'rgba(' + Math.round(ar*255) + ',' + Math.round(ag*255) + ',' + Math.round(ab*255) + ',0.85)';

        const SETTINGS_BTN_SIZE = 56;

        // Perfect circle button: fixed width === height, no padding (padding would
        // distort the box St uses for sizing), icon centered via St.Bin.
        this._settingsBtn = new St.Button({
            reactive: true,
            style: 'background-color: ' + accentRgb + '; border: none; border-radius: ' + (SETTINGS_BTN_SIZE / 2) + 'px; width: ' + SETTINGS_BTN_SIZE + 'px; height: ' + SETTINGS_BTN_SIZE + 'px;'
        });
        this._settingsBtn.set_width(SETTINGS_BTN_SIZE);
        this._settingsBtn.set_height(SETTINGS_BTN_SIZE);
        this._settingsBtn.x_expand = false;
        this._settingsBtn.y_expand = false;

        // Music note icon - WHITE always, centered inside the circle.
        // (Previously this used the same sound-card glyph as the status
        // badge next to it, which made the two circles look identical.)
        let settingsIcon = sym('audio-x-generic-symbolic', 28);
        settingsIcon.set_style('color: #ffffff;');
        let settingsIconBin = new St.Bin({
            child: settingsIcon,
            x_align: St.Align.MIDDLE,
            y_align: St.Align.MIDDLE,
            x_fill: false,
            y_fill: false
        });
        this._settingsBtn.set_child(settingsIconBin);

        // Click to open Cinnamon sound settings
        this._settingsBtn.connect('clicked', () => {
            run('cinnamon-settings sound');
        });

        // Hover tooltip — plain explanation of what the button does.
        this._settingsBtnTooltip = new Tooltips.Tooltip(this._settingsBtn, 'Open Sound Settings');

        // Hover effect - brighter accent
        this._settingsBtn.connect('enter-event', () => {
            let [ar2, ag2, ab2] = this._npAccent;
            let hoverRgb = 'rgba(' + Math.round(Math.min(1, ar2*1.3)*255) + ',' + Math.round(Math.min(1, ag2*1.3)*255) + ',' + Math.round(Math.min(1, ab2*1.3)*255) + ',0.95)';
            this._settingsBtn.set_style('background-color: ' + hoverRgb + '; border: none; border-radius: ' + (SETTINGS_BTN_SIZE / 2) + 'px; width: ' + SETTINGS_BTN_SIZE + 'px; height: ' + SETTINGS_BTN_SIZE + 'px;');
        });
        this._settingsBtn.connect('leave-event', () => {
            let [ar3, ag3, ab3] = this._npAccent;
            let leaveRgb = 'rgba(' + Math.round(ar3*255) + ',' + Math.round(ag3*255) + ',' + Math.round(ab3*255) + ',0.85)';
            this._settingsBtn.set_style('background-color: ' + leaveRgb + '; border: none; border-radius: ' + (SETTINGS_BTN_SIZE / 2) + 'px; width: ' + SETTINGS_BTN_SIZE + 'px; height: ' + SETTINGS_BTN_SIZE + 'px;');
        });

        // ── EQ/EasyEffects status badge — same circular size as the
        // settings button now (was smaller), pinned to the opposite
        // corner instead of floating near it. Color-coded instead of
        // a text message: green = an EQ method is actually working
        // right now (ALSA hardware tone controls, EasyEffects running,
        // or the built-in PipeWire filter); red = EasyEffects is the
        // selected backend but isn't actually running; gray with a
        // barred icon = nothing is providing EQ at all (EasyEffects
        // not selected and no hardware tone controls found). Icon stays
        // the sound-card glyph — only the settings button's icon needed
        // to change, since the two used to look identical.
        const EQ_BADGE_SIZE = SETTINGS_BTN_SIZE;
        this._eqStatusBtn = new St.Bin({
            style: this._eqBadgeStyle('rgba(120,120,120,0.85)', EQ_BADGE_SIZE),
            x_align: St.Align.MIDDLE,
            y_align: St.Align.MIDDLE,
            reactive: true
        });
        this._eqStatusBtn.set_width(EQ_BADGE_SIZE);
        this._eqStatusBtn.set_height(EQ_BADGE_SIZE);
        this._eqStatusIcon = sym('audio-card-symbolic', 28);
        this._eqStatusIcon.set_style('color: #ffffff;');
        this._eqStatusIcon.x_align = Clutter.ActorAlign.CENTER;
        this._eqStatusIcon.y_align = Clutter.ActorAlign.CENTER;

        // Diagonal stroke shown only for the "no EQ backend" state — drawn
        // ourselves rather than borrowing an icon-theme glyph, so it reads
        // unambiguously as "no sound card", not as the separate Volume
        // mute icon used elsewhere in the applet.
        this._eqStatusBar = new St.Widget({
            style: 'background-color: #ffffff; border-radius: 2px;',
            width: 32, height: 4,
            opacity: 0,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER
        });
        this._eqStatusBar.set_pivot_point(0.5, 0.5);
        this._eqStatusBar.rotation_angle_z = -45;

        let eqStatusStack = new St.Widget({ layout_manager: new Clutter.BinLayout() });
        eqStatusStack.add_child(this._eqStatusIcon);
        eqStatusStack.add_child(this._eqStatusBar);

        let eqStatusIconBin = new St.Bin({
            child: eqStatusStack,
            x_align: St.Align.MIDDLE,
            y_align: St.Align.MIDDLE,
            x_fill: false,
            y_fill: false
        });
        this._eqStatusBtn.set_child(eqStatusIconBin);
        this._eqBadgeSize = EQ_BADGE_SIZE;
        this._eqStatusTooltip = new Tooltips.Tooltip(this._eqStatusBtn, 'Checking EQ backend…');

        // Two equal-size circles, pinned to opposite corners of the
        // card's full width, with one flexible spacer doing the work
        // of pushing them apart.
        let tileRow = new St.BoxLayout({ x_expand: true });
        tileRow.add(this._settingsBtn,  { expand: false, x_fill: false, y_fill: false, x_align: St.Align.START, y_align: St.Align.MIDDLE });
        tileRow.add(new St.Widget({}),  { expand: true });
        tileRow.add(this._eqStatusBtn,  { expand: false, x_fill: false, y_fill: false, x_align: St.Align.END,   y_align: St.Align.MIDDLE });
        settingsTileRow.add(tileRow, { expand: false, x_fill: true, x_align: St.Align.MIDDLE });

        // Bottom-center within the card: eqExtra above already absorbs the
        // expanding space, so adding this last with expand:false keeps it
        // pinned to the bottom while x_fill centers it horizontally.
        this._eqCard.add(settingsTileRow, { expand: false, x_fill: true, x_align: St.Align.MIDDLE });

        this._refreshEqStatusLabel();
        if (this._eqBackend === 'easyeffects') {
            // Kick an initial live status check so the badge isn't
            // stuck on a generic "checking" state if EasyEffects turns
            // out to already be running.
            this._refreshEasyEffectsStatus();
        }

        // ── Assemble ─────────────────────────────────────────────
        let mainRow = new St.BoxLayout({ style: 'spacing:10px;' });
        mainRow.add(this._eqCard, { expand: false, y_fill: true, x_fill: false });
        mainRow.add(rightCol,     { expand: true,  y_fill: true });

        this.shell.add(mainRow);

        section.actor.add(this.shell);
        this.menu.addMenuItem(section);
    }

    // ── Apply accent color to all chameleonic elements ──────
    _applyAccentToAll() {
        let accent = this._npAccent || [0.2, 0.5, 1.0];
        
        // Update sliders
        if (this._volSlider) this._volSlider.setAccent(accent);
        if (this._bassSlider) this._bassSlider.setAccent(accent);
        if (this._trebleSlider) this._trebleSlider.setAccent(accent);
        
        // Update toggles
        if (this._eqEnableSwitch) this._eqEnableSwitch.setAccent(accent);
        if (this._bassBoostSwitch) this._bassBoostSwitch.setAccent(accent);
        if (this._loudnessSwitch) this._loudnessSwitch.setAccent(accent);
        if (this._surroundSwitch) this._surroundSwitch.setAccent(accent);
        
        // Update sound settings tile background
        if (this._settingsBtn) {
            let [r, g, b] = accent;
            let rgb = 'rgba(' + Math.round(r*255) + ',' + Math.round(g*255) + ',' + Math.round(b*255) + ',0.85)';
            this._settingsBtn.set_style('background-color: ' + rgb + '; border: none; border-radius: 100px; padding: 8px; min-width: 56px; min-height: 56px; width: 56px; height: 56px;');
        }
        
        // Update visualizer (bars use accent, peaks stay white)
        if (this._vizCanvas) this._vizCanvas.queue_repaint();
    }

    _setTone(which, val) {
        if (this._eqEnabled === false) return;

        let ctrl = which === 'bass' ? this._bassCtrl : this._trebleCtrl;
        let prop = which === 'bass' ? 'eqBass' : 'eqTreble';
        this[prop] = val;

        if (this._toneDebounceId) {
            Mainloop.source_remove(this._toneDebounceId);
            this._toneDebounceId = null;
        }
        this._toneDebounceId = Mainloop.timeout_add(80, () => {
            this._toneDebounceId = null;
            if (this._eqBackend === 'alsa' && ctrl) {
                setAlsaPercent(ctrl, val);
            } else if (this._eqBackend === 'pipewire') {
                this._pushPwGains();
            } else if (this._eqBackend === 'easyeffects') {
                this._pushEasyEffectsGain(which, val);
            }
            return false;
        });
    }

    // shelfType-based gain push for the EasyEffects backend. Debounced
    // by the 80ms timer in _setTone above — each call here is a real
    // file write + preset reload, heavier than a PipeWire Props call,
    // but the debounce keeps it from spamming reloads while dragging.
    _pushEasyEffectsGain(which, sliderVal) {
        let presetName = this.easyEffectsPreset || 'applet';
        let shelfType = which === 'bass' ? 'Lo-shelf' : 'Hi-shelf';
        let gainDb = ((sliderVal - 50) / 50) * 12;
        // Match the same Bass Boost / Loudness bonus math used by the
        // PipeWire backend's _pushPwGains, so toggling those behaves
        // consistently regardless of which backend is active.
        if (this._eqEnabled !== false) {
            if (this.eqBassBoost) {
                if (which === 'bass') gainDb += 6;
            }
            if (this.eqLoudness) {
                gainDb += (which === 'bass') ? 4 : 3;
            }
        }
        gainDb = Math.max(-24, Math.min(24, gainDb));
        setEasyEffectsBandGain(presetName, shelfType, gainDb, (liveOk) => {
            if (!liveOk) {
                global.log('Sound Applet: EasyEffects — ' + which + ' gain saved to preset; not applied live (EasyEffects not running, preset missing, or reload failed)');
            }
            this._refreshEasyEffectsStatus();
        });
    }

    _pushPwGains() {
        if (this._eqBackend !== 'pipewire' || !this._pwFilterNodeId) return;

        let bassDb   = 0, trebleDb = 0;
        if (this._eqEnabled) {
            bassDb   = (this._bassSlider._value   - 50) / 50 * 12;
            trebleDb = (this._trebleSlider._value - 50) / 50 * 12;
            if (this.eqBassBoost) bassDb += 6;
            if (this.eqLoudness)  { bassDb += 4; trebleDb += 3; }
        }
        bassDb   = Math.max(-24, Math.min(24, bassDb));
        trebleDb = Math.max(-24, Math.min(24, trebleDb));

        pwSetControl(this._pwFilterNodeId, 'bass:Gain',   bassDb);
        pwSetControl(this._pwFilterNodeId, 'treble:Gain', trebleDb);
    }

    _setEqEnabled(on) {
        this._eqEnabled = on;
        this._bassSlider.reactive   = on;
        this._trebleSlider.reactive = on;
        this._bassSlider.opacity    = on ? 255 : 110;
        this._trebleSlider.opacity  = on ? 255 : 110;

        if (this._eqBackend === 'alsa') {
            if (on) {
                if (this._bassCtrl)   setAlsaPercent(this._bassCtrl,   this._bassSlider._value);
                if (this._trebleCtrl) setAlsaPercent(this._trebleCtrl, this._trebleSlider._value);
            } else {
                if (this._bassCtrl)   setAlsaPercent(this._bassCtrl,   50);
                if (this._trebleCtrl) setAlsaPercent(this._trebleCtrl, 50);
            }
        } else if (this._eqBackend === 'pipewire') {
            this._pushPwGains();
        } else if (this._eqBackend === 'easyeffects') {
            let presetName = this.easyEffectsPreset || 'applet';
            if (on) {
                this._pushEasyEffectsGain('bass',   this._bassSlider._value);
                this._pushEasyEffectsGain('treble', this._trebleSlider._value);
            } else {
                // "Off" = flat response (0 dB), not muted — these are
                // EQ shelving bands, not a hardware bypass switch.
                setEasyEffectsBandGain(presetName, 'Lo-shelf', 0, () => this._refreshEasyEffectsStatus());
                setEasyEffectsBandGain(presetName, 'Hi-shelf', 0, () => this._refreshEasyEffectsStatus());
            }
        }
    }

    // Single place that decides what the EQ card's status line says,
    // based on the currently active backend. Called whenever the
    // backend changes (settings change, async PipeWire resolution) so
    // the message never goes stale or contradicts what's actually
    // happening — this replaces the old setup where two different
    // labels could disagree with each other.
    // Builds the inline style string for the circular EQ status badge
    // at a given background color, keeping size/shape consistent with
    // the Sound Settings circle next to it.
    _eqBadgeStyle(bgRgb, size) {
        size = size || this._eqBadgeSize || 32;
        return 'background-color: ' + bgRgb + '; border: none; border-radius: ' + (size / 2) + 'px; width: ' + size + 'px; height: ' + size + 'px;';
    }

    // Single place that decides what the EQ status badge shows, based
    // on the currently active backend. Called whenever the backend
    // changes (settings change, async PipeWire resolution) so the
    // badge never goes stale or contradicts what's actually happening.
    //
    // Green  = an EQ method is actually working right now (ALSA
    //          hardware tone controls, the built-in PipeWire filter,
    //          or — see _refreshEasyEffectsStatus — EasyEffects
    //          confirmed running).
    // Red    = EasyEffects is the selected backend but isn't running.
    // Gray + barred icon = nothing is providing EQ at all.
    _refreshEqStatusLabel() {
        if (!this._eqStatusBtn) return;
        if (this._eqBackend === 'pipewire') {
            this._setEqBadge('#1a6fb0', 'audio-card-symbolic', 'Built-in PipeWire EQ is active', false);
        } else if (this._eqBackend === 'pending') {
            this._setEqBadge('rgba(120,120,120,0.85)', 'action-unavailable-symbolic', 'Checking EQ backend…', false);
        } else if (this._eqBackend === 'alsa') {
            this._setEqBadge('#2e7d32', 'audio-card-symbolic', 'Hardware tone controls active', false);
        } else if (this._eqBackend === 'easyeffects') {
            // Real on/off color comes from _refreshEasyEffectsStatus
            // once the live check resolves; this is just the initial
            // neutral state shown before that check completes.
            this._setEqBadge('rgba(120,120,120,0.85)', 'audio-card-symbolic', 'EasyEffects selected — checking status…', false);
        } else {
            this._setEqBadge('rgba(120,120,120,0.85)', 'audio-card-symbolic', 'No EQ backend active', true);
        }
    }

    // Live check of whether EasyEffects is actually running — the
    // direct, EasyEffects-specific signal that turns the badge green
    // (preset loaded and working) or red (not running, so changes
    // won't be heard) instead of a generic/contradictory state.
    _refreshEasyEffectsStatus() {
        if (this._eqBackend !== 'easyeffects' || !this._eqStatusBtn) return;
        let running = checkEasyEffectsRunning();
        this._setEqBadge(
            running ? '#2e7d32' : '#c62828',
            'audio-card-symbolic',
            running ? 'EasyEffects is running — EQ active' : 'EasyEffects is not running — changes won\u2019t be heard',
            false
        );
    }

    // Applies a color + icon + tooltip to the EQ status badge in one
    // place so the two refresh methods above stay simple.
    _setEqBadge(bgRgb, iconName, tooltipText, barred) {
        this._eqStatusBtn.set_style(this._eqBadgeStyle(bgRgb));
        if (this._eqStatusIcon) this._eqStatusIcon.icon_name = iconName;
        if (this._eqStatusBar) this._eqStatusBar.opacity = barred ? 255 : 0;
        if (tooltipText && this._eqStatusTooltip) this._eqStatusTooltip.set_text(tooltipText);
    }

    // Called when the "EQ Backend" combobox or EasyEffects settings
    // change. Re-evaluates which backend should be active and updates
    // the EQ card accordingly — this is what was missing before:
    // changing the setting had no effect on the running applet.
    _onEqSettingsChanged() {
        let wantsEasyEffects = (this.eqBackendSetting === 'easyeffects');
        let wasEasyEffects = (this._eqBackend === 'easyeffects');

        if (wantsEasyEffects && !wasEasyEffects) {
            this._eqBackend = 'easyeffects';
            this._refreshEqStatusLabel();
            this._refreshEasyEffectsStatus();
            // Push current slider positions into the preset right
            // away so switching INTO EasyEffects mode doesn't leave
            // the preset at whatever it last had.
            if (this._eqEnabled !== false) {
                this._pushEasyEffectsGain('bass',   this._bassSlider._value);
                this._pushEasyEffectsGain('treble', this._trebleSlider._value);
            }
        } else if (!wantsEasyEffects && wasEasyEffects) {
            // Switching OUT of EasyEffects mode — fall back to
            // ALSA/PipeWire auto-detection, same as a fresh load.
            if (this._bassCtrl || this._trebleCtrl) {
                this._eqBackend = 'alsa';
                this._refreshEqStatusLabel();
            } else {
                this._eqBackend = 'pending';
                this._refreshEqStatusLabel();
                setupPipewireEqAsync((nodeId) => {
                    this._pwFilterNodeId = nodeId;
                    this._eqBackend = nodeId ? 'pipewire' : 'none';
                    if (nodeId) {
                        run('pactl set-default-sink "' + PW_SINK_IN_NAME + '"');
                        this._pushPwGains();
                    }
                    this._refreshEqStatusLabel();
                });
            }
        } else if (wantsEasyEffects && wasEasyEffects) {
            // Preset name or auto-load setting changed while already
            // in EasyEffects mode — just refresh the status message.
            this._refreshEasyEffectsStatus();
        }
    }

    _refreshVolume() {
        let vol = getVolume();
        this._volSlider.setValue(vol);
        let muted = getMuted();
        this._updateVolIcon(vol, muted);
    }

    _updateVolIcon(vol, muted) {
        if (vol === undefined) vol = getVolume();
        if (muted === undefined) muted = getMuted();
        
        let name = volIconName(vol, muted);
        
        if (vol > 100 && !muted) {
            this._volIconImg.icon_name = name;
            this._volIconImg.set_style('color: #ff2222;');
        } else {
            this._volIconImg.icon_name = name;
            this._volIconImg.set_style('');
        }
        
        this.set_applet_icon_symbolic_name(name);
        
        if (vol > 100 && !muted) {
            this._applet_icon_box.set_style('color: #ff2222;');
        } else {
            this._applet_icon_box.set_style('');
        }
    }

    _connectSignals() {
        this.prevBtn.connect('clicked', () => this._mediaCommand('Previous'));
        this.playBtn.connect('clicked', () => this._mediaCommand('PlayPause'));
        this.nextBtn.connect('clicked', () => this._mediaCommand('Next'));

        this.signals.connect(this.menu, 'open-state-changed', (_m, open) => {
            if (open) { 
                this._refreshAll(); 
                this._startPolling();
            }
            else { 
                this._stopPolling(); 
            }
        });
    }

    _refreshAll() {
        this._refreshVolume();
        this._updateMediaInfo();
        if (this._vizCanvas) this._vizCanvas.queue_repaint();
        if (this._eqBackend === 'easyeffects') this._refreshEasyEffectsStatus();
    }

    _updateMediaInfo() {
        findMprisPlayers(players => {
            if (!players.length) {
                this.activePlayer  = null;
                this._npIsPlaying  = false;
                this._npAppName    = 'NOT PLAYING';
                this._npTitleText  = 'No Media';
                this._npArtistText = '';
                this._npArtUrl     = '';
                this._npPixbuf     = null;
                this._npAccent     = [0.2, 0.5, 1.0];
                this._npPos = 0; this._npLen = 0;
                let pIc = sym('media-playback-start-symbolic', 28);
                pIc.set_style('color:white;');
                this.playBtn.set_child(pIc);
                this.playBtn.set_style('background-color: rgba(255,255,255,0.2); border: none; border-radius: 28px; padding: 0; margin: 0 12px; min-width: 56px; min-height: 56px;');
                this._npCard.set_style(
                    'padding:0; spacing:0; border-radius:12px; background-color: transparent;');
                if (this._npArtCanvas) this._npArtCanvas.queue_repaint();
                if (this._npProgress)  this._npProgress.queue_repaint();
                this._updateTimeLabels();
                this._applyAccentToAll();
                return;
            }
            let idx = 0;
            const tryNext = () => {
                if (idx >= players.length) {
                    this.activePlayer = players[0];
                    getMprisInfo(players[0], i => { if (i) this._applyInfo(i, false); });
                    return;
                }
                let p = players[idx++];
                getMprisInfo(p, info => {
                    if (info && info.status === 'Playing') { this.activePlayer = p; this._applyInfo(info, true); }
                    else tryNext();
                });
            };
            tryNext();
        });
    }

    _applyInfo(info, playing) {
        this._npIsPlaying = !!playing;
        let pIc = sym(playing ? 'media-playback-pause-symbolic' : 'media-playback-start-symbolic', 28);
        pIc.set_style('color:white;');
        this.playBtn.set_child(pIc);

        this._npAppName    = info.appName || 'MEDIA';
        this._npTitleText  = info.title   || 'No Title';
        this._npArtistText = info.artist  || '';
        this._npPos        = info.position || 0;
        this._npLen        = info.length   || 0;
        this._npProgress.queue_repaint();
        this._updateTimeLabels();

        let artUrl = info.artUrl || '';
        if (artUrl && artUrl !== this._npArtUrl) {
            this._npArtUrl = artUrl;
            loadArtwork(artUrl, (pix) => {
                this._npPixbuf = pix;
                this._npAccent = pix ? dominantColor(pix) : [0.2, 0.5, 1.0];
                this._npArtCanvas.queue_repaint();
                this._npProgress.queue_repaint();
                this._applyAccent();
                this._applyAccentToAll();
            });
        } else if (!artUrl) {
            this._npArtUrl = ''; this._npPixbuf = null; this._npAccent = [0.2, 0.5, 1.0];
            this._npArtCanvas.queue_repaint();
            this._npProgress.queue_repaint();
            this._applyAccent();
            this._applyAccentToAll();
        } else {
            this._applyAccent();
            this._applyAccentToAll();
        }
    }

    _applyAccent() {
        let [r,g,b] = this._npAccent;
        let pr = Math.round(r*255), pg = Math.round(g*255), pb = Math.round(b*255);
        this._npCard.set_style(
            'padding:0; spacing:0; border-radius:12px; ' +
            'background-color: rgba('+pr+','+pg+','+pb+',0.9) !important; ' +
            'border: 1px solid rgba('+pr+','+pg+','+pb+',0.1);');
        this.playBtn.set_style('background-color: rgba(255,255,255,0.2); border: none; border-radius: 28px; padding: 0; margin: 0 12px; min-width: 56px; min-height: 56px;');
    }

    _updateTimeLabels() {
        const fmt = us => {
            let s = Math.floor(us/1e6), m = Math.floor(s/60); s %= 60;
            return m + ':' + (s < 10 ? '0' : '') + s;
        };
        if (this._npTimeLeft)  this._npTimeLeft.set_text(fmt(this._npPos));
        if (this._npTimeRight) this._npTimeRight.set_text(fmt(this._npLen));
    }

    _mediaCommand(cmd) {
        if (!this.activePlayer) {
            findMprisPlayers(players => {
                if (players.length) {
                    this.activePlayer = players[0];
                    sendMprisCmd(this.activePlayer, cmd);
                    Mainloop.timeout_add(400, () => { if (this.menu.isOpen) this._updateMediaInfo(); return false; });
                }
            });
            return;
        }
        sendMprisCmd(this.activePlayer, cmd);
        Mainloop.timeout_add(400, () => { if (this.menu.isOpen) this._updateMediaInfo(); return false; });
    }

    _startPolling() {
        if (this.mediaTimer) return;
        this.mediaTimer = Mainloop.timeout_add_seconds(2, () => {
            if (this.menu.isOpen) { this._updateMediaInfo(); return true; }
            return false;
        });
        if (!this._posTimer) {
            this._posTimer = Mainloop.timeout_add_seconds(1, () => {
                if (!this.menu.isOpen) return true;
                if (this._npLen > 0) {
                    this._npPos = Math.min(this._npLen, this._npPos + 1000000);
                    this._npProgress.queue_repaint();
                    this._updateTimeLabels();
                }
                return true;
            });
        }
        if (!this._vizTimer) {
            this._vizTimer = Mainloop.timeout_add(70, () => {
                if (!this.menu.isOpen) return true;
                let playing = !!this._npIsPlaying;
                for (let bar of this._vizBars) {
                    if (Math.random() < 0.30) {
                        bar.target = playing
                            ? bar.env * (0.25 + Math.random() * 0.85)
                            : bar.env * (0.08 + Math.random() * 0.10);
                    }
                    bar.h += (bar.target - bar.h) * bar.speed;

                    if (bar.h > bar.peak) {
                        bar.peak = bar.h;
                        bar.peakHold = 10;
                    } else if (bar.peakHold > 0) {
                        bar.peakHold--;
                    } else {
                        bar.peak = Math.max(bar.h, bar.peak - 0.012);
                    }
                }
                if (this._vizCanvas) this._vizCanvas.queue_repaint();
                return true;
            });
        }
    }

    _stopPolling() {
        if (this.mediaTimer) { Mainloop.source_remove(this.mediaTimer); this.mediaTimer = null; }
        if (this._posTimer)  { Mainloop.source_remove(this._posTimer);  this._posTimer  = null; }
        if (this._vizTimer)  { Mainloop.source_remove(this._vizTimer);  this._vizTimer  = null; }
    }


    // ── Panel click ──────────────────────────────────────────
    on_applet_clicked() {
        if (this.menu.isOpen) this.menu.close(); else this.menu.open();
    }

    // ── Panel scroll → volume ───────────────────────────────
    on_applet_scroll_event(event) {
        let dir = event.get_scroll_direction();
        let cur = _lastVolume;
        
        if (cur === -1) {
            cur = getVolume();
        }
        
        let step = 5;
        if (dir === Clutter.ScrollDirection.UP)
            cur = Math.min(150, cur + step);
        else if (dir === Clutter.ScrollDirection.DOWN)
            cur = Math.max(0, cur - step);
        else return;
        
        setVolume(cur);
        
        this._volSlider.setValue(cur);
        let muted = _lastMuted;
        this._updateVolIcon(cur, muted);
        
        let volText = Math.round(cur) + '%';
        if (cur > 100) volText += ' ⚠';
        this.set_applet_tooltip('Volume: ' + volText);
        if (this._tooltipTimer) {
            Mainloop.source_remove(this._tooltipTimer);
        }
        this._tooltipTimer = Mainloop.timeout_add(2000, () => {
            this.set_applet_tooltip('Sound');
            this._tooltipTimer = null;
            return false;
        });
    }

    on_applet_removed_from_panel() {
        this._stopPolling();
        if (this._tooltipTimer) {
            Mainloop.source_remove(this._tooltipTimer);
            this._tooltipTimer = null;
        }
        if (this._eqBackend === 'pipewire') {
            try {
                if (this._pwOrigDefaultSink) run('pactl set-default-sink "' + this._pwOrigDefaultSink + '"');
                let f = Gio.File.new_for_path(PW_CONF_PATH);
                if (f.query_exists(null)) f.delete(null);
            } catch (e) {}
        }
        if (this.signals)   this.signals.disconnectAllSignals();
        if (this._settings) this._settings.finalize();
        if (this.menu)      this.menu.destroy();
        try { if (this._css) St.ThemeContext.get_for_stage(global.stage).get_theme().unload_stylesheet(this._css); } catch(e) {}
    }
};

function main(metadata, orientation, panelHeight, instanceId) {
    return new SoundApplet(metadata, orientation, panelHeight, instanceId);
}
