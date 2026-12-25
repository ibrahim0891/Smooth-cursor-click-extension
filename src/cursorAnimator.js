// SPDX-License-Identifier: GPL-2.0-or-later

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';

import { SpringSolver, getPresetById } from './springPhysics.js';

function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
}

/**
 * Clutter.Content implementation matching GNOME Shell's own MouseSpriteContent
 * so Cogl.Texture sprites from Meta.CursorTracker paint reliably with smooth
 * linear filtering on Wayland/Mutter 46-48.
 */
const CursorSpriteContent = GObject.registerClass({
    Implements: [Clutter.Content],
}, class CursorSpriteContent extends GObject.Object {
    _init() {
        super._init();
        this._texture = null;
        this._scale = 1.0;
    }

    vfunc_get_preferred_size() {
        if (!this._texture)
            return [false, 0, 0];

        return [
            true,
            this._texture.get_width() / this._scale,
            this._texture.get_height() / this._scale,
        ];
    }

    vfunc_paint_content(actor, node, _paintContext) {
        if (!this._texture)
            return;

        const textureNode = new Clutter.TextureNode(
            this._texture,
            null,
            Clutter.ScalingFilter.LINEAR,
            Clutter.ScalingFilter.LINEAR
        );
        textureNode.set_name('CursorBounceSprite');
        node.add_child(textureNode);

        const box = actor.get_content_box();
        textureNode.add_rectangle(box);
    }

    set texture(coglTexture) {
        if (this._texture === coglTexture)
            return;

        const oldTexture = this._texture;
        this._texture = coglTexture;
        this.invalidate();

        if (!oldTexture || !coglTexture ||
            oldTexture.get_width() !== coglTexture.get_width() ||
            oldTexture.get_height() !== coglTexture.get_height())
            this.invalidate_size();
    }

    get texture() {
        return this._texture;
    }

    set scale(scale) {
        if (this._scale === scale)
            return;

        this._scale = scale;
        this.invalidate_size();
    }

    get scale() {
        return this._scale;
    }
});

/**
 * Renders an on-demand GPU-composited copy of the live Meta.CursorTracker
 * sprite anchored at its hotspot, hiding the hardware cursor only during
 * click press/release spring animations.
 */
export class CursorAnimator {
    constructor(settings) {
        this._settings = settings;
        this._cursorTracker =
            global.backend?.get_cursor_tracker?.() ??
            Meta.CursorTracker.get_for_display?.(global.display) ??
            null;
        this._seat =
            global.backend?.get_default_seat?.() ??
            Clutter.get_default_backend?.()?.get_default_seat?.() ??
            null;

        this._solver = new SpringSolver();
        this._syncPhysicsFromSettings();

        this._spriteContent = new CursorSpriteContent();
        this._actor = new Clutter.Actor({
            reactive: false,
            visible: false,
            content: this._spriteContent,
        });
        global.stage.add_child(this._actor);

        this._timeline = Clutter.Timeline.new_for_actor(this._actor, 1000);
        this._timeline.set_repeat_count(-1);
        this._newFrameId = this._timeline.connect('new-frame', () => this._onFrame());

        this._animating = false;
        this._pointerHiddenByUs = false;
        this._unfocusInhibited = false;
        this._togglingVisibility = false;
        this._lastTickUs = 0;
        this._lastPointerX = null;
        this._hotX = 0;
        this._hotY = 0;
        this._currentSprite = null;
        this._watchdogId = 0;

        this._cursorChangedId = this._cursorTracker?.connect('cursor-changed', () => {
            if (this._animating)
                this._syncSprite(true);
        }) ?? 0;

        this._positionInvalidatedId = this._cursorTracker?.connect('position-invalidated', () => {
            if (this._animating)
                this._syncPosition();
        }) ?? 0;

        this._visibilityChangedId = this._cursorTracker?.connect('visibility-changed', () => {
            if (this._togglingVisibility || !this._animating || !this._pointerHiddenByUs)
                return;

            // Mutter automatically re-shows the hardware cursor on pointer motion/clicks.
            // Keep it hidden for the duration of the active bounce animation.
            if (this._cursorTracker.get_pointer_visible())
                this._forceHideHardwarePointer();
        }) ?? 0;
    }

