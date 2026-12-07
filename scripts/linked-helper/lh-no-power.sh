#!/usr/bin/env bash
# Linked Helper machine - the client's desktop can no longer switch the machine off.
#
# WHY (Guy, 7 Dec 2026): David Gould went to minimise the desktop on Saturday 5 Dec, pressed the
# power button at the top right of the screen instead (it sits right where "minimise" is on a
# Windows or Mac window), and chose Shut Down. The machine went dark for 41 hours - nothing on
# the machine can turn it back on, his link showed "Error 1033", and it took OVH's panel (Reboot
# my VPS) to start it again. A client should never be able to do that from inside.
#
# WHAT IT DOES (as root, idempotent - run it as often as you like):
#   1. polkit refuses power-off, reboot, halt, suspend and hibernate to the desktop user. The hard
#      block: the menu, a keyboard shortcut and a terminal "poweroff" all get "not allowed". Root
#      is untouched, so the 03:00 nightly reboot (cron, as root) and our own maintenance still work.
#   2. XFCE kiosk mode takes Shut Down and Restart off the log-out dialog.
#   3. The power button comes off the top panel (lh-panel-tidy.sh, run at every desktop login and
#      once now if the desktop is up).
#   4. "Log Out" comes off the Applications menu. Logging out would not switch the machine off,
#      but it would stop Linked Helper until the 03:00 reboot logs it back in.
#
# Turning the machine off on purpose is done from the supplier's panel, or as root over ssh.
set -euo pipefail

[ "$(id -u)" = 0 ] || { echo "Run as root"; exit 1; }
SRC_DIR="$(cd "$(dirname "$0")" && pwd)"
LH_USER="${LH_USER:-lh}"
LH_HOME="$(getent passwd "$LH_USER" | cut -d: -f6)"
[ -n "$LH_HOME" ] || { echo "no user $LH_USER"; exit 1; }

echo "-- polkit: no power actions for $LH_USER"
install -d -m 755 /etc/polkit-1/rules.d
cat > /etc/polkit-1/rules.d/49-lh-no-power.rules <<EOF
// Linked Helper machine (lh-no-power.sh, 7 Dec 2026): the desktop user cannot switch this
// machine off, restart it or put it to sleep. Root can - the nightly reboot runs as root.
polkit.addRule(function (action, subject) {
  if (subject.user == "$LH_USER" &&
      /^org\.freedesktop\.login1\.(power-off|reboot|halt|suspend|hibernate|hybrid-sleep|suspend-then-hibernate|set-reboot)/.test(action.id)) {
    return polkit.Result.NO;
  }
});
EOF
chmod 644 /etc/polkit-1/rules.d/49-lh-no-power.rules

echo "-- XFCE kiosk: no Shut Down / Restart in the log-out dialog"
install -d -m 755 /etc/xdg/xfce4/kiosk
KIOSK=/etc/xdg/xfce4/kiosk/kioskrc
touch "$KIOSK"
python3 - "$KIOSK" <<'PY'
import re, sys
path = sys.argv[1]
text = open(path).read()
section = re.search(r'(?ms)^\[xfce4-session\]\n(.*?)(?=^\[|\Z)', text)
if section is None:
    text = text.rstrip('\n') + ('\n\n' if text.strip() else '') + '[xfce4-session]\nShutdown=NONE\n'
elif re.search(r'(?m)^Shutdown=', section.group(1)):
    body = re.sub(r'(?m)^Shutdown=.*$', 'Shutdown=NONE', section.group(1))
    text = text[:section.start(1)] + body + text[section.end(1):]
else:
    text = text[:section.start(1)] + 'Shutdown=NONE\n' + text[section.start(1):]
open(path, 'w').write(text)
PY
chmod 644 "$KIOSK"

echo "-- Applications menu: no Log Out"
install -d -m 755 /usr/local/share/applications
if [ -f /usr/share/applications/xfce4-session-logout.desktop ]; then
  # Same file name earlier on the data path wins; NoDisplay hides it from every menu.
  sed -e '/^NoDisplay=/d' -e '/^\[Desktop Entry\]/a NoDisplay=true' \
    /usr/share/applications/xfce4-session-logout.desktop \
    > /usr/local/share/applications/xfce4-session-logout.desktop
  chmod 644 /usr/local/share/applications/xfce4-session-logout.desktop
fi

echo "-- top panel: no power button (at every login, and now)"
install -m 755 "$SRC_DIR/lh-panel-tidy.sh" /usr/local/bin/lh-panel-tidy.sh
install -o "$LH_USER" -g "$LH_USER" -m 755 -d "$LH_HOME/.config"
install -o "$LH_USER" -g "$LH_USER" -d "$LH_HOME/.config/autostart"
cat > "$LH_HOME/.config/autostart/lh-panel-tidy.desktop" <<'EOF'
[Desktop Entry]
Type=Application
Name=Linked Helper machine - tidy the panel
Exec=/usr/local/bin/lh-panel-tidy.sh
NoDisplay=true
X-GNOME-Autostart-enabled=true
EOF
chown "$LH_USER:$LH_USER" "$LH_HOME/.config/autostart/lh-panel-tidy.desktop"

LH_UID="$(id -u "$LH_USER")"
if [ -S "/run/user/$LH_UID/bus" ] && [ -S /tmp/.X11-unix/X0 ]; then
  sudo -u "$LH_USER" env DISPLAY=:0 XDG_RUNTIME_DIR="/run/user/$LH_UID" \
    DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$LH_UID/bus" \
    /usr/local/bin/lh-panel-tidy.sh --now || echo "panel tidy failed - it runs again at the next login"
else
  echo "desktop not up - the panel is tidied at the next login"
fi
echo "lh-no-power: done"
