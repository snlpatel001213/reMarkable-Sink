![logo](./assets/logo.png)

Zero-dependency Node.js folder watcher that automatically uploads **`.pdf`, `.epub`, `.html`, `.md`, and `.docx`** files — including **nested folders** — from your Mac to your **reMarkable Paper Pro** (OS 3.29+), with **zero tablet restarts** via [`ddvk/rmapi`](https://github.com/ddvk/rmapi).

> **Safe by default:** Files are only moved to `Uploaded/` (or deleted if `ON_UPLOAD_ACTION=delete`) **after** a confirmed upload.

---

## Features

- **Zero tablet restarts (`TRANSPORT=rmapi`):** Uploads directly from your Mac to reMarkable Cloud via `ddvk/rmapi` (`v0.0.35`, native Apple Silicon `arm64`), so `xochitl` never restarts and `rm-sync` never times out pushing bulk files over tablet Wi-Fi.
- **Automatic PDF conversion:** Drop `.html`, `.htm`, `.md`, `.markdown`, or `.docx` files and they are automatically converted to crisp full-color PDFs before upload:
  - `.html` / `.htm` → Google Chrome Headless (`--no-pdf-header-footer`, full CSS/JS/color preserved)
  - `.md` / `.markdown` → Styled HTML (`print-color-adjust: exact`) → Google Chrome Headless
  - `.docx` → Built-in zero-dependency OOXML → HTML converter (preserving embedded diagrams/images, colors, shading, tables, borders, headers & footers) → Google Chrome Headless (or LibreOffice `soffice` automatically if installed)
- **Recursive folder sync:** Pasting `Research/AI/paper.pdf` into `/Users/supatel/Desktop/reMarkable-Sink` creates `Sink/Research/AI/paper` on your reMarkable and archives the original under `Uploaded/Research/AI/paper.pdf`.

---

## One-Time Setup (`ddvk/rmapi` Login)

1. Run the bundled `ddvk/rmapi` binary once in Terminal:
   ```bash
   ./bin/rmapi
   ```
2. Open [https://my.remarkable.com/device/browser/connect](https://my.remarkable.com/device/browser/connect), copy the 8-character one-time code, and paste it into Terminal.
3. Press `Ctrl+C` (or type `exit`) once authenticated.
4. Verify everything is green:
   ```bash
   node index.js --check
   ```

---

## Usage

- **Watch continuously:**
  ```bash
  yarn start
  ```
- **One-shot sync of all pending files:**
  ```bash
  node index.js --once
  ```
- **Run automatically at macOS login (LaunchAgent):**
  ```bash
  ./install-launchagent.sh
  ```
  This installs the runtime into `~/Library/Application Support/reMarkable-Sink` (outside macOS TCC-protected `~/Documents`), keeps your drop folder symlinked at `~/Desktop/reMarkable-Sink -> ~/reMarkable-Sink`, and registers `com.remarkable-sink.hmenzagh` with `RunAtLoad` + `KeepAlive`.
  Logs: `~/Library/Logs/reMarkable-Sink/sink.out.log` and `sink.err.log`.

---

## `remarkable.local` Hostname (mDNS)

For SSH/SCP access over Wi-Fi or USB, `/home/root/xovi/scripts/pre-start/01-set-hostname.sh` sets the tablet hostname to `remarkable` so it is reachable at **`remarkable.local`**. After a full tablet reboot, run `ssh root@10.11.99.1 /home/root/xovi/start` to restore `xovi`, `reMarkAI`, and `remarkable.local`.
