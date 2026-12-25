// SPDX-License-Identifier: GPL-2.0-or-later

import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import { ExtensionPreferences } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import { PRESETS, SpringSolver, getPresetById } from './src/springPhysics.js';

function hasReadablePointerDevice() {
    try {
        const dir = Gio.File.new_for_path('/dev/input');
        const iter = dir.enumerate_children(
            'standard::name',
            Gio.FileQueryInfoFlags.NONE,
            null
        );

        let info;
        while ((info = iter.next_file(null)) !== null) {
            const name = info.get_name();
            if (!name.startsWith('event'))
                continue;

            const capPath = `/sys/class/input/${name}/device/capabilities/key`;
            try {
                const [ok, bytes] = GLib.file_get_contents(capPath);
                if (!ok)
                    continue;
                const text = new TextDecoder().decode(bytes).trim();
                // Check if device has mouse/touchpad capabilities and is readable.
                if (text.length > 0) {
                    const devPath = `/dev/input/${name}`;
                    const file = Gio.File.new_for_path(devPath);
                    try {
                        const stream = file.read(null);
                        stream.close(null);
                        return true;
                    } catch (_e) {
                        // Not readable; keep checking remaining event nodes.
                    }
                }
            } catch (_e) {
                // Ignore missing sysfs entries.
            }
        }
    } catch (_e) {
        return false;
    }

    return false;
}

const CURSOR_SEARCH_DIRS = [
    GLib.build_filenamev([GLib.get_home_dir(), '.icons']),
    GLib.build_filenamev([GLib.get_user_data_dir(), 'icons']),
    '/usr/share/icons',
];

const CURSOR_TYPE_NAMES = {
    arrow: ['left_ptr', 'default', 'arrow'],
    hand: ['hand2', 'pointer', 'hand1'],
    ibeam: ['xterm', 'text'],
    crosshair: ['crosshair', 'cross'],
};

function discoverCursorThemes() {
    const themes = new Set();

    for (const baseDir of CURSOR_SEARCH_DIRS) {
        try {
            const dir = Gio.File.new_for_path(baseDir);
            if (!dir.query_exists(null))
                continue;
            const iter = dir.enumerate_children(
                'standard::name,standard::type',
                Gio.FileQueryInfoFlags.NONE,
                null
            );
            let info;
            while ((info = iter.next_file(null)) !== null) {
                const name = info.get_name();
                const cursorsDir = Gio.File.new_for_path(
                    GLib.build_filenamev([baseDir, name, 'cursors'])
                );
                if (cursorsDir.query_exists(null))
                    themes.add(name);
            }
        } catch (_e) {
            // Skip unreadable icon directories.
        }
    }

    return [...themes].sort((a, b) => a.localeCompare(b));
}

function readThemeInherits(themeDir) {
    try {
        const indexPath = GLib.build_filenamev([themeDir, 'index.theme']);
        const [ok, bytes] = GLib.file_get_contents(indexPath);
        if (!ok)
            return [];
        const text = new TextDecoder().decode(bytes);
        const match = text.match(/^\s*Inherits\s*=\s*(.+)$/m);
        if (!match)
            return [];
        return match[1].split(/[,;:\s]+/).map(s => s.trim()).filter(Boolean);
    } catch (_e) {
        return [];
    }
}

