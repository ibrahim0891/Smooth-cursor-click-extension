// SPDX-License-Identifier: GPL-2.0-or-later

export const PRESETS = [
    {
        id: 'subtle',
        label: 'Subtle',
        squishScale: 0.86,
        stiffness: 360,
        damping: 22,
        popFactor: 0.65,
    },
    {
        id: 'screen-studio',
        label: 'Screen Studio',
        squishScale: 0.75,
        stiffness: 380,
        damping: 19,
        popFactor: 1.38,
    },
    {
        id: 'snappy',
        label: 'Snappy',
        squishScale: 0.72,
        stiffness: 580,
        damping: 22,
        popFactor: 1.05,
    },
    {
        id: 'playful',
        label: 'Playful',
        squishScale: 0.66,
        stiffness: 320,
        damping: 13,
        popFactor: 0.95,
    },
];

export function getPresetById(id) {
    return PRESETS.find(preset => preset.id === id) ?? null;
}

function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
}

const MAX_TILT_DEG = 10.0;

/**
 * Damped harmonic spring solver for cursor press/release bounce animation
 * and subtle horizontal velocity tilt. Uses sub-stepped semi-implicit Euler
 * integration so behavior is frame-rate independent across 60Hz, 120Hz, and
 * variable refresh displays.
 */
export class SpringSolver {
    constructor(config = {}) {
        this.scale = 1.0;
        this.velocity = 0.0;
        this.pressed = false;
        this.tiltDeg = 0.0;
        this.tiltVelocity = 0.0;
        this._targetTiltDeg = 0.0;
        this._autoReleaseMs = 0;
        this._minHoldRemainingMs = 0;
        this._pendingRelease = false;
        this._lastPressMs = -Infinity;
        this._rapidClickSmoothing = true;
        this._rapidClickDuration = 125.0;
        this._movementTilt = true;
        this._tiltThreshold = 120.0;
        this._tiltDuration = 220.0;

        this.configure(config);
    }

    configure({
        squishScale = 0.75,
        stiffness = 380,
        damping = 19,
        popFactor = null,
        rapidClickSmoothing = true,
        rapidClickDuration = 125.0,
        movementTilt = true,
        tiltThreshold = 120.0,
        tiltDuration = 220.0,
    } = {}) {
        this.squishScale = clamp(squishScale, 0.45, 0.95);
        this.stiffness = clamp(stiffness, 150, 1200);
        this.damping = clamp(damping, 8, 60);
        this._rapidClickSmoothing = Boolean(rapidClickSmoothing);
        this._rapidClickDuration = clamp(rapidClickDuration, 40.0, 300.0);
        this._movementTilt = Boolean(movementTilt);
        this._tiltThreshold = clamp(tiltThreshold, 0.0, 1200.0);
        this._tiltDuration = clamp(tiltDuration, 80.0, 600.0);
        if (!this._movementTilt) {
            this.tiltDeg = 0.0;
            this.tiltVelocity = 0.0;
            this._targetTiltDeg = 0.0;
        }

        if (typeof popFactor === 'number' && Number.isFinite(popFactor)) {
            this.popFactor = clamp(popFactor, 0.3, 1.8);
        } else {
            const dampingRatio = this.damping / (2.0 * Math.sqrt(this.stiffness));
            this.popFactor = clamp(1.65 - dampingRatio * 0.75, 0.4, 1.7);
        }
    }

    setHorizontalVelocity(pxPerSec) {
        if (!this._movementTilt || !Number.isFinite(pxPerSec)) {
            this._targetTiltDeg = 0.0;
            return;
        }

        const speed = Math.abs(pxPerSec);
        if (speed <= this._tiltThreshold) {
            this._targetTiltDeg = 0.0;
            return;
        }

        const effective = Math.sign(pxPerSec) * (speed - this._tiltThreshold);
        this._targetTiltDeg = clamp(effective * 0.012, -MAX_TILT_DEG, MAX_TILT_DEG);
    }

    press(nowMs = Date.now()) {
        const debounceMs = Math.min(this._rapidClickDuration, 140.0);
        if (
            this._rapidClickSmoothing &&
            this.isActive() &&
            nowMs - this._lastPressMs < debounceMs
        )
            return false;

        this._lastPressMs = nowMs;
        this.pressed = true;
        this._autoReleaseMs = 0;
        this._pendingRelease = false;
        this._minHoldRemainingMs = this._rapidClickSmoothing ? this._rapidClickDuration : 0;
        return true;
    }

    release() {
        if (this._rapidClickSmoothing && this.pressed && this._minHoldRemainingMs > 0) {
            this._pendingRelease = true;
            return;
        }

        this._executeRelease();
    }

