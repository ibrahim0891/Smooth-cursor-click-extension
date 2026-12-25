// SPDX-License-Identifier: GPL-2.0-or-later

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import { CursorAnimator } from './src/cursorAnimator.js';
import { CursorBounceIndicator } from './src/quickToggle.js';

const LEFT_MOUSE_BUTTON = 1;

export default class CursorBounceExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._touchpadSettings = new Gio.Settings({
            schema_id: 'org.gnome.desktop.peripherals.touchpad',
        });

        this._enabled = this._settings.get_boolean('enabled');
        this._touchpadTapEnabled = this._settings.get_boolean('touchpad-tap');
        this._gnomeTapToClick = this._touchpadSettings.get_boolean('tap-to-click');

        this._globalInputActive = false;
        this._stageHeldButtons = new Set();

        this._animator = new CursorAnimator(this._settings);

        this._indicator = new CursorBounceIndicator(this);
        Main.panel.statusArea.quickSettings.addExternalIndicator(this._indicator);

        this._settingsChangedId = this._settings.connect('changed', (_settings, key) => {
            this._onSettingChanged(key);
        });

        this._touchpadChangedId = this._touchpadSettings.connect('changed::tap-to-click', () => {
            this._gnomeTapToClick = this._touchpadSettings.get_boolean('tap-to-click');
        });

        this._stage = global.get_stage();
        this._capturedEventId = this._stage.connect('captured-event', (_stage, event) => {
            return this._onCapturedEvent(event);
        });

        Main.wm.addKeybinding(
            'toggle-shortcut',
            this._settings,
            Meta.KeyBindingFlags.NONE,
            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
            () => {
                this._settings.set_boolean('enabled', !this._settings.get_boolean('enabled'));
            }
        );

        // Defer subprocess launch slightly past synchronous enable().
        this._startupHelperId = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE, 150, () => {
            this._startupHelperId = 0;
            this._startInputHelper();
            return GLib.SOURCE_REMOVE;
        });
    }

    disable() {
        if (this._startupHelperId) {
            GLib.source_remove(this._startupHelperId);
            this._startupHelperId = 0;
        }

        Main.wm.removeKeybinding('toggle-shortcut');

        this._stopInputHelper();

        if (this._capturedEventId && this._stage) {
            this._stage.disconnect(this._capturedEventId);
            this._capturedEventId = 0;
            this._stage = null;
        }

        if (this._settingsChangedId && this._settings) {
            this._settings.disconnect(this._settingsChangedId);
            this._settingsChangedId = 0;
        }

        if (this._touchpadChangedId && this._touchpadSettings) {
            this._touchpadSettings.disconnect(this._touchpadChangedId);
            this._touchpadChangedId = 0;
        }

        if (this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }

        if (this._animator) {
            this._animator.destroy();
            this._animator = null;
        }

        this._stageHeldButtons.clear();
        this._touchpadSettings = null;
        this._settings = null;
    }

    hasGlobalInput() {
        return this._globalInputActive;
    }

    _onSettingChanged(key) {
        if (key === 'enabled') {
            this._enabled = this._settings.get_boolean('enabled');
            if (!this._enabled) {
                this._stageHeldButtons.clear();
                this._animator?.cancelAnimation();
            }
            return;
        }

        if (key === 'touchpad-tap') {
            this._touchpadTapEnabled = this._settings.get_boolean('touchpad-tap');
            return;
        }

        if (['preset', 'squish-scale', 'stiffness', 'damping', 'rapid-click-smoothing', 'rapid-click-duration', 'movement-tilt', 'tilt-threshold', 'tilt-duration'].includes(key))
            this._animator?.syncSettings();
    }

    _onCapturedEvent(event) {
        // When global evdev capture is active, it handles all clicks identically
        // across both Shell UI and Wayland apps, avoiding double triggers.
        if (this._globalInputActive || !this._enabled)
            return Clutter.EVENT_PROPAGATE;

        const type = event.type();
        if (type === Clutter.EventType.BUTTON_PRESS) {
            const button = event.get_button();
            if (button === LEFT_MOUSE_BUTTON) {
                const wasEmpty = this._stageHeldButtons.size === 0;
                this._stageHeldButtons.add(button);
                if (wasEmpty)
                    this._animator?.onPress();
            }
        } else if (type === Clutter.EventType.BUTTON_RELEASE) {
            const button = event.get_button();
            if (this._stageHeldButtons.delete(button) && this._stageHeldButtons.size === 0)
                this._animator?.onRelease();
        }

        return Clutter.EVENT_PROPAGATE;
    }

    _startInputHelper() {
        if (this._helperProc)
            return;

        const helperPath = `${this.path}/src/inputHelper.py`;
        try {
            this._helperCancellable = new Gio.Cancellable();
            this._helperProc = Gio.Subprocess.new(
                ['python3', helperPath],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
            );
            this._helperStream = new Gio.DataInputStream({
                base_stream: this._helperProc.get_stdout_pipe(),
            });
            this._readNextHelperLine();
        } catch (e) {
            console.warn(`cursor-bounce: failed to start inputHelper: ${e.message}`);
            this._globalInputActive = false;
            this._indicator?.syncState();
        }
    }

    _readNextHelperLine() {
        if (!this._helperStream || !this._helperCancellable || this._helperCancellable.is_cancelled())
            return;

        this._helperStream.read_line_async(
            GLib.PRIORITY_HIGH,
            this._helperCancellable,
            (stream, res) => {
                let line;
                try {
                    const [bytes] = stream.read_line_finish_utf8(res);
                    line = bytes;
                } catch (e) {
                    if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                        this._globalInputActive = false;
                        this._indicator?.syncState();
                    }
                    return;
                }

                if (line === null) {
                    this._globalInputActive = false;
                    this._indicator?.syncState();
                    return;
                }

                this._handleHelperLine(line);
                this._readNextHelperLine();
            }
        );
    }

    _handleHelperLine(line) {
        const parts = line.trim().split(/\s+/);
        const cmd = parts[0];

        if (cmd === 'STATUS') {
            this._globalInputActive = parts[1] === 'ok';
            if (this._globalInputActive)
                this._stageHeldButtons.clear();
            this._indicator?.syncState();
            return;
        }

        if (!this._enabled)
            return;

        if (cmd === 'PRESS') {
            this._animator?.onPress();
        } else if (cmd === 'RELEASE') {
            this._animator?.onRelease();
        } else if (cmd === 'TAP') {
            if (this._touchpadTapEnabled && this._gnomeTapToClick)
                this._animator?.onTap();
        }
    }

    _stopInputHelper() {
        this._globalInputActive = false;

        if (this._helperCancellable) {
            this._helperCancellable.cancel();
            this._helperCancellable = null;
        }

        if (this._helperStream) {
            try {
                this._helperStream.close(null);
            } catch (_e) {
                // Ignore stream close errors during teardown.
            }
            this._helperStream = null;
        }

        if (this._helperProc) {
            try {
                this._helperProc.force_exit();
            } catch (_e) {
                // Ignore if process already exited.
            }
            this._helperProc = null;
        }
    }
}
