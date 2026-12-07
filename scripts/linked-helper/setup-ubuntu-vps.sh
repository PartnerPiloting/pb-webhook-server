#!/usr/bin/env bash
# Linked Helper VPS - one-command setup for a fresh Ubuntu server.
#
# Method status: CURRENT since 10 Sep 2026 - this is THE way a client's Linked Helper machine is
# built, for every client. Supersedes the Windows laptop method of August 2026 (retired; kept at
# the end of docs/linked-helper-machine-setup.md for the record only).
#
# Turns a bare Ubuntu VPS (22.04 to 26.04 LTS, x64 - a Binary Lane 2 vCPU / 4 GB / 60 GB plan
# in the client's own account) into a self-healing Linked Helper machine:
#   - GNOME desktop on the console X session, with auto-login (survives reboots unattended)
#     GNOME because LH's requirements page says "Gnome GUI is mandatory" on Linux
#     (KDE/LXDE/XFCE "not officially supported"). Wayland is disabled - x11vnc and
#     xdotool need plain X11.
#   - Headless X via the dummy video driver (a VPS has no monitor)
#   - x11vnc mirroring the ONE console screen + xRDP bridged to it, so every remote login
#     (client's built-in RDP app, Guy's Splashtop) sees the SAME screen LH is running on.
#     Never a fresh-session-per-login - that shows an empty desktop and causes
#     "where's my Linked Helper?" panic.
#   - Linked Helper installed from their official .deb
#   - LH autostarts on login with --start-account-id=<id>
#   - Watchdog every 5 min (lh-watchdog.py): if LH is down, start it; if the campaigns
#     runner is off, press "Start campaigns runner" via LH's own DevTools channel;
#     optionally report status to the server.
#   - Nightly reboot at 03:00 local time (the maintenance window)
#   - The standard campaigns built from recipes (lh-campaigns.py + lh-build-campaigns.sh),
#     run once by hand AFTER the LinkedIn login - it needs the account row to exist
#
# Status: PROVEN. First build 1 Sep 2026 (Guy's own machine); first client build 9 Sep (Julian
# Davis, Binary Lane); five machines running it by 19 Sep with the nightly backup and the daily
# backup watcher on all of them. See docs/linked-helper-machine-setup.md (the VPS method, at the
# top).
#
# Usage (as root on a fresh VPS):
#   LH_ACCOUNT_ID=16045 CLIENT_ID=Guy-Wilson TZ_NAME=Australia/Brisbane \
#   VNC_PASSWORD='choose-one' bash setup-ubuntu-vps.sh
#
# REPORT_URL + REPORT_SECRET make the machine write its own health onto the client's record
# (the watchdog posts JSON every 5 minutes) - the script warns loudly when they are empty, because
# a machine that never reports in is the one nobody notices dying. The nightly backup is installed
# by this script; its Drive credentials go on afterwards with lh-rclone-credentials.sh.

set -euo pipefail

LH_ACCOUNT_ID="${LH_ACCOUNT_ID:?Set LH_ACCOUNT_ID (Linked Helper account id, e.g. 16045)}"
CLIENT_ID="${CLIENT_ID:?Set CLIENT_ID (e.g. Guy-Wilson - used in status reports)}"
TZ_NAME="${TZ_NAME:-Australia/Brisbane}"
VNC_PASSWORD="${VNC_PASSWORD:?Set VNC_PASSWORD (used for RDP/VNC access to the screen)}"
REPORT_URL="${REPORT_URL:-}"
REPORT_SECRET="${REPORT_SECRET:-}"
LH_USER="${LH_USER:-lh}"
TS_AUTHKEY="${TS_AUTHKEY:-}"          # optional: Tailscale auth key (tskey-auth-...)
TS_HOSTNAME="${TS_HOSTNAME:-lh-$CLIENT_ID}"
LH_DEB_URL="https://do0ca1hx6twig.cloudfront.net/linked-helper/444657160c922f6b8048468fef840020/latest/linux/x64/linked-helper.deb"