    syncSettings() {
        this._syncPhysicsFromSettings();
    }

    _syncPhysicsFromSettings() {
        const presetId = this._settings.get_string('preset');
        const preset = getPresetById(presetId);
        const rapidClickSmoothing = this._settings.get_boolean('rapid-click-smoothing');
        const rapidClickDuration = this._settings.get_double('rapid-click-duration');
        const movementTilt = this._settings.get_boolean('movement-tilt');
        const tiltThreshold = this._settings.get_double('tilt-threshold');
        const tiltDuration = this._settings.get_double('tilt-duration');

        if (preset) {
            this._solver.configure({
                squishScale: preset.squishScale,
                stiffness: preset.stiffness,
                damping: preset.damping,
                popFactor: preset.popFactor,
                rapidClickSmoothing,
                rapidClickDuration,
                movementTilt,
                tiltThreshold,
                tiltDuration,
            });
        } else {
            this._solver.configure({
                squishScale: this._settings.get_double('squish-scale'),
                stiffness: this._settings.get_double('stiffness'),
                damping: this._settings.get_double('damping'),
                popFactor: null,
                rapidClickSmoothing,
                rapidClickDuration,
                movementTilt,
                tiltThreshold,
                tiltDuration,
            });
        }
    }

    onPress() {
        if (!this._cursorTracker)
            return;

        if (!this._beginAnimationIfNeeded())
            return;

        this._solver.press(GLib.get_monotonic_time() / 1000.0);
        this._resetWatchdog();
    }

    onRelease() {
        if (!this._animating)
            return;

        this._clearWatchdog();
        this._solver.release();
    }

    onTap() {
        if (!this._cursorTracker)
            return;

        if (!this._beginAnimationIfNeeded())
            return;

        this._solver.triggerTap(90);
        this._resetWatchdog();
    }

    _beginAnimationIfNeeded() {
        if (this._animating)
            return true;

        // Do not show or animate a cursor when it is already hidden (e.g. games/video).
        if (!this._cursorTracker.get_pointer_visible())
            return false;

        if (!this._syncSprite(true))
            return false;

        const [coords] = this._cursorTracker.get_pointer();
        this._lastPointerX = coords.x;
        this._actor.set_position(coords.x - this._hotX, coords.y - this._hotY);
        global.stage.set_child_above_sibling(this._actor, null);

        this._actor.set_scale(this._solver.scale, this._solver.scale);
        this._actor.set_rotation_angle(Clutter.RotateAxis.Z_AXIS, 0.0);
        this._actor.show();

        this._hideHardwarePointer();

        this._animating = true;
        this._lastTickUs = GLib.get_monotonic_time();
        this._timeline.start();
        return true;
    }

    _syncSprite(forceRefresh = false) {
        const sprite = this._cursorTracker?.get_sprite();
        if (!sprite)
            return false;

        const texW = sprite.get_width();
        const texH = sprite.get_height();
        if (texW <= 0 || texH <= 0)
            return false;

        const rawScale = this._cursorTracker.get_scale();
        const spriteScale = Number.isFinite(rawScale) && rawScale > 0 ? rawScale : 1.0;
        const logicalW = texW / spriteScale;
        const logicalH = texH / spriteScale;

        let [hotX, hotY] = this._cursorTracker.get_hot();
        // Guard in case an X11/XWayland cursor reports unscaled buffer coordinates.
        if (spriteScale > 1.0 && (hotX > logicalW || hotY > logicalH)) {
            hotX /= spriteScale;
            hotY /= spriteScale;
        }

        this._hotX = hotX;
        this._hotY = hotY;

        this._actor.set_size(logicalW, logicalH);
        this._actor.set_pivot_point(
            clamp(hotX / logicalW, 0.0, 1.0),
            clamp(hotY / logicalH, 0.0, 1.0)
        );

        this._spriteContent.scale = spriteScale;
        if (this._currentSprite !== sprite) {
            this._currentSprite = sprite;
            this._spriteContent.texture = sprite;
        } else if (forceRefresh) {
            this._spriteContent.invalidate();
        }

        return true;
    }

