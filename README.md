![logo](./assets/logo.png)

Zero-dependency Node.js folder watcher that automatically sends `.pdf` and `.epub` files from a folder on your Mac to your **reMarkable Paper Pro** (OS 3.29+) — over **Wi-Fi (`remarkable.local`)**, **USB (`10.11.99.1`)**, or **Cloud (`ddvk/rmapi`)**.

> **Safe by default:** Files are only moved to `Uploaded/` (or deleted if `ON_UPLOAD_ACTION=delete`) **after** a confirmed upload. If the tablet is asleep or unreachable, files remain queued and automatically sync when the tablet reconnects.

---

## Requirements

- **Node.js >= 20** (tested on Node `v22.22.2` on Apple Silicon macOS)
- No `watchman`, no `forever`, no `npm install` needed!
- Passwordless SSH access to `root@remarkable.local` (or `root@10.11.99.1`), **or** USB Web Interface enabled on the tablet, **or** `ddvk/rmapi`.

---

## Quick Start

1. **Check connectivity and active transport:**
   ```bash
   node index.js --check
   ```

2. **Start watching the sink folder:**
   ```bash
   yarn start
   # or: node index.js
   ```

3. **Drop any `.pdf` or `.epub`** into your `SINK_FOLDER_PATH` (default: `./inbox`).
   - Run a one-shot sync without staying running:
     ```bash
     node index.js --once
     ```

---

## Transport Modes (`TRANSPORT` in `.env`)

| Mode | How It Works | Target Folder Support | Works Over |
|---|---|---|---|
| `auto` *(default)* | Tries `usb-web` → `ssh` (`remarkable.local` / `10.11.99.1`) → `rmapi` | Depends on active transport | USB + Local Wi-Fi + Cloud |
| `ssh` | Copies `.pdf`/`.epub` + OS 3 `.metadata`/`.content` over SCP/SSH and restarts `xochitl` once per batch | Yes (`REMARKABLE_FOLDER='Sink'`) | **USB & Local Wi-Fi (`remarkable.local`)** |
| `usb-web` | Uploads via `POST http://10.11.99.1/upload` (requires **Settings → Storage → USB web interface → On**) | Root / active UI folder | USB only (instant, no `xochitl` restart) |
| `rmapi` | Uses [`ddvk/rmapi`](https://github.com/ddvk/rmapi) (maintained fork of `juruen/rmapi`) | Yes (`REMARKABLE_FOLDER='Sink'`) | Anywhere over Internet |

---

## `remarkable.local` Hostname (mDNS)

The reMarkable Paper Pro runs `systemd-resolved` with `+mDNS` enabled on both `wlan0` and `usb1`.

- The pre-start hook `/home/root/xovi/scripts/pre-start/01-set-hostname.sh` sets the tablet hostname to `remarkable` and restarts `systemd-resolved`, so it is reachable as **`remarkable.local`** across both Wi-Fi (even when DHCP changes the IP) and USB (`10.11.99.1`).
- Works with `ssh root@remarkable.local`, `scp file.pdf root@remarkable.local:/tmp/`, `rsync`, etc.
- Because `/etc` on the Paper Pro is a tmpfs overlay cleared on reboot, `01-set-hostname.sh` automatically re-applies `remarkable.local` every time `/home/root/xovi/start` runs after a reboot.

---

## Run at Login on macOS (LaunchAgent)

```bash
mkdir -p /Users/supatel/Documents/reMarkable-Sink/logs
cp com.remarkable-sink.hmenzagh.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.remarkable-sink.hmenzagh.plist
```

To stop or unload:
```bash
launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.remarkable-sink.hmenzagh.plist
```