function parseXcursorBytes(bytes, targetSize) {
    if (!bytes || bytes.length < 16)
        return null;

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    // "Xcur" magic
    if (
        view.getUint8(0) !== 0x58 ||
        view.getUint8(1) !== 0x63 ||
        view.getUint8(2) !== 0x75 ||
        view.getUint8(3) !== 0x72
    )
        return null;

    const headerSize = view.getUint32(4, true);
    const ntoc = view.getUint32(12, true);
    if (headerSize + ntoc * 12 > bytes.length)
        return null;

    let bestPos = -1;
    let bestDiff = Infinity;
    let bestSubtype = 0;

    for (let i = 0; i < ntoc; i++) {
        const offset = headerSize + i * 12;
        const type = view.getUint32(offset, true);
        const subtype = view.getUint32(offset + 4, true);
        const position = view.getUint32(offset + 8, true);

        // XCURSOR_IMAGE_TYPE = 0xfffd0002
        if (type !== 0xfffd0002)
            continue;

        const diff = Math.abs(subtype - targetSize);
        if (diff < bestDiff || (diff === bestDiff && subtype >= targetSize)) {
            bestDiff = diff;
            bestPos = position;
            bestSubtype = subtype;
        }
    }

    if (bestPos < 0 || bestPos + 36 > bytes.length)
        return null;

    const imgHeader = view.getUint32(bestPos, true);
    const width = view.getUint32(bestPos + 16, true);
    const height = view.getUint32(bestPos + 20, true);
    const xhot = view.getUint32(bestPos + 24, true);
    const yhot = view.getUint32(bestPos + 28, true);
    const pixelStart = bestPos + imgHeader;
    const pixelBytes = width * height * 4;

    if (width <= 0 || height <= 0 || width > 512 || height > 512)
        return null;
    if (pixelStart + pixelBytes > bytes.length)
        return null;

    // Xcursor stores premultiplied BGRA; GdkPixbuf expects un-premultiplied RGBA.
    const rgba = new Uint8Array(pixelBytes);
    for (let i = 0; i < pixelBytes; i += 4) {
        const src = pixelStart + i;
        const a = bytes[src + 3];
        if (a === 0) {
            rgba[i] = 0;
            rgba[i + 1] = 0;
            rgba[i + 2] = 0;
            rgba[i + 3] = 0;
        } else if (a === 255) {
            rgba[i] = bytes[src + 2];
            rgba[i + 1] = bytes[src + 1];
            rgba[i + 2] = bytes[src];
            rgba[i + 3] = 255;
        } else {
            rgba[i] = Math.min(255, Math.round((bytes[src + 2] * 255) / a));
            rgba[i + 1] = Math.min(255, Math.round((bytes[src + 1] * 255) / a));
            rgba[i + 2] = Math.min(255, Math.round((bytes[src] * 255) / a));
            rgba[i + 3] = a;
        }
    }

    const pixbuf = GdkPixbuf.Pixbuf.new_from_bytes(
        GLib.Bytes.new(rgba),
        GdkPixbuf.Colorspace.RGB,
        true,
        8,
        width,
        height,
        width * 4
    );

    return {
        pixbuf,
        xhot,
        yhot,
        nominalSize: bestSubtype > 0 ? bestSubtype : Math.max(width, height),
    };
}

const xcursorCache = new Map();

function loadXcursorIcon(themeName, cursorType, targetSize) {
    const cacheKey = `${themeName}|${cursorType}|${targetSize}`;
    if (xcursorCache.has(cacheKey))
        return xcursorCache.get(cacheKey);

    const names = CURSOR_TYPE_NAMES[cursorType] ?? CURSOR_TYPE_NAMES.arrow;
    const queue = [];
    const visited = new Set();

    if (themeName)
        queue.push(themeName);
    if (!queue.includes('Adwaita'))
        queue.push('Adwaita');

    let result = null;
    while (queue.length > 0 && !result) {
        const theme = queue.shift();
        if (!theme || visited.has(theme))
            continue;
        visited.add(theme);

        for (const baseDir of CURSOR_SEARCH_DIRS) {
            const themeDir = GLib.build_filenamev([baseDir, theme]);
            if (!GLib.file_test(themeDir, GLib.FileTest.IS_DIR))
                continue;

            for (const cursorName of names) {
                const cursorPath = GLib.build_filenamev([themeDir, 'cursors', cursorName]);
                if (!GLib.file_test(cursorPath, GLib.FileTest.EXISTS))
                    continue;
                try {
                    const [ok, raw] = GLib.file_get_contents(cursorPath);
                    if (!ok)
                        continue;
                    result = parseXcursorBytes(raw, targetSize);
                    if (result)
                        break;
                } catch (_e) {
                    // Try next candidate.
                }
            }
            if (result)
                break;

            for (const parent of readThemeInherits(themeDir)) {
                if (!visited.has(parent))
                    queue.push(parent);
            }
        }
    }

    xcursorCache.set(cacheKey, result);
    return result;
}

