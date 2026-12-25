// SPDX-License-Identifier: GPL-2.0-or-later

import Gio from 'gi://Gio';
import GObject from 'gi://GObject';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import { QuickMenuToggle, SystemIndicator } from 'resource:///org/gnome/shell/ui/quickSettings.js';

import { PRESETS } from './springPhysics.js';

const ICON_NAME = 'input-mouse-symbolic';

const CursorBounceToggle = GObject.registerClass(
class CursorBounceToggle extends QuickMenuToggle {
    _init(extension) {
        super._init({
            title: 'Cursor Bounce',
            iconName: ICON_NAME,
            toggleMode: true,
        });

        this._extension = extension;
        this._settings = extension.getSettings();

        this._settings.bind('enabled', this, 'checked', Gio.SettingsBindFlags.DEFAULT);

        this.menu.setHeader(ICON_NAME, 'Cursor Bounce', 'Click spring preset');

        this._presetItems = new Map();
        for (const preset of PRESETS) {
            const item = new PopupMenu.PopupMenuItem(preset.label);
            item.connect('activate', () => {
                this._settings.set_string('preset', preset.id);
                this._settings.set_double('squish-scale', preset.squishScale);
                this._settings.set_double('stiffness', preset.stiffness);
                this._settings.set_double('damping', preset.damping);
            });
            this.menu.addMenuItem(item);
            this._presetItems.set(preset.id, item);
        }

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._statusItem = new PopupMenu.PopupMenuItem('Global Input: Checking...', {
            reactive: false,
        });
        this.menu.addMenuItem(this._statusItem);

        this._prefsItem = this.menu.addAction('Preferences', () => {
            this._extension.openPreferences();
        });
        this._prefsItem.visible = Main.sessionMode.allowSettings;

        this._presetChangedId = this._settings.connect('changed::preset', () => {
            this.syncState();
        });

        this.connect('destroy', () => this._onDestroy());
        this.syncState();
    }

    syncState() {
        if (!this._settings || !this._extension)
            return;

        const activePreset = this._settings.get_string('preset');
        const presetObj = PRESETS.find(p => p.id === activePreset);
        this.subtitle = presetObj ? presetObj.label : 'Custom';

        for (const [id, item] of this._presetItems.entries()) {
            item.setOrnament(
                id === activePreset ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE
            );
        }

        const hasGlobal = this._extension.hasGlobalInput();
        this._statusItem.label.text = hasGlobal
            ? 'Global Input: Active (All Apps)'
            : 'Global Input: Shell Only (Setup in Prefs)';
    }

    _onDestroy() {
        if (this._presetChangedId && this._settings) {
            this._settings.disconnect(this._presetChangedId);
            this._presetChangedId = 0;
        }
        this._presetItems.clear();
        this._settings = null;
        this._extension = null;
    }
});

export const CursorBounceIndicator = GObject.registerClass(
class CursorBounceIndicator extends SystemIndicator {
    _init(extension) {
        super._init();
        // Intentionally omit this._addIndicator() so no top-bar icon is added.
        this._toggle = new CursorBounceToggle(extension);
        this._toggle.connect('destroy', () => {
            this._toggle = null;
        });
        this.quickSettingsItems.push(this._toggle);
        this.connect('destroy', () => {
            const toggle = this._toggle;
            this._toggle = null;
            this.quickSettingsItems = [];
            toggle?.destroy();
        });
    }

    syncState() {
        this._toggle?.syncState();
    }
});
