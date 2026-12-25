#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
"""Lightweight, dependency-free Linux evdev mouse & touchpad click reader for Wayland."""

import fcntl
import glob
import os
import select
import signal
import struct
import sys
import time

EV_SYN = 0x00
EV_KEY = 0x01
EV_ABS = 0x03

ABS_MT_POSITION_X = 0x35
ABS_MT_POSITION_Y = 0x36
ABS_X = 0x00
ABS_Y = 0x01

BTN_LEFT = 0x110
BTN_RIGHT = 0x111
BTN_MIDDLE = 0x112
BTN_TOUCH = 0x14A
BTN_TOOL_FINGER = 0x145
BTN_TOOL_DOUBLETAP = 0x14D
BTN_TOOL_TRIPLETAP = 0x14E

BUTTON_CODES = {BTN_LEFT, BTN_RIGHT, BTN_MIDDLE}
EVENT_STRUCT = struct.Struct('llHHi')
EVENT_SIZE = EVENT_STRUCT.size

MAX_TAP_DURATION_S = 0.20
RESCAN_INTERVAL_S = 3.0


def _eviocgabs(abs_code):
    return (2 << 30) | (24 << 16) | (ord('E') << 8) | (0x40 + abs_code)


def _parse_hex_bitmask(hex_str):
    words = [int(w, 16) for w in hex_str.strip().split() if w]
    mask = 0
    word_bits = 64 if sys.maxsize > 2**32 else 32
    for w in words:
        mask = (mask << word_bits) | w
    return mask


def _has_bit(mask, bit):
    return bool((mask >> bit) & 1)


def _read_sysfs(path):
    try:
        with open(path, 'r', encoding='utf-8') as f:
            return f.read().strip()
    except OSError:
        return ''


def _is_pointer_device(event_name):
    cap_base = f'/sys/class/input/{event_name}/device/capabilities'
    ev_mask = _parse_hex_bitmask(_read_sysfs(f'{cap_base}/ev'))
    if not _has_bit(ev_mask, EV_KEY):
        return False, False

    key_mask = _parse_hex_bitmask(_read_sysfs(f'{cap_base}/key'))
    has_mouse_buttons = any(_has_bit(key_mask, code) for code in BUTTON_CODES)
    is_touchpad = _has_bit(key_mask, BTN_TOUCH) and _has_bit(key_mask, BTN_TOOL_FINGER)
    return (has_mouse_buttons or is_touchpad), is_touchpad


def _read_abs_range(fd, abs_code):
    try:
        buf = bytearray(24)
        fcntl.ioctl(fd, _eviocgabs(abs_code), buf)
        _val, minimum, maximum, _fuzz, _flat, _res = struct.unpack('6i', buf)
        span = maximum - minimum
        return span if span > 0 else 1000
    except OSError:
        return 1000


class DeviceState:
    def __init__(self, fd, path, is_touchpad):
        self.fd = fd
        self.path = path
        self.is_touchpad = is_touchpad
        self.held_buttons = set()

        # Touchpad tap-to-click tracking
        self.touch_active = False
        self.touch_start_time = 0.0
        self.touch_physical_click = False
        self.touch_multi_finger = False
        self.touch_start_x = None
        self.touch_start_y = None
        self.touch_x = None
        self.touch_y = None
        self.max_move_ratio = 0.0

        if is_touchpad:
            self.span_x = _read_abs_range(fd, ABS_MT_POSITION_X)
            if self.span_x == 1000:
                self.span_x = _read_abs_range(fd, ABS_X)
            self.span_y = _read_abs_range(fd, ABS_MT_POSITION_Y)
            if self.span_y == 1000:
                self.span_y = _read_abs_range(fd, ABS_Y)
        else:
            self.span_x = 1000
            self.span_y = 1000


def emit(line):
    sys.stdout.write(line + '\n')
    sys.stdout.flush()


