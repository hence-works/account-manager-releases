#!/bin/sh
# Install am-proxy, a proxy for Account Manager reachable through a Cloudflare quick tunnel, and start it.
#
#   curl -fsSL https://raw.githubusercontent.com/hence-works/account-manager-releases/main/proxy/install.sh | sh
#
# Linux and macOS, as an ordinary user (no sudo). Everything goes into ~/.am-proxy, plus the command
# ~/.local/bin/am-proxy and a crontab line that starts it after a reboot and again if it ever stops.
# Running it again updates am-proxy and keeps its user and password.

set -eu

BASE="${AM_PROXY_BASE:-https://raw.githubusercontent.com/hence-works/account-manager-releases/main/proxy}"
HOME_DIR="${AM_PROXY_HOME:-$HOME/.am-proxy}"
BIN_DIR="$HOME/.local/bin"
NODE_MAJOR=22

say() { printf '%s\n' "$*"; }
fail() { printf 'am-proxy: %s\n' "$*" >&2; exit 1; }

command -v curl >/dev/null 2>&1 || fail "curl is needed."
command -v tar >/dev/null 2>&1 || fail "tar is needed."

case "$(uname -s)" in
  Linux) os=linux ;;
  Darwin) os=darwin ;;
  *) fail "this installer is for Linux and macOS." ;;
esac
case "$(uname -m)" in
  x86_64 | amd64) arch=x64; cf_arch=amd64 ;;
  aarch64 | arm64) arch=arm64; cf_arch=arm64 ;;
  armv7l | armv7*) arch=armv7l; cf_arch=arm ;;
  *) fail "unsupported processor $(uname -m)." ;;
esac

mkdir -p "$HOME_DIR/bin" "$BIN_DIR"
chmod 700 "$HOME_DIR"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT INT TERM

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

fetch() { # url file
  case "$1" in
    file://*) cp "${1#file://}" "$2" ;;
    *) curl -fsSL --retry 3 -o "$2" "$1" ;;
  esac
}

# ── Node.js ──
node=""
for candidate in "$(command -v node 2>/dev/null || true)" "$HOME_DIR/node/bin/node"; do
  [ -n "$candidate" ] && [ -x "$candidate" ] || continue
  major="$("$candidate" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  if [ "$major" -ge 18 ]; then node="$candidate"; break; fi
done
if [ -z "$node" ]; then
  say "Downloading Node.js $NODE_MAJOR…"
  dist="https://nodejs.org/dist/latest-v$NODE_MAJOR.x"
  fetch "$dist/SHASUMS256.txt" "$tmp/SHASUMS256.txt"
  file="$(grep -o "node-v[0-9.]*-$os-$arch\.tar\.gz" "$tmp/SHASUMS256.txt" | head -n1)"
  [ -n "$file" ] || fail "no Node.js $NODE_MAJOR build for $os-$arch."
  fetch "$dist/$file" "$tmp/$file"
  expected="$(grep " $file\$" "$tmp/SHASUMS256.txt" | cut -d' ' -f1)"
  [ "$(sha256 "$tmp/$file")" = "$expected" ] || fail "the Node.js download did not match its checksum."
  rm -rf "$HOME_DIR/node"
  mkdir -p "$HOME_DIR/node"
  tar -xzf "$tmp/$file" -C "$HOME_DIR/node" --strip-components=1
  node="$HOME_DIR/node/bin/node"
fi

# ── cloudflared ──
cloudflared="$HOME_DIR/bin/cloudflared"
if command -v cloudflared >/dev/null 2>&1 && [ ! -x "$cloudflared" ]; then
  cloudflared="$(command -v cloudflared)"
  say "Using the installed cloudflared ($cloudflared)."
else
  say "Downloading cloudflared…"
  fetch "https://api.github.com/repos/cloudflare/cloudflared/releases/latest" "$tmp/release.json"
  if [ "$os" = darwin ]; then asset="cloudflared-darwin-$cf_arch.tgz"; else asset="cloudflared-linux-$cf_arch"; fi
  # The release notes list each file's SHA-256.
  expected="$("$node" -e '
    const release = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))
    const line = String(release.body).split("\n").find(item => item.trim().startsWith(process.argv[2] + ":"))
    console.log(line ? line.split(":")[1].trim() : "")' "$tmp/release.json" "$asset")"
  [ -n "$expected" ] || fail "cloudflared's release does not list $asset."
  fetch "https://github.com/cloudflare/cloudflared/releases/latest/download/$asset" "$tmp/$asset"
  [ "$(sha256 "$tmp/$asset")" = "$expected" ] || fail "the cloudflared download did not match its checksum."
  if [ "$os" = darwin ]; then
    tar -xzf "$tmp/$asset" -C "$tmp"
    mv "$tmp/cloudflared" "$cloudflared.new"
  else
    mv "$tmp/$asset" "$cloudflared.new"
  fi
  chmod 755 "$cloudflared.new"
  mv -f "$cloudflared.new" "$cloudflared"
fi

# ── am-proxy ──
say "Downloading am-proxy…"
fetch "$BASE/am-proxy.mjs" "$tmp/am-proxy.mjs"
"$node" --check "$tmp/am-proxy.mjs" 2>/dev/null || fail "the am-proxy download is damaged."
was_running=""
[ -f "$HOME_DIR/am-proxy.mjs" ] && "$node" "$HOME_DIR/am-proxy.mjs" status >/dev/null 2>&1 && was_running=1
mv -f "$tmp/am-proxy.mjs" "$HOME_DIR/am-proxy.mjs"

# Remember the cloudflared to use, keeping the rest of the settings (the user and password among them).
"$node" -e '
  const fs = require("fs"), file = process.argv[1]
  let config = {}
  try { config = JSON.parse(fs.readFileSync(file, "utf8")) } catch {}
  config.cloudflared = process.argv[2]
  fs.writeFileSync(file, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 })' "$HOME_DIR/config.json" "$cloudflared"

cat > "$BIN_DIR/am-proxy" <<EOF
#!/bin/sh
AM_PROXY_HOME="$HOME_DIR" exec "$node" "$HOME_DIR/am-proxy.mjs" "\$@"
EOF
chmod 755 "$BIN_DIR/am-proxy"

# ── Autostart: after a reboot, and again within five minutes if it ever stops ──
if command -v crontab >/dev/null 2>&1; then
  current="$(crontab -l 2>/dev/null | grep -v '# am-proxy' || true)"
  printf '%s\n%s\n%s\n' "$current" \
    "@reboot sleep 20; $BIN_DIR/am-proxy start --quiet >/dev/null 2>&1 # am-proxy" \
    "*/5 * * * * $BIN_DIR/am-proxy start --quiet >/dev/null 2>&1 # am-proxy" | sed '/^$/d' | crontab - \
    || say "Could not add the autostart to crontab; run \"am-proxy start\" after a reboot."
else
  say "crontab is not available, so am-proxy will not start by itself after a reboot."
fi

if [ -n "$was_running" ]; then
  say "Restarting am-proxy with the new version (its link changes)…"
  "$BIN_DIR/am-proxy" restart
else
  "$BIN_DIR/am-proxy" start
fi

case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) say ""; say "Add $BIN_DIR to your PATH to run am-proxy by name, or run $BIN_DIR/am-proxy." ;;
esac