[ "$(id -u)" = 0 ] || { echo "Run as root"; exit 1; }
# 26 added 19 Sep 2026: Binary Lane ships 26.04 LTS now, Sam Noble's and Rick Wong's
# machines run it, and a full backup cycle was proven on 26.04 that day. Without it
# every current build printed a warning that was simply out of date - and a warning
# that is routinely wrong is one people stop reading.
. /etc/os-release; case "${VERSION_ID%%.*}" in 18|20|22|24|26) ;; *) echo "WARNING: untested on Ubuntu $VERSION_ID";; esac

echo "== timezone =="
timedatectl set-timezone "$TZ_NAME"

# OVH (first client build, David Gould, 5 Dec 2026). Binary Lane puts our key on root and the
# client types the name linkedhelper at purchase; OVH does neither. Its reinstall puts the key on
# user `ubuntu` only (this script then runs under sudo), and names the machine vps-xxxxxxxx - and
# its cloud-init puts that name back on every reboot. machine-browser-link.js and the rest of the
# fleet tools log in as root, so without these two steps both were fixed by hand on the day.
echo "== our key on root, and the machine's name =="
if [ ! -s /root/.ssh/authorized_keys ] && [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != root ]; then
  SUDO_HOME="$(getent passwd "$SUDO_USER" | cut -d: -f6)"
  if [ -s "$SUDO_HOME/.ssh/authorized_keys" ]; then
    install -d -m 700 /root/.ssh
    cp "$SUDO_HOME/.ssh/authorized_keys" /root/.ssh/authorized_keys
    chmod 600 /root/.ssh/authorized_keys
    echo "copied $SUDO_USER's key to root"
  fi
fi
if [ "$(hostname)" != linkedhelper ]; then
  OLD_NAME="$(hostname)"
  hostnamectl set-hostname linkedhelper
  grep -q "^127.0.1.1.*\blinkedhelper\b" /etc/hosts || sed -i "s/^127\.0\.1\.1\s\+/&linkedhelper /" /etc/hosts
  grep -q "^127.0.1.1" /etc/hosts || echo "127.0.1.1 linkedhelper" >> /etc/hosts
  echo "renamed $OLD_NAME -> linkedhelper"
fi
if [ -d /etc/cloud/cloud.cfg.d ]; then
  printf '# Keep the name linkedhelper - cloud-init would put the provider name back on reboot\npreserve_hostname: true\n' \
    > /etc/cloud/cloud.cfg.d/99-wingguy-hostname.cfg
fi

echo "== dedicated user =="
id "$LH_USER" >/dev/null 2>&1 || adduser --disabled-password --gecos "Linked Helper" "$LH_USER"
LH_HOME="$(getent passwd "$LH_USER" | cut -d: -f6)"

echo "== packages (desktop, xrdp, tools) =="
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
# xclip: the clipboard agent's hands (lh-clipboard.py). Without it there is no way to paste
# anything into this machine at all - see the clipboard section below.
apt-get install -y -qq xfce4 xfce4-terminal lightdm xserver-xorg-video-dummy \
  x11vnc xrdp xdotool wmctrl xclip curl wget jq python3 python3-websockets \
  fail2ban ufw fonts-liberation libasound2t64 2>/dev/null || \
apt-get install -y -qq xfce4 xfce4-terminal lightdm xserver-xorg-video-dummy \
  x11vnc xrdp xdotool wmctrl xclip curl wget jq python3 python3-websockets \
  fail2ban ufw fonts-liberation libasound2

echo "== Ubuntu 24.04 userns fix (Linked Helper dies without it) =="
# Ubuntu 24.04 restricts unprivileged user namespaces, which kills Electron apps'
# sandbox on launch. Linked Helper crashes instantly with a useless
# "'disconnect' fired" popup and a "trap int3" in dmesg. Found live 2026-09-01.
sysctl -w kernel.apparmor_restrict_unprivileged_userns=0 >/dev/null
cat > /etc/sysctl.d/60-linked-helper.conf <<'EOF'
# Linked Helper (Electron) needs unprivileged user namespaces for its sandbox.
# Ubuntu 24.04 restricts these by default, which kills the app on launch.
kernel.apparmor_restrict_unprivileged_userns=0
EOF