class GlobalClickReader:
    def __init__(self):
        self.devices = {}  # fd -> DeviceState
        self.running = True
        self.any_permission_denied = False
        self.last_status = None
        self.global_held_count = 0

    def scan_devices(self):
        existing_paths = {d.path for d in self.devices.values()}
        denied = False

        for path in sorted(glob.glob('/dev/input/event*')):
            if path in existing_paths:
                continue
            event_name = os.path.basename(path)
            is_pointer, is_touchpad = _is_pointer_device(event_name)
            if not is_pointer:
                continue

            try:
                fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
                self.devices[fd] = DeviceState(fd, path, is_touchpad)
            except PermissionError:
                denied = True
            except OSError:
                continue

        self.any_permission_denied = denied
        status = 'ok' if self.devices else ('no-permission' if denied else 'no-devices')
        if status != self.last_status:
            self.last_status = status
            emit(f'STATUS {status}')

    def close_device(self, fd):
        dev = self.devices.pop(fd, None)
        if dev is None:
            return
        if dev.held_buttons:
            self.global_held_count = max(0, self.global_held_count - len(dev.held_buttons))
            if self.global_held_count == 0:
                emit('RELEASE')
        try:
            os.close(fd)
        except OSError:
            pass

    def close_all(self):
        for fd in list(self.devices.keys()):
            self.close_device(fd)

    def _handle_button_event(self, dev, code, value):
        if value == 1:
            if dev.is_touchpad:
                dev.touch_physical_click = True
            if code != BTN_LEFT:
                return
            if code not in dev.held_buttons:
                dev.held_buttons.add(code)
                prev_count = self.global_held_count
                self.global_held_count += 1
                if prev_count == 0:
                    emit('PRESS')
        elif value == 0:
            if code != BTN_LEFT:
                return
            if code in dev.held_buttons:
                dev.held_buttons.discard(code)
                self.global_held_count = max(0, self.global_held_count - 1)
                if self.global_held_count == 0:
                    emit('RELEASE')

    def _handle_touchpad_event(self, dev, ev_type, code, value):
        now = time.monotonic()
        if ev_type == EV_KEY:
            if code == BTN_TOUCH:
                if value == 1:
                    dev.touch_active = True
                    dev.touch_start_time = now
                    dev.touch_physical_click = bool(dev.held_buttons)
                    dev.touch_multi_finger = False
                    dev.touch_start_x = None
                    dev.touch_start_y = None
                    dev.touch_x = None
                    dev.touch_y = None
                    dev.max_move_ratio = 0.0
                elif value == 0 and dev.touch_active:
                    duration = now - dev.touch_start_time
                    is_tap = (
                        not dev.touch_physical_click
                        and duration <= MAX_TAP_DURATION_S
                        and dev.max_move_ratio <= 0.035
                        and self.global_held_count == 0
                    )
                    dev.touch_active = False
                    if is_tap:
                        emit('TAP')
            elif code in (BTN_TOOL_DOUBLETAP, BTN_TOOL_TRIPLETAP) and value == 1:
                dev.touch_multi_finger = True
        elif ev_type == EV_ABS and dev.touch_active:
            if code in (ABS_MT_POSITION_X, ABS_X):
                if dev.touch_start_x is None:
                    dev.touch_start_x = value
                dev.touch_x = value
                ratio = abs(value - dev.touch_start_x) / dev.span_x
                if ratio > dev.max_move_ratio:
                    dev.max_move_ratio = ratio
            elif code in (ABS_MT_POSITION_Y, ABS_Y):
                if dev.touch_start_y is None:
                    dev.touch_start_y = value
                dev.touch_y = value
                ratio = abs(value - dev.touch_start_y) / dev.span_y
                if ratio > dev.max_move_ratio:
                    dev.max_move_ratio = ratio

    def process_fd(self, fd):
        dev = self.devices.get(fd)
        if dev is None:
            return
        try:
            data = os.read(fd, EVENT_SIZE * 64)
        except BlockingIOError:
            return
        except OSError:
            self.close_device(fd)
            return

        if not data:
            self.close_device(fd)
            return

        count = len(data) // EVENT_SIZE
        for i in range(count):
            offset = i * EVENT_SIZE
            _sec, _usec, ev_type, code, value = EVENT_STRUCT.unpack_from(data, offset)
            if ev_type == EV_KEY and code in BUTTON_CODES:
                self._handle_button_event(dev, code, value)
            elif dev.is_touchpad and ev_type in (EV_KEY, EV_ABS):
                self._handle_touchpad_event(dev, ev_type, code, value)

    def run(self):
        self.scan_devices()
        last_scan = time.monotonic()

        while self.running:
            fds = list(self.devices.keys())
            timeout = RESCAN_INTERVAL_S if fds else 2.0
            try:
                readable, _, _ = select.select(fds, [], [], timeout)
            except (InterruptedError, ValueError):
                readable = []

            for fd in readable:
                self.process_fd(fd)

            now = time.monotonic()
            if now - last_scan >= RESCAN_INTERVAL_S:
                self.scan_devices()
                last_scan = now

        self.close_all()


def main():
    reader = GlobalClickReader()

    def stop(_signum, _frame):
        reader.running = False

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)

    try:
        reader.run()
    except BrokenPipeError:
        pass


if __name__ == '__main__':
    main()
