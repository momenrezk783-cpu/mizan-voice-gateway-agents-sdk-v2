#!/data/data/com.termux/files/usr/bin/bash
# Termux home-screen shortcut (Termux:Widget) for the Telegram public-preview
# OSINT tool. Install once:
#   1. pkg install nodejs
#   2. mkdir -p ~/osint ~/.shortcuts
#   3. cp <repo>/tools/osint/telegram-public.mjs ~/osint/
#   4. cp <repo>/tools/osint/telegram-widget.sh ~/.shortcuts/telegram-osint
#   5. chmod +x ~/.shortcuts/telegram-osint
#   6. Install Termux:Widget (F-Droid), then add its widget to the home screen.
# The tool reads only public t.me preview data; no account is used.

set -u
TOOL="$HOME/osint/telegram-public.mjs"
if [ ! -f "$TOOL" ]; then
  echo "Missing $TOOL - copy telegram-public.mjs to ~/osint/ first."
  read -r -n 1 -p "Press any key..."
  exit 1
fi
if ! command -v node >/dev/null 2>&1; then
  echo "node is not installed in Termux: run pkg install nodejs"
  read -r -n 1 -p "Press any key..."
  exit 1
fi

read -r -p "Telegram target (@username or t.me/username): " target
[ -z "${target:-}" ] && exit 1

node "$TOOL" "$target" --posts 10 | tee "$HOME/osint/last-result.txt"
echo
echo "Saved to ~/osint/last-result.txt"
read -r -n 1 -p "Press any key..."