echo "== swap cushion (VPS images ship with none) =="
if ! swapon --show | grep -q .; then
  fallocate -l 4G /swapfile && chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile
  grep -q "/swapfile" /etc/fstab || echo "/swapfile none swap sw 0 0" >> /etc/fstab
  sysctl -q vm.swappiness=10
  grep -q swappiness /etc/sysctl.conf || echo "vm.swappiness=10" >> /etc/sysctl.conf
fi

echo "== headless X: dummy monitor 1920x1080 =="
mkdir -p /etc/X11/xorg.conf.d
cat > /etc/X11/xorg.conf.d/10-dummy.conf <<'EOF'
Section "Device"
    Identifier "DummyDevice"
    Driver "dummy"
    VideoRam 256000
EndSection
Section "Monitor"
    Identifier "DummyMonitor"
    HorizSync 28.0-80.0
    VertRefresh 48.0-75.0
    Modeline "1920x1080" 172.80 1920 2040 2248 2576 1080 1081 1084 1118
EndSection
Section "Screen"
    Identifier "DummyScreen"
    Device "DummyDevice"
    Monitor "DummyMonitor"
    DefaultDepth 24
    SubSection "Display"
        Depth 24
        Modes "1920x1080"
    EndSubSection
EndSection
EOF

echo "== auto-login to the console desktop (lightdm + XFCE) =="
# XFCE deliberately, not GNOME: lighter (fits the A$8 4GB VPS) and pure X11,
# which x11vnc/xdotool need. LH's docs say "Gnome GUI is mandatory" but their
# instability warning is aimed at multi-account GNOME setups; we run one
# account per machine. Revisit only if LH misbehaves.
install -d /etc/lightdm/lightdm.conf.d
cat > /etc/lightdm/lightdm.conf.d/50-autologin.conf <<EOF
[Seat:*]
autologin-user=$LH_USER
autologin-user-timeout=0
user-session=xfce
EOF
echo "/usr/sbin/lightdm" > /etc/X11/default-display-manager
# light-locker would blank/lock the unattended session
apt-get remove -y -qq light-locker >/dev/null 2>&1 || true

echo "== x11vnc mirroring the console display =="
install -o "$LH_USER" -g "$LH_USER" -m 700 -d "$LH_HOME/.vnc"
x11vnc -storepasswd "$VNC_PASSWORD" "$LH_HOME/.vnc/passwd" >/dev/null
chown "$LH_USER:$LH_USER" "$LH_HOME/.vnc/passwd"
cat > /etc/systemd/system/x11vnc.service <<EOF
[Unit]
Description=x11vnc on the console display
After=display-manager.service
Requires=display-manager.service
[Service]
User=$LH_USER
Environment=DISPLAY=:0
ExecStartPre=/bin/sh -c 'for i in \$(seq 1 60); do [ -S /tmp/.X11-unix/X0 ] && exit 0; sleep 2; done; exit 1'
ExecStart=/usr/bin/x11vnc -display :0 -auth guess -rfbauth $LH_HOME/.vnc/passwd -localhost -forever -shared -noxdamage -noprimary
Restart=always
RestartSec=5
[Install]
WantedBy=graphical.target
EOF

echo "== xRDP -> the same console screen (not a new session) =="
# Route RDP logins to the x11vnc mirror so RDP shows the ONE real screen.
#
# The password is BAKED IN and autorun points straight at this session, deliberately. With
# password=ask and no autorun, every single connection stops on an xrdp login box asking for a
# password the client does not think of as "a password" - Rick Wong hit it every time he opened
# the shortcut (10 Sep 2026) and Guy patched it by hand on that machine. It stayed out of this
# script until 17 Sep, so every machine built in between repeated the same annoyance. It costs
# nothing in security: the only route to port 3389 is the private network (ufw, below).
VNC_PASSWORD="$VNC_PASSWORD" python3 - <<'PY'
import os
import re
p = '/etc/xrdp/xrdp.ini'
s = open(p).read()
pw = os.environ.get('VNC_PASSWORD', '')

