import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  probeUsbWeb,
  resolveSshHost,
  uploadBatchViaRmapi,
  uploadBatchViaSsh,
  uploadViaUsbWeb,
} from './transports.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function parseBool(val, fallback) {
  if (val === undefined || val === '') return fallback;
  return !['0', 'false', 'no', 'off'].includes(String(val).toLowerCase());
}

function getConfig() {
  const sinkFolder = process.env.SINK_FOLDER_PATH || path.join(REPO_ROOT, 'inbox');
  const allowedExts = (process.env.ALLOWED_EXTENSIONS || '.pdf,.epub')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);

  return {
    sinkFolder: path.resolve(sinkFolder),
    folder: (process.env.REMARKABLE_FOLDER ?? 'Sink').trim(),
    transport: (process.env.TRANSPORT || 'auto').trim().toLowerCase(),
    host: (process.env.REMARKABLE_HOST || 'remarkable.local').trim(),
    usbHost: (process.env.REMARKABLE_USB_HOST || '10.11.99.1').trim(),
    user: (process.env.REMARKABLE_USER || 'root').trim(),
    rmapiPath: (process.env.PATH_TO_RMAPI || '').trim(),
    onUploadAction: (process.env.ON_UPLOAD_ACTION || 'archive').trim().toLowerCase(),
    sshRestartXochitl: parseBool(process.env.SSH_RESTART_XOCHITL, true),
    preferUsbWeb: parseBool(process.env.PREFER_USB_WEB, true),
    allowedExts,
    maxFileSizeBytes: Number(process.env.MAX_FILE_SIZE_MB || 100) * 1024 * 1024,
    debounceMs: Number(process.env.DEBOUNCE_MS || 2000),
    retryIntervalMs: Number(process.env.RETRY_INTERVAL_MS || 15_000),
  };
}

function log(level, msg) {
  const ts = new Date().toISOString();
  console[level === 'ERROR' ? 'error' : 'log'](`[${ts}] [${level}] ${msg}`);
}