    _executeRelease() {
        if (!this.pressed && Math.abs(this.scale - 1.0) < 0.002)
            return;

        this.pressed = false;
        this._autoReleaseMs = 0;
        this._minHoldRemainingMs = 0;
        this._pendingRelease = false;

        // Add outward spring impulse proportional to compression depth for a
        // crisp Screen Studio-like overshoot pop on release.
        const compression = Math.max(0.0, 1.0 - this.scale);
        const impulse = this.popFactor * compression * Math.sqrt(this.stiffness);
        this.velocity = Math.max(this.velocity, 0.0) + impulse;
    }

    triggerTap(holdMs = 90) {
        this.pressed = true;
        this._autoReleaseMs = holdMs;
        this._minHoldRemainingMs = 0;
        this._pendingRelease = false;
        // Nudge velocity downward so even a very short tap reaches a visible squish.
        const targetDelta = this.squishScale - this.scale;
        this.velocity = Math.min(this.velocity, targetDelta * 10.0);
    }

    reset() {
        this.scale = 1.0;
        this.velocity = 0.0;
        this.pressed = false;
        this.tiltDeg = 0.0;
        this.tiltVelocity = 0.0;
        this._targetTiltDeg = 0.0;
        this._autoReleaseMs = 0;
        this._minHoldRemainingMs = 0;
        this._pendingRelease = false;
    }

    isActive() {
        return (
            this.pressed ||
            this._autoReleaseMs > 0 ||
            this._pendingRelease ||
            Math.abs(this.scale - 1.0) > 0.0015 ||
            Math.abs(this.velocity) > 0.015 ||
            (this._movementTilt && (Math.abs(this.tiltDeg) > 0.08 || Math.abs(this.tiltVelocity) > 0.25))
        );
    }

    /**
     * Advance simulation by dtMs milliseconds.
     * @returns {boolean} True while animation should continue ticking.
     */
    step(dtMs) {
        const clampedDtMs = clamp(dtMs, 0.5, 50.0);

        if (this._minHoldRemainingMs > 0) {
            this._minHoldRemainingMs = Math.max(0, this._minHoldRemainingMs - clampedDtMs);
            if (this._minHoldRemainingMs === 0 && this._pendingRelease)
                this._executeRelease();
        }

        if (this._autoReleaseMs > 0) {
            this._autoReleaseMs -= clampedDtMs;
            if (this._autoReleaseMs <= 0)
                this._executeRelease();
        }

        const totalSec = clampedDtMs / 1000.0;
        const maxSubStep = 0.004;
        const steps = Math.max(1, Math.ceil(totalSec / maxSubStep));
        const h = totalSec / steps;

        const target = this.pressed ? this.squishScale : 1.0;
        // Relaxed press eases down smoothly so quick clicks don't flash.
        const k = this.pressed
            ? (this._rapidClickSmoothing ? Math.max(420.0, this.stiffness * 1.15) : Math.max(950.0, this.stiffness * 2.2))
            : this.stiffness;
        const c = this.pressed ? 2.0 * Math.sqrt(k) * 0.92 : this.damping;

        const tiltSec = this._tiltDuration / 1000.0;
        const tiltOmega = 4.5 / tiltSec;
        const tiltK = tiltOmega * tiltOmega;
        const tiltC = 2.0 * 0.82 * tiltOmega;

        for (let i = 0; i < steps; i++) {
            const accel = k * (target - this.scale) - c * this.velocity;
            this.velocity += accel * h;
            this.scale += this.velocity * h;

            if (this._movementTilt) {
                const tiltAccel = tiltK * (this._targetTiltDeg - this.tiltDeg) - tiltC * this.tiltVelocity;
                this.tiltVelocity += tiltAccel * h;
                this.tiltDeg += this.tiltVelocity * h;
            }
        }

        this.scale = clamp(this.scale, 0.35, 1.45);
        this.tiltDeg = this._movementTilt ? clamp(this.tiltDeg, -MAX_TILT_DEG, MAX_TILT_DEG) : 0.0;
        // Decay target tilt smoothly toward 0 based on configured tilt duration.
        this._targetTiltDeg *= Math.exp(-totalSec * (1.8 / tiltSec));

        const scaleSettled =
            !this.pressed &&
            !this._pendingRelease &&
            Math.abs(this.scale - 1.0) <= 0.0015 &&
            Math.abs(this.velocity) <= 0.015;
        const tiltSettled =
            !this._movementTilt ||
            (Math.abs(this.tiltDeg) <= 0.08 && Math.abs(this.tiltVelocity) <= 0.25);

        if (scaleSettled && tiltSettled) {
            this.scale = 1.0;
            this.velocity = 0.0;
            this.tiltDeg = 0.0;
            this.tiltVelocity = 0.0;
            this._targetTiltDeg = 0.0;
            return false;
        }

        return true;
    }
}