if 'name=LinkedHelperConsole' not in s:
    block = ('\n[LinkedHelperConsole]\nname=LinkedHelperConsole\nlib=libvnc.so\n'
             'username=na\npassword=%s\nip=127.0.0.1\nport=5900\n' % pw)
    s = re.sub(r'\n\[Xorg\]', block + '\n[Xorg]', s, count=1)
else:
    # Already present from an earlier run - make sure the password is current, not 'ask'.
    s = re.sub(r'(\[LinkedHelperConsole\][^\[]*?\npassword=)[^\n]*',
               lambda m: m.group(1) + pw, s, count=1, flags=re.S)

# Skip the session picker entirely and open this session.
if re.search(r'^autorun=', s, flags=re.M):
    s = re.sub(r'^autorun=.*$', 'autorun=LinkedHelperConsole', s, count=1, flags=re.M)
else:
    s = re.sub(r'^\[Globals\]\s*$', '[Globals]\nautorun=LinkedHelperConsole', s, count=1, flags=re.M)

open(p, 'w').write(s)
print('xrdp.ini updated (console session, password baked in, autorun set)')
PY
chmod 600 /etc/xrdp/xrdp.ini   # it now carries the screen password
systemctl enable xrdp

echo "== Tailscale (private network - no public RDP door) =="
# Access by NAME, not address: a client's home IP changes constantly and
# IP-allowlisting locks you out (it did, twice, on 1 Sep 2026). Tailscale also
# means RDP is never exposed to the internet at all.
if [ -n "$TS_AUTHKEY" ]; then
  curl -fsSL https://tailscale.com/install.sh | sh >/dev/null 2>&1
  tailscale up --authkey="$TS_AUTHKEY" --hostname="$TS_HOSTNAME" --ssh=false
  echo "joined tailnet as $TS_HOSTNAME ($(tailscale ip -4 2>/dev/null))"
else
  echo "WARNING: no TS_AUTHKEY given - RDP will have NO route in. Set one, or"
  echo "         open 3389 to a known address manually (fragile - see docs)."
fi

echo "== ssh: keys only =="
# Some providers ship their own drop-in (Binary Lane: /etc/ssh/sshd_config.d/10-binarylane.conf
# = "PasswordAuthentication yes"). sshd keeps the FIRST value it reads and drop-ins load in
# name order, so a 99-* override is silently ignored - the file has to sort before theirs.
# Only do this when root already has a key, or the machine would lock everyone out.
if [ -s /root/.ssh/authorized_keys ]; then
  cat > /etc/ssh/sshd_config.d/00-keys-only.conf <<'EOF'
# Wingguy client machine: SSH by key only. Sorts before any provider drop-in on purpose.
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
EOF
  if sshd -t; then
    systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || true
    echo "password SSH is OFF (keys only)"
  else
    rm -f /etc/ssh/sshd_config.d/00-keys-only.conf
    echo "WARNING: sshd rejected the keys-only config - left password SSH as the provider set it"
  fi
else
  echo "WARNING: no key in /root/.ssh/authorized_keys - leaving password SSH on so nobody is locked out"
fi

echo "== firewall: SSH from anywhere, RDP over the private network ONLY =="
ufw allow OpenSSH >/dev/null
ufw allow in on tailscale0 to any port 3389 proto tcp >/dev/null
ufw allow in on tailscale0 to any port 22 proto tcp >/dev/null
ufw --force enable >/dev/null
systemctl enable fail2ban

echo "== Linked Helper =="
wget -q -O /tmp/linked-helper.deb "$LH_DEB_URL"
apt-get install -y -qq /tmp/linked-helper.deb
LH_BIN="$(command -v linked-helper || echo /opt/linked-helper/linked-helper)"
[ -x "$LH_BIN" ] || LH_BIN="$(dpkg -L linked-helper 2>/dev/null | grep -E '/linked-helper$' | head -1)"
echo "LH binary: $LH_BIN"

