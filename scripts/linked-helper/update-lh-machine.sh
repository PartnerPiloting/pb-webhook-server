#!/usr/bin/env bash
# Linked Helper machine - bring an EXISTING machine up to what a new build gets today.
#
# WHY (6 Oct 2026): improvements kept landing on new builds and on whichever machine they were
# proven on, and the rest of the fleet was updated by hand steps that were then lost (the 30 Sep
# "update an existing machine" script never reached the repo). Matthew Bulat's call showed the
# cost: no copy and paste, no "sign in here" help, and a Google sign-in that could not work.
#
# WHAT IT DOES (as root, on the machine, with the other scripts in this folder beside it):
#   1. The web page + lh-wake (lh-browser-access.sh, no token - the tunnel is left alone):
#      copy and paste, the banners, the Launcher brought back over the Linked Helper website,
#      and a page that reloads itself in any tab already open.
#   2. x11vnc -noprimary - copy and paste needs it (only selecting text must not count as a copy).
#   3. The current watchdog (lh-watchdog.py) - lh-browser-access.sh does not replace it.
#   4. Mozilla's Firefox instead of the Snap (lh-firefox.sh) - so "Sign in with Google" works.
#   5. The nightly backup and reboot that wait for a collect instead of cutting it short.
#   6. Campaign top-ups and settings.
#   7. No Shut Down from the desktop (lh-no-power.sh) - a client pressed it by mistake.
#
# The screen connection restarts, so anyone looking sees a few seconds of "Reconnecting".
# Linked Helper itself keeps running. NEVER run it while a client is on a call on that machine.
#
# From the laptop, use scripts/push-lh-machine-update.sh - it copies this folder over and runs it.
set -euo pipefail

[ "$(id -u)" = 0 ] || { echo "Run as root"; exit 1; }
SRC_DIR="$(cd "$(dirname "$0")" && pwd)"
LH_USER="${LH_USER:-lh}"

echo "== 1. web page + lh-wake =="
LH_USER="$LH_USER" bash "$SRC_DIR/lh-browser-access.sh"

echo "== 2. x11vnc -noprimary =="
UNIT=/etc/systemd/system/x11vnc.service
if grep -q -- "-noprimary" "$UNIT"; then
  echo "already set"
else
  cp -p "$UNIT" "$UNIT.before-update"
  sed -i '/^ExecStart=/ s/$/ -noprimary/' "$UNIT"
  systemctl daemon-reload
  systemctl restart x11vnc
  echo "set, x11vnc restarted"
fi

echo "== 3. watchdog =="
if cmp -s "$SRC_DIR/lh-watchdog.py" /usr/local/bin/lh-watchdog.py; then
  echo "already current"
else
  [ -f /usr/local/bin/lh-watchdog.py ] && cp -p /usr/local/bin/lh-watchdog.py /usr/local/bin/lh-watchdog.py.before-update
  install -m 755 "$SRC_DIR/lh-watchdog.py" /usr/local/bin/lh-watchdog.py
  echo "replaced (old copy: /usr/local/bin/lh-watchdog.py.before-update)"
fi
# The watchdog writes the account number it learns into the machine config.
if [ -f /etc/linked-helper-machine.conf ]; then
  chown root:"$LH_USER" /etc/linked-helper-machine.conf
  chmod 664 /etc/linked-helper-machine.conf
fi

echo "== 4. Firefox =="
LH_USER="$LH_USER" bash "$SRC_DIR/lh-firefox.sh"

echo "== 5. nightly backup + reboot (leave a collect alone) =="
# Only replace the backup where one is installed - a machine without Drive credentials has none.
[ -f /etc/cron.d/lh-nightly-backup ] && install -m 755 "$SRC_DIR/lh-nightly-backup.sh" /usr/local/bin/lh-nightly-backup.sh
install -m 755 "$SRC_DIR/lh-nightly-reboot.sh" /usr/local/bin/lh-nightly-reboot.sh
echo "0 3 * * * root /usr/local/bin/lh-nightly-reboot.sh" > /etc/cron.d/lh-nightly-reboot
echo "== 6. campaign top-ups (lh-topup.py + the clipboard agent that collects them, 5 Nov 2026) =="
# lh-topup.py imports lh-campaigns.py; Guy's own machine never had the builder installed, so both go on.
install -m 755 "$SRC_DIR/lh-campaigns.py" /usr/local/bin/lh-campaigns.py
install -m 755 "$SRC_DIR/lh-topup.py" /usr/local/bin/lh-topup.py
# Campaign message + working hours from Claude (7 Nov 2026) - run by the same clipboard agent.
install -m 755 "$SRC_DIR/lh-settings.py" /usr/local/bin/lh-settings.py
# Every campaign withdraws invitations unanswered after 30 days - checked each morning, so a
# campaign built, cloned or imported later is switched on too (Guy, 30 Nov 2026).
echo "45 6 * * * root /usr/local/bin/lh-settings.py ensure-withdraw >> /var/log/lh-ensure-withdraw.log 2>&1" > /etc/cron.d/lh-ensure-withdraw
# Guy's own machine (the first build, 1 Sep 2026) predates the clipboard agent and never had the
# service - the top-ups ride on that agent, so a machine without the unit gets it here.
if [ ! -f /etc/systemd/system/lh-clipboard.service ]; then
  sed "s/^User=lh$/User=$LH_USER/" "$SRC_DIR/lh-clipboard.service" > /etc/systemd/system/lh-clipboard.service
  systemctl daemon-reload
  systemctl enable lh-clipboard.service >/dev/null 2>&1
  echo "clipboard agent service created (this machine never had one)"
fi
if cmp -s "$SRC_DIR/lh-clipboard.py" /usr/local/bin/lh-clipboard.py && systemctl is-active --quiet lh-clipboard.service; then
  echo "clipboard agent already current"
else
  [ -f /usr/local/bin/lh-clipboard.py ] && cp -p /usr/local/bin/lh-clipboard.py /usr/local/bin/lh-clipboard.py.before-update
  install -m 755 "$SRC_DIR/lh-clipboard.py" /usr/local/bin/lh-clipboard.py
  systemctl restart lh-clipboard.service && echo "clipboard agent replaced and restarted"
fi
python3 -c "import websockets" 2>/dev/null || apt-get install -y -qq python3-websockets >/dev/null
echo "installed"

echo "== 7. the desktop cannot switch the machine off (David Gould, 7 Dec 2026) =="
LH_USER="$LH_USER" bash "$SRC_DIR/lh-no-power.sh"

echo
echo "DONE - $(hostname): page $(grep -o "PAGE_VERSION = '[0-9][^']*'" /usr/local/share/lh-browser/index.html | head -1)"
