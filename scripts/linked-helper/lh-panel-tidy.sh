#!/usr/bin/env bash
# Take the power button (XFCE "Action Buttons") off the desktop panel - see lh-no-power.sh.
# Runs as the desktop user at every login (autostart), and once by lh-no-power.sh with --now.
# Nothing to do when the button is already gone, so running it again is harmless.
set -u
[ "${1:-}" = --now ] || sleep 15   # at login: let the panel and xfconf start first

Q() { xfconf-query -c xfce4-panel "$@"; }
changed=no
for prop in $(Q -l 2>/dev/null | grep -E '^/plugins/plugin-[0-9]+$'); do
  [ "$(Q -p "$prop" 2>/dev/null)" = actions ] || continue
  id="${prop##*-}"
  for panel in $(Q -l | grep -E '^/panels/panel-[0-9]+/plugin-ids$'); do
    ids=$(Q -p "$panel" | tail -n +3)
    echo "$ids" | grep -qx "$id" || continue
    args=()
    for i in $ids; do [ "$i" = "$id" ] || args+=(-t int -s "$i"); done
    Q -p "$panel" --force-array "${args[@]}"
    changed=yes
  done
  Q -p "$prop" -r -R
done
if [ "$changed" = yes ]; then
  xfce4-panel -r >/dev/null 2>&1 &
  echo "power button removed from the panel"
else
  echo "no power button on the panel"
fi