echo "== Firefox - Mozilla's own, so 'Sign in with Google' gets back to Linked Helper =="
# Ubuntu's Snap Firefox cannot hand the linked-helper:// link back (Matthew Bulat, 6 Oct 2026).
LH_USER="$LH_USER" bash "$(cd "$(dirname "$0")" && pwd)/lh-firefox.sh"

echo "== machine config =="
cat > /etc/linked-helper-machine.conf <<EOF
LH_ACCOUNT_ID=$LH_ACCOUNT_ID
CLIENT_ID=$CLIENT_ID
LH_BIN=$LH_BIN
REPORT_URL=$REPORT_URL
REPORT_SECRET=$REPORT_SECRET
EOF
# Writable by the desktop user, on purpose (29 Sep 2026). LH_ACCOUNT_ID above is a placeholder
# on any machine built before its owner has signed in; the watchdog, which runs as $LH_USER,
# writes the real number here once they have. Owned by root and read-only, that needed someone
# to ssh in and patch it by hand after every first sign-in.
chown root:"$LH_USER" /etc/linked-helper-machine.conf
chmod 664 /etc/linked-helper-machine.conf
# REPORT_URL and REPORT_SECRET are optional, which means an unattended build happily
# writes them EMPTY - and the conf then reads "REPORT_URL=" with nothing after it, which
# at a glance looks configured. Guy's own machine was built that way on 1 Sep 2026, nine
# days before reporting existed, and stayed invisible to Machine Last Seen and to the
# backup watcher until 19 Sep - the one machine with real data on it was the one nothing
# was watching. Optionality that is silent is how that happens, so say it out loud.
if [ -z "${REPORT_URL:-}" ] || [ -z "${REPORT_SECRET:-}" ]; then
  echo "WARNING: no REPORT_URL/REPORT_SECRET - THIS MACHINE WILL NEVER REPORT IN."
  echo "         It will not appear in Machine Last Seen, and the backup watcher"
  echo "         (services/lhBackupWatch.js) cannot see it. Mint a Machine Report"
  echo "         Secret on the client's row and re-run with both set."
  NO_REPORTING=yes
fi

echo "== LH autostart on desktop login =="
# Create .config FIRST, owned by the LH user. `install -d` on the nested path makes the
# parent .config owned by ROOT, and then Linked Helper dies on login with
# "Failed to get 'userData' path" and XFCE starts without its window manager or panel.
# Found on the first client build (Julian Davis, Binary Lane, 9 Sep 2026).
install -o "$LH_USER" -g "$LH_USER" -m 755 -d "$LH_HOME/.config"
install -o "$LH_USER" -g "$LH_USER" -d "$LH_HOME/.config/autostart"
cat > "$LH_HOME/.config/autostart/linked-helper.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Linked Helper
Exec=$LH_BIN --start-account-id=$LH_ACCOUNT_ID
X-GNOME-Autostart-enabled=true
EOF
chown "$LH_USER:$LH_USER" "$LH_HOME/.config/autostart/linked-helper.desktop"
chown -R "$LH_USER:$LH_USER" "$LH_HOME"

