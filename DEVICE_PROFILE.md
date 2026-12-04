# reMarkable Paper Pro — Device & Software Profile

This document records the exact hardware, OS, Qt runtime, `xovi` setup, and verified `xochitl` internals for the target reMarkable Paper Pro running **reMarkAI**. *(No API keys or credentials are stored in this file.)*

---

## 1. Hardware & System Summary

| Property | Value |
|---|---|
| **Product** | reMarkable Paper Pro |
| **Device Tree Model / Codename** | `reMarkable Ferrari` (`imx8mm-ferrari`) |
| **CPU / Architecture** | Quad-core ARMv8 (`aarch64`, 4 cores, NXP i.MX8MM) |
| **Memory (RAM / Swap)** | ~2.0 GB RAM (`2,009,204 KiB`) / ~2.5 GB swap |
| **Display** | Gallery 3 Canvas Color E-Ink |

---

## 2. Software & Runtime Versions

| Component | Version / Details |
|---|---|
| **reMarkable OS (`IMG_VERSION`)** | **`3.29.1.0`** (`BUILD_MODE_RM="public"`) |
| **Build Timestamp (`/etc/version`)** | `20261028104944` |
| **Base Linux Distribution** | Codex Linux `6.0.112` (`wrynose`, OpenEmbedded) |
| **Linux Kernel** | `6.12.49+git-imx8mm-ferrari-geadc2c7b4701` (`aarch64`, SMP PREEMPT) |
| **Qt Runtime** | **Qt `6.10.3`** (`arm64-little_endian-lp64`, GCC 16.2.0) |
| **Stock Python** | Not pre-installed (host-side `configure.sh` / `install.sh` run Python on Mac/PC) |

---

## 3. Storage & Filesystem Layout

| Mount Point | Filesystem | Size | Mode / Notes |
|---|---|---|---|
| `/` | `/dev/root` (ext4) | 516.5 MB (91% used) | **Read-only (`ro`)** — never modify directly |
| `/home` | `/dev/mapper/home-encrypted-disk` (ext4) | 46.3 GB | Read-write encrypted user partition (stores `/home/root/xovi` & `/home/root/.config/reMarkAI`) |
| `/etc` | overlay (`upperdir=/var/volatile/etc`) | 981 MB tmpfs | Writable overlay cleared on reboot (bootloop-safe for `xovi` drop-ins) |
| `/run` | tmpfs | ~400 MB | Runtime systemd drop-ins (cleared on reboot) |

---

## 4. USB Networking & SSH Access

| Setting | Value |
|---|---|
| **Tablet USB IP** | `10.11.99.1` (SSH port `22`) |
| **mDNS Hostname (Wi-Fi & USB)** | `remarkable.local` (set via `/home/root/xovi/scripts/pre-start/01-set-hostname.sh`; `systemd-resolved` advertises `+mDNS` on `wlan0` and `usb1`) |
| **MacBook USB Interface IP** | `10.11.99.2/29` (USB CDC/ECM interface, e.g. `en33`) |
| **Authentication** | Passwordless SSH key configured for `root@10.11.99.1` and `root@remarkable.local` |
| **macOS Privacy Requirement** | **System Settings → Privacy & Security → Local Network** must be enabled for your terminal/IDE app (otherwise macOS returns `No route to host` for `10.11.99.1`) |

---

## 5. `xovi` & Extension Environment

| Component | Path / Details |
|---|---|
| **Release Package** | `xovi-aarch64.tar.gz` (`asivery/rm-xovi-extensions` `v19-23052026`) |
| **Install Root** | `/home/root/xovi` (`xovi.so`, `start`, `stock`, `debug`, `rebuild_hashtable`) |
| **Active Extension** | `/home/root/xovi/extensions.d/qt-resource-rebuilder.so` |
| **QMD Directory** | `/home/root/xovi/exthome/qt-resource-rebuilder/` |
| **Hashtable** | `/home/root/xovi/exthome/qt-resource-rebuilder/hashtab` (`20,241` cached entries for OS `3.29.1.0`) |
| **Service Drop-In** | `/home/root/xovi/services/xochitl.service/qt-resource-rebuilder.conf` (sets `QML_DISABLE_DISK_CACHE=1`, `QML_XHR_ALLOW_FILE_READ=1`, `QML_XHR_ALLOW_FILE_WRITE=1`) |

### Tethered Startup & Restart Notes
- **After a full tablet reboot**: `xovi` is tethered (its `/etc/systemd/system/xochitl.service.d` tmpfs mount clears on reboot). Re-enable with:
  ```bash
  ssh root@10.11.99.1 /home/root/xovi/start
  ```
- **When `xovi` is already active** (updating `ReMarkAIDialog.qml` or `AIClient.js`): restart cleanly without remounting via:
  ```bash
  ssh root@10.11.99.1 systemctl restart xochitl
  ```
- **After a future reMarkable OS update**: rebuild the hashtable once before restarting `xovi`:
  ```bash
  ssh root@10.11.99.1 /home/root/xovi/rebuild_hashtable
  ssh root@10.11.99.1 /home/root/xovi/start
  ```
- **Return to stock `xochitl` anytime**:
  ```bash
  ssh root@10.11.99.1 /home/root/xovi/stock
  ```

---

## 6. Verified `xochitl` `3.29.1.0` Internals (for reMarkAI)

These details were extracted directly from the device's `3.29.1.0` `xochitl` binary and verified live:

- **PDF / ePub Text Selection QML**: `/qml/device/view/documentview/PdfTextSelectionHandler.qml`
  - Replaces `GlyphSelectionHandler.qml` used in `3.27.X.X` (which was removed in `3.29.1.0`).
  - Contextual menu ID: `selectionMenu` (`SelectionContextualMenu`, alongside native `pdfTextSelectionCopy`).
  - Selected text property: `root.selectedText`.
- **Virtual Keyboard Layering**:
  - `xochitl`'s `VirtualKeyboard` renders at **`z: 10000`**.
  - `ReMarkAIDialog.qml` renders at **`z: 5000`** so the keyboard appears in front of the dialog and receives touch/stylus input, while the dialog lifts dynamically by `Qt.inputMethod.keyboardRectangle.height + 16`.
- **`qmldiff` Hash Algorithm**:
  - 64-bit DJB2 with seed `5481`: `h = (h * 33 + byte) & 0xFFFFFFFFFFFFFFFF`.
  - Key verified `3.29.1.0` hashes used in `src/qmd/3.29.X.X/reMarkAI.qmd`:
    - `/qml/device/view/documentview/PdfTextSelectionHandler.qml` → `12259112214001761982`
    - `selectionMenu` → `10742505294233132260`
    - `qrc:/ark/icons/open_book` (Define icon) → `7424607448732512620`
    - `qrc:/ark/icons/notebook_sparkles` (Explain icon) → `10806537930630303861`
- **Deployed reMarkAI Files on Device**:
  - `/home/root/xovi/exthome/qt-resource-rebuilder/reMarkAI.qmd`
  - `/home/root/.config/reMarkAI/ReMarkAIDialog.qml`
  - `/home/root/.config/reMarkAI/AIClient.js`
  - `/home/root/.config/reMarkAI/config.json` (`chmod 600`)
- **Export Output Paths on Device**:
  - `/home/root/reMarkAI_Notebook.md`
  - `/home/root/reMarkAI_Flashcards.tsv`