function isEligibleFile(filePath, config) {
  const base = path.basename(filePath);
  if (base.startsWith('.') || base.endsWith('.tmp') || base.endsWith('.part') || base.endsWith('.crdownload')) {
    return false;
  }
  const ext = path.extname(base).toLowerCase();
  if (!config.allowedExts.includes(ext)) return false;

  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) return false;
    if (stat.size > config.maxFileSizeBytes) {
      log('WARN', `Skipping "${base}" (${(stat.size / 1024 / 1024).toFixed(1)} MB exceeds limit)`);
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function waitForFileStability(filePath, checks = 2, intervalMs = 500) {
  let prevSize = -1;
  for (let i = 0; i < checks; i++) {
    const stat = await fs.promises.stat(filePath);
    if (prevSize !== -1 && stat.size === prevSize && stat.size > 0) {
      return true;
    }
    prevSize = stat.size;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  const finalStat = await fs.promises.stat(filePath);
  return finalStat.size === prevSize && finalStat.size > 0;
}

async function finalizeUploadedFile(filePath, config) {
  const base = path.basename(filePath);
  if (config.onUploadAction === 'delete') {
    await fs.promises.unlink(filePath);
    log('INFO', `Deleted local file after confirmed upload: ${base}`);
    return;
  }

  const archiveDir = path.join(config.sinkFolder, 'Uploaded');
  await fs.promises.mkdir(archiveDir, { recursive: true });
  let dest = path.join(archiveDir, base);
  if (fs.existsSync(dest)) {
    const ext = path.extname(base);
    const stem = path.basename(base, ext);
    dest = path.join(archiveDir, `${stem}-${Date.now()}${ext}`);
  }
  await fs.promises.rename(filePath, dest);
  log('INFO', `Archived local file to Uploaded/${path.basename(dest)}`);
}

async function chooseTransport(config) {
  if (config.transport !== 'auto') return config.transport;

  if (config.preferUsbWeb && (await probeUsbWeb(config.usbHost))) {
    return 'usb-web';
  }
  if (await resolveSshHost(config)) {
    return 'ssh';
  }
  if (config.rmapiPath && fs.existsSync(config.rmapiPath)) {
    return 'rmapi';
  }
  return null;
}

async function processPendingFiles(config) {
  const entries = await fs.promises.readdir(config.sinkFolder);
  const candidates = entries
    .map((name) => path.join(config.sinkFolder, name))
    .filter((fullPath) => isEligibleFile(fullPath, config));

  if (candidates.length === 0) return { uploadedCount: 0, pendingCount: 0 };

  // Ensure files have finished writing
  const stableFiles = [];
  for (const filePath of candidates) {
    try {
      if (await waitForFileStability(filePath)) {
        stableFiles.push(filePath);
      }
    } catch {
      // File disappeared before upload
    }
  }
  if (stableFiles.length === 0) return { uploadedCount: 0, pendingCount: 0 };

  const activeTransport = await chooseTransport(config);
  if (!activeTransport) {
    log(
      'WARN',
      `Tablet offline (${stableFiles.length} file(s) safely queued in ${config.sinkFolder}). Will retry automatically.`,
    );
    return { uploadedCount: 0, pendingCount: stableFiles.length };
  }

  log('INFO', `Uploading ${stableFiles.length} file(s) via [${activeTransport}]...`);

  let uploadedCount = 0;

  if (activeTransport === 'usb-web') {
    for (const filePath of stableFiles) {
      try {
        await uploadViaUsbWeb(filePath, config);
        log('INFO', `Uploaded via USB Web Interface: ${path.basename(filePath)}`);
        await finalizeUploadedFile(filePath, config);
        uploadedCount++;
      } catch (err) {
        log('ERROR', `Failed to upload ${path.basename(filePath)} via usb-web: ${err.message}`);
      }
    }
  } else if (activeTransport === 'ssh') {
    const { host, uploaded, failed } = await uploadBatchViaSsh(stableFiles, config);
    for (const item of uploaded) {
      log(
        'INFO',
        `Uploaded via SSH (${host}) -> "${config.folder || '/'}" [${item.uuid}]: ${path.basename(item.filePath)}`,
      );
      await finalizeUploadedFile(item.filePath, config);
      uploadedCount++;
    }
    for (const item of failed) {
      log('ERROR', `Failed to upload ${path.basename(item.filePath)} via ssh: ${item.error.message}`);
    }
  } else if (activeTransport === 'rmapi') {
    const { uploaded, failed } = await uploadBatchViaRmapi(stableFiles, config);
    for (const item of uploaded) {
      log('INFO', `Uploaded via rmapi -> "/${config.folder}": ${path.basename(item.filePath)}`);
      await finalizeUploadedFile(item.filePath, config);
      uploadedCount++;
    }
    for (const item of failed) {
      log('ERROR', `Failed to upload ${path.basename(item.filePath)} via rmapi: ${item.error.message}`);
    }
  } else {
    throw new Error(`Unknown TRANSPORT="${activeTransport}". Use auto, ssh, usb-web, or rmapi.`);
  }

  return { uploadedCount, pendingCount: stableFiles.length - uploadedCount };
}

async function runCheck(config) {
  fs.mkdirSync(config.sinkFolder, { recursive: true });
  const usbWebOk = await probeUsbWeb(config.usbHost);
  const sshHost = await resolveSshHost(config);
  const rmapiOk = Boolean(config.rmapiPath && fs.existsSync(config.rmapiPath));

  let selected = config.transport;
  if (selected === 'auto') {
    if (config.preferUsbWeb && usbWebOk) selected = 'usb-web';
    else if (sshHost) selected = 'ssh';
    else if (rmapiOk) selected = 'rmapi';
    else selected = null;
  }

  console.log('reMarkable-Sink Configuration Check');
  console.log('-----------------------------------');
  console.log(`Sink folder:        ${config.sinkFolder}`);
  console.log(`Target folder:      ${config.folder || '(root)'}`);
  console.log(`Allowed types:      ${config.allowedExts.join(', ')}`);
  console.log(`Post-upload action: ${config.onUploadAction}`);
  console.log(`Configured mode:    ${config.transport}`);
  console.log(`USB Web (${config.usbHost}): ${usbWebOk ? 'ONLINE' : 'offline / disabled'}`);
  console.log(`SSH (${config.host} / ${config.usbHost}): ${sshHost ? `ONLINE (${config.user}@${sshHost})` : 'unreachable'}`);
  console.log(`rmapi (Cloud):      ${rmapiOk ? `FOUND (${config.rmapiPath})` : 'not configured'}`);
  console.log(`Active transport:   ${selected || 'NONE (tablet offline)'}`);
}

export async function main(args = []) {
  const config = getConfig();
  fs.mkdirSync(config.sinkFolder, { recursive: true });

  if (args.includes('--check')) {
    await runCheck(config);
    return;
  }

  if (args.includes('--once')) {
    const result = await processPendingFiles(config);
    log('INFO', `One-shot complete: ${result.uploadedCount} uploaded, ${result.pendingCount} remaining.`);
    return;
  }

  log('INFO', `Watching ${config.sinkFolder} (mode=${config.transport}, target="${config.folder}", action=${config.onUploadAction})`);

  let busy = false;
  let rerunRequested = false;
  let debounceTimer = null;

  const triggerSync = async () => {
    if (busy) {
      rerunRequested = true;
      return;
    }
    busy = true;
    try {
      await processPendingFiles(config);
    } catch (err) {
      log('ERROR', `Sync cycle error: ${err.message}`);
    } finally {
      busy = false;
      if (rerunRequested) {
        rerunRequested = false;
        scheduleSync();
      }
    }
  };

  const scheduleSync = () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void triggerSync();
    }, config.debounceMs);
  };

  // Initial scan on startup
  await triggerSync();

  // Real-time watcher (native Node.js fs.watch — no watchman needed)
  const watcher = fs.watch(config.sinkFolder, (_eventType, filename) => {
    if (!filename || filename === 'Uploaded' || filename.startsWith('.')) return;
    scheduleSync();
  });

  watcher.on('error', (err) => {
    log('ERROR', `fs.watch error: ${err.message}`);
  });

  // Periodic retry timer so files queued while tablet is offline sync automatically on reconnect
  const retryTimer = setInterval(() => {
    void triggerSync();
  }, config.retryIntervalMs);

  const shutdown = () => {
    log('INFO', 'Shutting down reMarkable-Sink...');
    watcher.close();
    clearInterval(retryTimer);
    if (debounceTimer) clearTimeout(debounceTimer);
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