echo "== watchdog =="
SRC_DIR="$(cd "$(dirname "$0")" && pwd)"
install -m 755 "$SRC_DIR/lh-watchdog.py" /usr/local/bin/lh-watchdog.py
cat > /etc/systemd/system/lh-watchdog.service <<EOF
[Unit]
Description=Linked Helper watchdog (start LH / press Start campaigns runner / report)
[Service]
Type=oneshot
User=$LH_USER
Environment=DISPLAY=:0
ExecStart=/usr/bin/python3 /usr/local/bin/lh-watchdog.py
# When a oneshot ends, systemd kills everything left in its cgroup - including
# the Linked Helper the watchdog just launched. Found 8 Sep 2026: every cold
# start by the watchdog died with it (the two earlier "recoveries" were cases
# where the desktop session had already launched LH and the watchdog only
# pressed the button). KillMode=process kills the watchdog alone.
KillMode=process
EOF
cat > /etc/systemd/system/lh-watchdog.timer <<'EOF'
[Unit]
Description=Run the Linked Helper watchdog every 5 minutes
[Timer]
OnBootSec=3min
OnUnitActiveSec=5min
[Install]
WantedBy=timers.target
EOF
echo "== clipboard agent (paste INTO this machine - the RDP connection cannot carry it) =="
# You cannot paste from your own laptop into this machine, and no setting fixes it: xrdp bridges
# onto the one always-on screen rather than starting a session of its own, and the clipboard only
# travels on a session of its own (xrdp-chansrv is never started on this session type). Diagnosed
# on Rick Wong's machine 17 Sep 2026 after he asked for it twice.
#
# So text arrives the other way round: someone asks Claude (wingguy_send_to_machine), it waits on
# the server, and this agent collects it and puts it on the clipboard here. Ctrl+V.
# It only talks to the server while someone is actually connected to the screen - see the script.
install -m 755 "$SRC_DIR/lh-clipboard.py" /usr/local/bin/lh-clipboard.py
cat > /etc/systemd/system/lh-clipboard.service <<EOF
[Unit]
Description=Linked Helper machine clipboard agent (collect text left for this machine)
After=x11vnc.service
[Service]
User=$LH_USER
Environment=DISPLAY=:0
ExecStartPre=/bin/sh -c 'for i in \$(seq 1 60); do [ -S /tmp/.X11-unix/X0 ] && exit 0; sleep 2; done; exit 1'
ExecStart=/usr/bin/python3 /usr/local/bin/lh-clipboard.py
Restart=always
RestartSec=10
[Install]
WantedBy=graphical.target
EOF

systemctl daemon-reload
systemctl enable x11vnc.service lh-watchdog.timer lh-clipboard.service

echo "== campaign builder (run AFTER the LinkedIn login - step 5 below) =="
# Builds the standard campaigns through Linked Helper's own create command, with this
# client's webhook address filled from /etc/linked-helper-machine.conf. Idempotent by
# campaign name. Proven on Guy's machine 11 Sep 2026; see docs/linked-helper-machine-setup.md.
install -m 755 "$SRC_DIR/lh-campaigns.py" /usr/local/bin/lh-campaigns.py
# Campaign top-ups from a search link (5 Nov 2026) - run by lh-clipboard.py when the server has one waiting.
install -m 755 "$SRC_DIR/lh-topup.py" /usr/local/bin/lh-topup.py
# Campaign message + working hours from Claude (7 Nov 2026) - run by the same clipboard agent.
install -m 755 "$SRC_DIR/lh-settings.py" /usr/local/bin/lh-settings.py
# Every campaign withdraws invitations unanswered after 30 days - checked each morning, so a
# campaign built, cloned or imported later is switched on too (Guy, 30 Nov 2026).
echo "45 6 * * * root /usr/local/bin/lh-settings.py ensure-withdraw >> /var/log/lh-ensure-withdraw.log 2>&1" > /etc/cron.d/lh-ensure-withdraw
install -m 755 "$SRC_DIR/lh-build-campaigns.sh" /usr/local/bin/lh-build-campaigns.sh
install -d -m 755 /usr/local/share/linked-helper/campaigns
install -m 644 "$SRC_DIR"/campaigns/*.json /usr/local/share/linked-helper/campaigns/

echo "== first run (the machine finishes its own setup once its owner has signed in) =="
# After the owner signs in to Linked Helper and LinkedIn, this brings their history across from
# an export waiting in their Home folder, and builds the campaign - so nobody has to be told
# they have signed in. Runs every 3 minutes until it has finished, then removes its own cron
# line. lh-lhd2.py is what does the import; it is installed here as well as by the backup
# section below because a machine with no backup credentials still needs it. See lh-first-run.py.
install -m 755 "$SRC_DIR/lh-first-run.py" /usr/local/bin/lh-first-run.py
install -m 755 "$SRC_DIR/lh-lhd2.py" /usr/local/bin/lh-lhd2.py
echo "*/3 * * * * root flock -n /run/lh-first-run.lock /usr/local/bin/lh-first-run.py >> /var/log/lh-first-run.log 2>&1" > /etc/cron.d/lh-first-run

