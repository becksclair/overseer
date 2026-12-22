#!/bin/bash
set -euo pipefail
umask 077
cd "$(dirname "$0")"
dir="$HOME/.config/overseer-backup"
test -s "$dir/password"
install -m 700 vesper-backup.sh "$dir"
install -m 600 schedule.py svartal.env "$dir"
domain="gui/$(id -u)"

install_agent() {
	local label="com.heliasar.overseer.backup.$1"
	local plist="$HOME/Library/LaunchAgents/$label.plist"
	cat > "$plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>$label</string>
<key>ProgramArguments</key><array>
<string>/usr/bin/python3</string><string>-IB</string>
<string>$dir/schedule.py</string><string>$1</string>
</array>
<key>EnvironmentVariables</key><dict>
<key>PATH</key><string>/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
</dict>
<key>RunAtLoad</key><$3/>
<key>StartCalendarInterval</key><dict><key>Minute</key><integer>$2</integer></dict>
<key>StandardOutPath</key><string>$dir/$1.log</string>
<key>StandardErrorPath</key><string>$dir/$1.log</string>
</dict></plist>
EOF
	plutil -lint "$plist"
	if launchctl print "$domain/$label" >/dev/null 2>&1; then
		launchctl bootout "$domain/$label"
	fi
	launchctl bootstrap "$domain" "$plist"
}

install_agent svartal 15 true
install_agent monitor 45 false