function drawFallbackCursor(cr, tipX, tipY, scale, tiltDeg) {
    cr.save();
    cr.translate(tipX, tipY);
    cr.rotate((tiltDeg * Math.PI) / 180.0);
    cr.scale(scale, scale);
    cr.moveTo(0, 0);
    cr.lineTo(0, 26);
    cr.lineTo(6.5, 20.5);
    cr.lineTo(11.5, 30);
    cr.lineTo(15, 28.2);
    cr.lineTo(10, 18.8);
    cr.lineTo(18.5, 18.8);
    cr.closePath();
    cr.setSourceRGBA(0.08, 0.09, 0.11, 1.0);
    cr.fillPreserve();
    cr.setSourceRGBA(1, 1, 1, 0.96);
    cr.setLineWidth(1.8);
    cr.stroke();
    cr.restore();
}

export default class CursorBouncePreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window.set_default_size(580, 740);

        const page = new Adw.PreferencesPage({
            title: 'Cursor Bounce',
            icon_name: 'input-mouse-symbolic',
        });
        window.add(page);

        // --- Global Input Access Status ---
        const accessGroup = new Adw.PreferencesGroup({
            title: 'Wayland Global Input',
            description: 'Global evdev access lets the cursor bounce inside every Wayland and XWayland app.',
        });
        page.add(accessGroup);

        const accessRow = new Adw.ActionRow({
            title: 'Global Mouse & Touchpad Access',
        });
        const setupButton = new Gtk.Button({
            label: 'Grant Access',
            valign: Gtk.Align.CENTER,
            css_classes: ['suggested-action'],
        });
        accessRow.add_suffix(setupButton);
        accessGroup.add(accessRow);

        const refreshAccessState = () => {
            const ok = hasReadablePointerDevice();
            if (ok) {
                accessRow.subtitle = 'Active — clicks are detected across all applications';
                setupButton.visible = false;
            } else {
                accessRow.subtitle = 'Not configured — currently only clicks on GNOME Shell UI bounce';
                setupButton.visible = true;
            }
        };
        refreshAccessState();

        setupButton.connect('clicked', () => {
            const scriptPath = `${this.path}/setup-global-input.sh`;
            try {
                const proc = Gio.Subprocess.new(
                    ['pkexec', '/bin/bash', scriptPath],
                    Gio.SubprocessFlags.NONE
                );
                setupButton.sensitive = false;
                proc.wait_async(null, (_src, res) => {
                    setupButton.sensitive = true;
                    try {
                        proc.wait_finish(res);
                    } catch (_e) {
                        // User cancelled pkexec or setup failed.
                    }
                    refreshAccessState();
                });
            } catch (_e) {
                setupButton.sensitive = true;
            }
        });

        // --- Live Interactive Test Pad ---
        const previewGroup = new Adw.PreferencesGroup({
            title: 'Live Spring Preview',
            description: 'Click and hold inside the pad below to test your current squish and overshoot feel.',
        });
        page.add(previewGroup);

        const desktopSettings = new Gio.Settings({
            schema_id: 'org.gnome.desktop.interface',
        });

        const solver = new SpringSolver();
        const syncPreviewSolver = () => {
            const presetId = settings.get_string('preset');
            const preset = getPresetById(presetId);
            const rapidClickSmoothing = settings.get_boolean('rapid-click-smoothing');
            const rapidClickDuration = settings.get_double('rapid-click-duration');
            const movementTilt = settings.get_boolean('movement-tilt');
            const tiltThreshold = settings.get_double('tilt-threshold');
            const tiltDuration = settings.get_double('tilt-duration');
            if (preset) {
                solver.configure({
                    ...preset,
                    rapidClickSmoothing,
                    rapidClickDuration,
                    movementTilt,
                    tiltThreshold,
                    tiltDuration,
                });
            } else {
                solver.configure({
                    squishScale: settings.get_double('squish-scale'),
                    stiffness: settings.get_double('stiffness'),
                    damping: settings.get_double('damping'),
                    popFactor: null,
                    rapidClickSmoothing,
                    rapidClickDuration,
                    movementTilt,
                    tiltThreshold,
                    tiltDuration,
                });
            }
        };
        syncPreviewSolver();

        const previewBox = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 6,
            css_classes: ['card'],
        });

        let previewCursorType = 'arrow';
        let previewIcon = null;
        const refreshPreviewIcon = () => {
            const theme = desktopSettings.get_string('cursor-theme');
            const size = desktopSettings.get_int('cursor-size');
            previewIcon = loadXcursorIcon(theme, previewCursorType, size);
        };
        refreshPreviewIcon();

        const cursorTypeBar = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            halign: Gtk.Align.CENTER,
            margin_top: 10,
            css_classes: ['linked'],
        });
        const cursorTypes = [
            { id: 'arrow', label: 'Arrow' },
            { id: 'hand', label: 'Hand' },
            { id: 'ibeam', label: 'I-Beam' },
            { id: 'crosshair', label: 'Crosshair' },
        ];
        let firstTypeBtn = null;
        for (const item of cursorTypes) {
            const btn = new Gtk.ToggleButton({
                label: item.label,
                active: item.id === previewCursorType,
            });
            if (firstTypeBtn)
                btn.set_group(firstTypeBtn);
            else
                firstTypeBtn = btn;
            btn.connect('toggled', () => {
                if (btn.active) {
                    previewCursorType = item.id;
                    refreshPreviewIcon();
                    drawingArea.queue_draw();
                }
            });
            cursorTypeBar.append(btn);
        }

        const drawingArea = new Gtk.DrawingArea({
            content_height: 170,
            hexpand: true,
        });

        const scaleReadout = new Gtk.Label({
            label: 'Left-click & drag in the pad  •  Scale: 1.00x  •  Tilt: 0.0°',
            margin_bottom: 10,
            css_classes: ['dim-label', 'caption'],
        });

        previewBox.append(cursorTypeBar);
        previewBox.append(drawingArea);
        previewBox.append(scaleReadout);
        previewGroup.add(previewBox);

        let lastFrameUs = 0;
        let peakMin = 1.0;
        let peakMax = 1.0;
        let lastMotionX = null;
        let lastMotionUs = 0;

        drawingArea.set_draw_func((_area, cr, width, height) => {
            // Subtle grid / crosshair background
            cr.setSourceRGBA(0.5, 0.5, 0.55, 0.08);
            cr.rectangle(12, 10, width - 24, height - 16);
            cr.fill();

            const tipX = width / 2;
            const tipY = height / 2 - (previewCursorType === 'arrow' || previewCursorType === 'hand' ? 10 : 0);

            // Target dot under hotspot tip so user sees hotspot pinning
            cr.setSourceRGBA(0.25, 0.55, 0.95, 0.45);
            cr.arc(tipX, tipY, 4.5, 0, Math.PI * 2);
            cr.fill();

            if (previewIcon) {
                const targetSize = desktopSettings.get_int('cursor-size');
                const sizeRatio = targetSize / previewIcon.nominalSize;
                cr.save();
                cr.translate(tipX, tipY);
                cr.rotate((solver.tiltDeg * Math.PI) / 180.0);
                cr.scale(solver.scale * sizeRatio, solver.scale * sizeRatio);
                cr.translate(-previewIcon.xhot, -previewIcon.yhot);
                Gdk.cairo_set_source_pixbuf(cr, previewIcon.pixbuf, 0, 0);
                cr.paint();
                cr.restore();
            } else {
                drawFallbackCursor(cr, tipX, tipY, solver.scale, solver.tiltDeg);
            }
        });

        let tickId = 0;
        const ensurePreviewTick = () => {
            if (tickId)
                return;
            lastFrameUs = 0;
            tickId = drawingArea.add_tick_callback((widget, frameClock) => {
                const nowUs = frameClock.get_frame_time();
                const dtMs = lastFrameUs > 0 ? (nowUs - lastFrameUs) / 1000.0 : 16.67;
                lastFrameUs = nowUs;

                const keepGoing = solver.step(dtMs);
                peakMin = Math.min(peakMin, solver.scale);
                peakMax = Math.max(peakMax, solver.scale);
                widget.queue_draw();
                scaleReadout.label =
                    `Scale: ${solver.scale.toFixed(2)}x  •  Min: ${peakMin.toFixed(2)}x  •  Peak: ${peakMax.toFixed(2)}x  •  Tilt: ${solver.tiltDeg.toFixed(1)}°`;

                if (!keepGoing) {
                    tickId = 0;
                    return GLib.SOURCE_REMOVE;
                }
                return GLib.SOURCE_CONTINUE;
            });
        };

        const gesture = new Gtk.GestureClick({ button: 1 });
        gesture.connect('pressed', () => {
            peakMin = 1.0;
            peakMax = 1.0;
            if (solver.press(GLib.get_monotonic_time() / 1000.0)) {
                ensurePreviewTick();
                drawingArea.queue_draw();
            }
        });
        gesture.connect('released', () => {
            solver.release();
            drawingArea.queue_draw();
        });
        gesture.connect('cancel', () => {
            solver.release();
        });
        drawingArea.add_controller(gesture);

        const motionCtrl = new Gtk.EventControllerMotion();
        motionCtrl.connect('motion', (_ctrl, x) => {
            const nowUs = GLib.get_monotonic_time();
            if (lastMotionX !== null && solver.isActive()) {
                const dtMs = Math.max(1.0, (nowUs - lastMotionUs) / 1000.0);
                solver.setHorizontalVelocity(((x - lastMotionX) * 1000.0) / dtMs);
            }
            lastMotionX = x;
            lastMotionUs = nowUs;
        });
        motionCtrl.connect('leave', () => {
            lastMotionX = null;
        });
        drawingArea.add_controller(motionCtrl);

        // --- General Controls ---
        const generalGroup = new Adw.PreferencesGroup({
            title: 'Behavior & Controls',
        });
        page.add(generalGroup);

        const enabledRow = new Adw.SwitchRow({
            title: 'Enable Cursor Bounce',
            subtitle: 'Toggle cursor animation globally (also in Quick Settings)',
        });
        settings.bind('enabled', enabledRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        generalGroup.add(enabledRow);

        const touchpadTapRow = new Adw.SwitchRow({
            title: 'Touchpad Tap-to-Click',
            subtitle: 'Bounce on single-finger touchpad taps when GNOME Tap to Click is enabled',
        });
        settings.bind('touchpad-tap', touchpadTapRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        generalGroup.add(touchpadTapRow);

        const rapidClickRow = new Adw.SwitchRow({
            title: 'Slow Down Rapid Clicks',
            subtitle: 'Ease quick regular clicks through a relaxed squish and bounce instead of flashing',
        });
        settings.bind('rapid-click-smoothing', rapidClickRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        generalGroup.add(rapidClickRow);

        let syncingBehavior = false;
        const createSettingSliderRow = (group, title, subtitle, key, min, max, step, digits, unit = '') => {
            const row = new Adw.ActionRow({ title, subtitle });
            const scale = new Gtk.Scale({
                orientation: Gtk.Orientation.HORIZONTAL,
                adjustment: new Gtk.Adjustment({
                    lower: min,
                    upper: max,
                    step_increment: step,
                    page_increment: step * 5,
                    value: settings.get_double(key),
                }),
                digits,
                draw_value: true,
                value_pos: Gtk.PositionType.RIGHT,
                width_request: 220,
                valign: Gtk.Align.CENTER,
            });
            if (unit)
                scale.set_format_value_func((_s, val) => `${Math.round(val)}${unit}`);
            scale.connect('value-changed', () => {
                if (syncingBehavior)
                    return;
                syncingBehavior = true;
                settings.set_double(key, scale.get_value());
                syncPreviewSolver();
                syncingBehavior = false;
            });
            row.add_suffix(scale);
            group.add(row);
            return scale;
        };

        const rapidClickDurationWidget = createSettingSliderRow(
            generalGroup,
            'Rapid Click Hold Duration',
            'Minimum squish hold time so fast clicks feel relaxed',
            'rapid-click-duration',
            40,
            300,
            5,
            0,
            ' ms'
        );

        const movementTiltRow = new Adw.SwitchRow({
            title: 'Dynamic Movement Tilt',
            subtitle: 'Subtly lean the cursor in the direction of motion during click/drag bounce',
        });
        settings.bind('movement-tilt', movementTiltRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        generalGroup.add(movementTiltRow);

        const tiltThresholdWidget = createSettingSliderRow(
            generalGroup,
            'Tilt Speed Threshold',
            'Minimum horizontal speed before cursor tilt engages',
            'tilt-threshold',
            0,
            1200,
            10,
            0,
            ' px/s'
        );

        const tiltDurationWidget = createSettingSliderRow(
            generalGroup,
            'Tilt Duration',
            'How long the tilt takes to settle back upright',
            'tilt-duration',
            80,
            600,
            10,
            0,
            ' ms'
        );

        const resetTiltRow = new Adw.ActionRow({
            title: 'Reset Tilt Settings',
            subtitle: 'Restore default tilt toggle, speed threshold, and duration',
        });
        const resetTiltBtn = new Gtk.Button({
            label: 'Reset',
            valign: Gtk.Align.CENTER,
        });
        resetTiltBtn.connect('clicked', () => {
            settings.reset('movement-tilt');
            settings.reset('tilt-threshold');
            settings.reset('tilt-duration');
        });
        resetTiltRow.add_suffix(resetTiltBtn);
        generalGroup.add(resetTiltRow);

        const shortcutRow = new Adw.ActionRow({
            title: 'Toggle Keyboard Shortcut',
            subtitle: 'Press a new shortcut or clear it',
        });
        const shortcutLabel = new Gtk.ShortcutLabel({
            valign: Gtk.Align.CENTER,
            disabled_text: 'Disabled',
        });
        const editShortcutBtn = new Gtk.Button({
            label: 'Change',
            valign: Gtk.Align.CENTER,
        });
        const syncShortcutLabel = () => {
            const accels = settings.get_strv('toggle-shortcut');
            shortcutLabel.accelerator = accels[0] ?? '';
        };
        syncShortcutLabel();

        editShortcutBtn.connect('clicked', () => {
            this._openShortcutDialog(window, settings, syncShortcutLabel);
        });
        shortcutRow.add_suffix(shortcutLabel);
        shortcutRow.add_suffix(editShortcutBtn);
        generalGroup.add(shortcutRow);

        // --- Physics Presets & Sliders ---
        const physicsGroup = new Adw.PreferencesGroup({
            title: 'Spring Physics',
            description: 'Choose a preset or fine-tune squish depth, stiffness, and damping.',
        });
        page.add(physicsGroup);

        const presetOptions = [...PRESETS, { id: 'custom', label: 'Custom' }];
        const presetModel = Gtk.StringList.new(presetOptions.map(p => p.label));
        const presetRow = new Adw.ComboRow({
            title: 'Preset',
            model: presetModel,
        });
        physicsGroup.add(presetRow);

        let syncing = false;

        const addSliderRow = (title, subtitle, key, min, max, step, digits) => {
            const row = new Adw.ActionRow({ title, subtitle });
            const scale = new Gtk.Scale({
                orientation: Gtk.Orientation.HORIZONTAL,
                adjustment: new Gtk.Adjustment({
                    lower: min,
                    upper: max,
                    step_increment: step,
                    page_increment: step * 5,
                    value: settings.get_double(key),
                }),
                digits,
                draw_value: true,
                value_pos: Gtk.PositionType.RIGHT,
                width_request: 220,
                valign: Gtk.Align.CENTER,
            });

            scale.connect('value-changed', () => {
                if (syncing)
                    return;
                syncing = true;
                settings.set_double(key, scale.get_value());
                settings.set_string('preset', 'custom');
                presetRow.selected = presetOptions.length - 1;
                syncPreviewSolver();
                syncing = false;
            });

            row.add_suffix(scale);
            physicsGroup.add(row);
            return scale;
        };

        const squishScaleWidget = addSliderRow(
            'Press Squish Scale',
            'Smaller values squish deeper when clicked (0.75 = 75%)',
            'squish-scale',
            0.45,
            0.95,
            0.01,
            2
        );

        const stiffnessWidget = addSliderRow(
            'Spring Stiffness',
            'Higher values snap back faster on release',
            'stiffness',
            150,
            1200,
            10,
            0
        );

        const dampingWidget = addSliderRow(
            'Spring Damping',
            'Lower values produce more overshoot bounce',
            'damping',
            8,
            60,
            1,
            0
        );

        const syncControlsFromSettings = () => {
            if (syncing)
                return;
            syncing = true;

            const currentPreset = settings.get_string('preset');
            const idx = presetOptions.findIndex(p => p.id === currentPreset);
            presetRow.selected = idx >= 0 ? idx : presetOptions.length - 1;

            squishScaleWidget.set_value(settings.get_double('squish-scale'));
            stiffnessWidget.set_value(settings.get_double('stiffness'));
            dampingWidget.set_value(settings.get_double('damping'));
            if (!syncingBehavior) {
                syncingBehavior = true;
                rapidClickDurationWidget.set_value(settings.get_double('rapid-click-duration'));
                tiltThresholdWidget.set_value(settings.get_double('tilt-threshold'));
                tiltDurationWidget.set_value(settings.get_double('tilt-duration'));
                syncingBehavior = false;
            }
            syncPreviewSolver();

            syncing = false;
        };
        syncControlsFromSettings();

        presetRow.connect('notify::selected', () => {
            if (syncing)
                return;
            const chosen = presetOptions[presetRow.selected];
            if (!chosen || chosen.id === 'custom') {
                settings.set_string('preset', 'custom');
                syncPreviewSolver();
                return;
            }

            syncing = true;
            settings.set_string('preset', chosen.id);
            settings.set_double('squish-scale', chosen.squishScale);
            settings.set_double('stiffness', chosen.stiffness);
            settings.set_double('damping', chosen.damping);
            squishScaleWidget.set_value(chosen.squishScale);
            stiffnessWidget.set_value(chosen.stiffness);
            dampingWidget.set_value(chosen.damping);
            syncPreviewSolver();
            syncing = false;
        });

        // --- Desktop Cursor Appearance ---
        const appearanceGroup = new Adw.PreferencesGroup({
            title: 'Desktop Cursor Appearance',
            description: 'Changes apply immediately to your GNOME Shell cursor theme and size.',
        });
        page.add(appearanceGroup);

        const discoveredThemes = discoverCursorThemes();
        const activeTheme = desktopSettings.get_string('cursor-theme');
        if (activeTheme && !discoveredThemes.includes(activeTheme))
            discoveredThemes.unshift(activeTheme);

        const themeModel = Gtk.StringList.new(discoveredThemes);
        const themeRow = new Adw.ComboRow({
            title: 'Cursor Theme',
            model: themeModel,
        });
        appearanceGroup.add(themeRow);

        let syncingAppearance = false;
        const syncAppearanceFromDesktop = () => {
            if (syncingAppearance)
                return;
            syncingAppearance = true;

            const currentTheme = desktopSettings.get_string('cursor-theme');
            const themeIdx = discoveredThemes.indexOf(currentTheme);
            if (themeIdx >= 0)
                themeRow.selected = themeIdx;

            const currentSize = Math.min(96, Math.max(16, desktopSettings.get_int('cursor-size')));
            sizeScale.set_value(currentSize);

            syncingAppearance = false;
        };

        themeRow.connect('notify::selected', () => {
            if (syncingAppearance)
                return;
            const chosenTheme = discoveredThemes[themeRow.selected];
            if (chosenTheme)
                desktopSettings.set_string('cursor-theme', chosenTheme);
        });

        const sizeRow = new Adw.ActionRow({
            title: 'Cursor Size',
            subtitle: 'Adjust with slider (16–96 px) or quick presets',
        });
        const sizeBox = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 6,
            valign: Gtk.Align.CENTER,
        });
        const sizeScale = new Gtk.Scale({
            orientation: Gtk.Orientation.HORIZONTAL,
            adjustment: new Gtk.Adjustment({
                lower: 16,
                upper: 96,
                step_increment: 1,
                page_increment: 8,
                value: Math.min(96, Math.max(16, desktopSettings.get_int('cursor-size'))),
            }),
            digits: 0,
            draw_value: true,
            value_pos: Gtk.PositionType.RIGHT,
            width_request: 220,
        });
        sizeScale.set_format_value_func((_scale, val) => `${Math.round(val)} px`);
        sizeScale.connect('value-changed', () => {
            if (syncingAppearance)
                return;
            syncingAppearance = true;
            desktopSettings.set_int('cursor-size', Math.round(sizeScale.get_value()));
            syncingAppearance = false;
        });

        const sizePresetBar = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            halign: Gtk.Align.END,
            css_classes: ['linked'],
        });
        for (const px of [24, 32, 48, 64, 96]) {
            const btn = new Gtk.Button({ label: `${px}` });
            btn.connect('clicked', () => {
                desktopSettings.set_int('cursor-size', px);
            });
            sizePresetBar.append(btn);
        }

        sizeBox.append(sizeScale);
        sizeBox.append(sizePresetBar);
        sizeRow.add_suffix(sizeBox);
        appearanceGroup.add(sizeRow);

        syncAppearanceFromDesktop();
        const desktopChangedId = desktopSettings.connect('changed', (_s, key) => {
            if (key === 'cursor-theme' || key === 'cursor-size') {
                syncAppearanceFromDesktop();
                refreshPreviewIcon();
                drawingArea.queue_draw();
            }
        });

        const settingsChangedId = settings.connect('changed', () => {
            syncControlsFromSettings();
            syncShortcutLabel();
        });

        window.connect('close-request', () => {
            if (tickId)
                drawingArea.remove_tick_callback(tickId);
            if (settingsChangedId)
                settings.disconnect(settingsChangedId);
            if (desktopChangedId)
                desktopSettings.disconnect(desktopChangedId);
            return false;
        });
    }

    _openShortcutDialog(parent, settings, onUpdated) {
        const dialog = new Adw.MessageDialog({
            transient_for: parent,
            modal: true,
            heading: 'Set Toggle Shortcut',
            body: 'Press your desired key combination, Backspace to disable, or Escape to cancel.',
        });

        dialog.add_response('clear', 'Disable');
        dialog.add_response('cancel', 'Cancel');
        dialog.set_default_response('cancel');

        const controller = new Gtk.EventControllerKey();
        controller.connect('key-pressed', (_ctrl, keyval, _keycode, state) => {
            const mask = state & Gtk.accelerator_get_default_mod_mask();

            if (keyval === Gdk.KEY_Escape) {
                dialog.close();
                return Gdk.EVENT_STOP;
            }

            if (keyval === Gdk.KEY_BackSpace && mask === 0) {
                settings.set_strv('toggle-shortcut', []);
                onUpdated();
                dialog.close();
                return Gdk.EVENT_STOP;
            }

            if (Gtk.accelerator_valid(keyval, mask) && mask !== 0) {
                const accel = Gtk.accelerator_name(keyval, mask);
                settings.set_strv('toggle-shortcut', [accel]);
                onUpdated();
                dialog.close();
                return Gdk.EVENT_STOP;
            }

            return Gdk.EVENT_STOP;
        });

        dialog.add_controller(controller);
        dialog.connect('response', (_dlg, response) => {
            if (response === 'clear') {
                settings.set_strv('toggle-shortcut', []);
                onUpdated();
            }
        });
        dialog.present();
    }
}