echo "== nightly backup to cloud storage (02:30, before the reboot) =="
# rclone needs a one-time OAuth token per storage account. Get it on a machine
# with a browser: `rclone authorize "drive" <client_id> <client_secret>`, then
# drop the JSON in as RCLONE_TOKEN, and pass the same RCLONE_CLIENT_ID and
# RCLONE_CLIENT_SECRET. Without our own client_id rclone uses its shared one,
# which is rate-limited across every rclone user worldwide and is being
# retired during 2026 - Guy saw uploads refused on 7 Sep 2026 because of it.
# The archive excludes browser caches - 1.8GB of data becomes ~850MB.
apt-get install -y -qq zstd >/dev/null 2>&1 || true
if [ -n "${RCLONE_TOKEN:-}" ]; then
  curl -fsSL https://rclone.org/install.sh | bash >/dev/null 2>&1 || apt-get install -y -qq rclone
  install -d -m 700 /root/.config/rclone
  {
    printf '[gdrive]
type = drive
scope = drive
'
    [ -n "${RCLONE_CLIENT_ID:-}" ] && printf 'client_id = %s
client_secret = %s
' "$RCLONE_CLIENT_ID" "${RCLONE_CLIENT_SECRET:-}"
    printf 'token = %s
' "$RCLONE_TOKEN"
  } > /root/.config/rclone/rclone.conf
  [ -n "${RCLONE_CLIENT_ID:-}" ] || echo "WARNING: no RCLONE_CLIENT_ID - using rclone shared client_id (throttled, retiring 2026)"
  chmod 600 /root/.config/rclone/rclone.conf
  rclone mkdir "gdrive:Linked Helper Backups/$CLIENT_ID" 2>/dev/null || true
  install -m 755 "$SRC_DIR/lh-nightly-backup.sh" /usr/local/bin/lh-nightly-backup.sh
  echo "30 2 * * * root /usr/local/bin/lh-nightly-backup.sh" > /etc/cron.d/lh-nightly-backup
  echo "nightly backup installed"
else
  echo "WARNING: no RCLONE_TOKEN - nightly off-machine backup NOT installed."
  echo "         The provider's own daily snapshot still covers machine loss."
fi

echo "== nightly maintenance reboot 03:00 local (skipped while a collect or the backup runs) =="
install -m 755 "$SRC_DIR/lh-nightly-reboot.sh" /usr/local/bin/lh-nightly-reboot.sh
cat > /etc/cron.d/lh-nightly-reboot <<'EOF'
0 3 * * * root /usr/local/bin/lh-nightly-reboot.sh
EOF

echo "== the desktop cannot switch the machine off (lh-no-power.sh) =="
# David Gould pressed Shut Down by mistake on 5 Dec 2026 and his machine sat dark for 41 hours.
LH_USER="$LH_USER" bash "$SRC_DIR/lh-no-power.sh"

echo
if [ "${NO_REPORTING:-no}" = yes ]; then
  echo "*** THIS MACHINE IS NOT WIRED FOR REPORTING - see the WARNING above. ***"
  echo
fi
echo "DONE. Reboot now (reboot) - the machine should come back with the desktop"
echo "auto-logged-in and Linked Helper open. First-time manual steps after reboot:"
echo "  1. RDP to this machine (pick 'LinkedHelperConsole', password = your VNC password)"
echo "  2. Log Linked Helper into the client's LH account + LinkedIn (one-time verification)"
echo "  3. Tick 'Restart after updates' in the Launcher's Check-and-install-updates screen"
echo "  4. Watch one watchdog cycle: systemctl start lh-watchdog.service; journalctl -u lh-watchdog"
echo "  5. Build the connect campaign (instance open + LinkedIn logged in): lh-build-campaigns.sh"
echo "     then show the client what was built: lh-campaigns.py list / show <id>"