    _syncPosition() {
        if (!this._cursorTracker)
            return;

        const [coords] = this._cursorTracker.get_pointer();
        this._actor.set_position(coords.x - this._hotX, coords.y - this._hotY);
    }

    _onFrame() {
        if (!this._animating)
            return;

        const nowUs = GLib.get_monotonic_time();
        const dtMs = this._lastTickUs > 0 ? (nowUs - this._lastTickUs) / 1000.0 : 16.67;
        this._lastTickUs = nowUs;

        const [coords] = this._cursorTracker.get_pointer();
        if (this._lastPointerX !== null && dtMs > 0.1) {
            const dx = coords.x - this._lastPointerX;
            if (Math.abs(dx) > 0.01)
                this._solver.setHorizontalVelocity((dx * 1000.0) / dtMs);
        }
        this._lastPointerX = coords.x;

        const keepGoing = this._solver.step(dtMs);
        if (this._pointerHiddenByUs && this._cursorTracker?.get_pointer_visible())
            this._forceHideHardwarePointer();

        this._actor.set_position(coords.x - this._hotX, coords.y - this._hotY);
        this._actor.set_scale(this._solver.scale, this._solver.scale);
        this._actor.set_rotation_angle(Clutter.RotateAxis.Z_AXIS, this._solver.tiltDeg);

        if (!keepGoing)
            this.cancelAnimation();
    }

    _forceHideHardwarePointer() {
        if (!this._cursorTracker)
            return;

        this._togglingVisibility = true;
        try {
            this._cursorTracker.set_pointer_visible(false);
        } finally {
            this._togglingVisibility = false;
        }
    }

    _hideHardwarePointer() {
        if (!this._cursorTracker || this._pointerHiddenByUs)
            return;

        if (this._seat && !this._unfocusInhibited) {
            this._seat.inhibit_unfocus();
            this._unfocusInhibited = true;
        }

        this._pointerHiddenByUs = true;
        this._forceHideHardwarePointer();
    }

    _restoreHardwarePointer() {
        if (this._cursorTracker && this._pointerHiddenByUs) {
            this._togglingVisibility = true;
            try {
                this._cursorTracker.set_pointer_visible(true);
                this._pointerHiddenByUs = false;
            } finally {
                this._togglingVisibility = false;
            }
        }

        if (this._seat && this._unfocusInhibited) {
            this._seat.uninhibit_unfocus();
            this._unfocusInhibited = false;
        }
    }

    _resetWatchdog() {
        this._clearWatchdog();
        // Failsafe in case a release event is lost (e.g. device disconnect or suspend).
        this._watchdogId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 20, () => {
            this._watchdogId = 0;
            if (this._animating)
                this.onRelease();
            return GLib.SOURCE_REMOVE;
        });
    }

    _clearWatchdog() {
        if (this._watchdogId) {
            GLib.source_remove(this._watchdogId);
            this._watchdogId = 0;
        }
    }

    cancelAnimation() {
        this._clearWatchdog();
        this._timeline.stop();
        this._animating = false;
        this._lastTickUs = 0;
        this._lastPointerX = null;
        this._solver.reset();
        this._actor.set_scale(1.0, 1.0);
        this._actor.set_rotation_angle(Clutter.RotateAxis.Z_AXIS, 0.0);
        this._actor.hide();
        this._restoreHardwarePointer();
    }

    destroy() {
        this.cancelAnimation();

        if (this._newFrameId && this._timeline) {
            this._timeline.disconnect(this._newFrameId);
            this._newFrameId = 0;
        }

        if (this._cursorTracker) {
            if (this._cursorChangedId) {
                this._cursorTracker.disconnect(this._cursorChangedId);
                this._cursorChangedId = 0;
            }
            if (this._positionInvalidatedId) {
                this._cursorTracker.disconnect(this._positionInvalidatedId);
                this._positionInvalidatedId = 0;
            }
            if (this._visibilityChangedId) {
                this._cursorTracker.disconnect(this._visibilityChangedId);
                this._visibilityChangedId = 0;
            }
            this._cursorTracker = null;
        }

        if (this._actor) {
            this._actor.destroy();
            this._actor = null;
        }

        this._timeline = null;
        this._spriteContent = null;
        this._currentSprite = null;
        this._seat = null;
        this._settings = null;
    }
}
