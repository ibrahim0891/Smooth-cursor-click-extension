#!/usr/bin/env bash
set -euo pipefail

RULE_PATH="/etc/udev/rules.d/70-cursor-bounce.rules"

cat > "$RULE_PATH" <<'EOF'
# Allow the active local desktop session user (uaccess) to read mouse/touchpad
# click events for the Cursor Bounce GNOME extension.
SUBSYSTEM=="input", KERNEL=="event[0-9]*", ENV{ID_INPUT_MOUSE}=="1", TAG+="uaccess"
SUBSYSTEM=="input", KERNEL=="event[0-9]*", ENV{ID_INPUT_TOUCHPAD}=="1", TAG+="uaccess"
EOF

chmod 0644 "$RULE_PATH"
udevadm control --reload-rules
udevadm trigger --subsystem-match=input --action=change
echo "Cursor Bounce uaccess udev rule installed and triggered."
