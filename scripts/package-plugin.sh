#!/bin/sh
# Builds training-scheduler-plugin.zip for upload on claude.ai (Customize → Plugins → Upload):
# just the manifest (with the remote server URL) and the skill. No server code.
set -e
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
mkdir -p "$tmp/.claude-plugin" "$tmp/skills"
cp .claude-plugin/plugin.json "$tmp/.claude-plugin/"
cp -R skills/training-scheduler "$tmp/skills/"
rm -f training-scheduler-plugin.zip
(cd "$tmp" && zip -qr "$OLDPWD/training-scheduler-plugin.zip" .claude-plugin skills)
rm -rf "$tmp"
echo "training-scheduler-plugin.zip"
