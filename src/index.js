import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CONVERTIBLE_EXTENSIONS,
  convertToPdf,
  findChromeBinary,
  findLibreOfficeBinary,
} from './converter.js';
import {
  probeRmapi,
  probeUsbWeb,
  resolveSshHost,
  uploadBatchViaRmapi,
  uploadBatchViaSsh,
  uploadViaUsbWeb,
} from './transports.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const IGNORED_DIRS = new Set(['Uploaded', '__MACOSX']);

function parseBool(val, fallback) {
  if (val === undefined || val === '') return fallback;
  return !['0', 'false', 'no', 'off'].includes(String(val).toLowerCase());
}

function getConfig() {
  const sinkFolder = process.env.SINK_FOLDER_PATH || path.join(REPO_ROOT, 'inbox');
  const allowedExts = (process.env.ALLOWED_EXTENSIONS || '.pdf,.epub,.html,.htm,.md,.markdown,.docx')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);

  const defaultRmapi = path.join(REPO_ROOT, 'bin', 'rmapi');
  const rmapiPath = (process.env.PATH_TO_RMAPI || (fs.existsSync(defaultRmapi) ? defaultRmapi : '')).trim();

  return {
    sinkFolder: path.resolve(sinkFolder),
    folder: (process.env.REMARKABLE_FOLDER ?? 'Sink').trim(),
    transport: (process.env.TRANSPORT || 'rmapi').trim().toLowerCase(),
    host: (process.env.REMARKABLE_HOST || 'remarkable.local').trim(),
    usbHost: (process.env.REMARKABLE_USB_HOST || '10.11.99.1').trim(),
    user: (process.env.REMARKABLE_USER || 'root').trim(),
    rmapiPath,
    onUploadAction: (process.env.ON_UPLOAD_ACTION || 'archive').trim().toLowerCase(),
    sshRestartXochitl: parseBool(process.env.SSH_RESTART_XOCHITL, true),
    preferUsbWeb: parseBool(process.env.PREFER_USB_WEB, false),
    allowedExts,
    maxFileSizeBytes: Number(process.env.MAX_FILE_SIZE_MB || 100) * 1024 * 1024,
    debounceMs: Number(process.env.DEBOUNCE_MS || 4000),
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

/**
 * Recursively collects eligible files from sinkFolder, preserving their relative subfolder chain.
 * Skips hidden directories, __MACOSX, and the top-level Uploaded/ archive directory.
 */
async function collectPendingItems(dir, config, subdirs = []) {
  const items = [];
  let entries;
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return items;
  }

  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const fullPath = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      if (subdirs.length === 0 && IGNORED_DIRS.has(entry.name)) continue;
      if (entry.name === '__MACOSX') continue;
      const nested = await collectPendingItems(fullPath, config, [...subdirs, entry.name]);
      items.push(...nested);
    } else if (entry.isFile()) {
      if (isEligibleFile(fullPath, config)) {
        const relPath = path.relative(config.sinkFolder, fullPath);
        items.push({ filePath: fullPath, relPath, subdirs });
      }
    }
  }

  return items;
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

/**
 * Removes empty subdirectories left behind after moving/deleting uploaded files.
 * Also strips stray Finder .DS_Store files inside otherwise-empty uploaded subfolders.
 */
async function pruneEmptyParents(startDir, rootDir) {
  let current = path.resolve(startDir);
  const root = path.resolve(rootDir);

  while (current !== root && current.startsWith(root + path.sep)) {
    let entries;
    try {
      entries = await fs.promises.readdir(current);
    } catch {
      break;
    }

    const realEntries = entries.filter((name) => name !== '.DS_Store');
    if (realEntries.length > 0) break;

    if (entries.includes('.DS_Store')) {
      await fs.promises.unlink(path.join(current, '.DS_Store')).catch(() => {});
    }
    try {
      await fs.promises.rmdir(current);
    } catch {
      break;
    }
    current = path.dirname(current);
  }
}

async function finalizeUploadedItem(item, config) {
  const { filePath, relPath, subdirs } = item;
  const parentDir = path.dirname(filePath);

  if (config.onUploadAction === 'delete') {
    await fs.promises.unlink(filePath);
    log('INFO', `Deleted local file after confirmed upload: ${relPath}`);
  } else {
    const archiveDir = path.join(config.sinkFolder, 'Uploaded', ...subdirs);
    await fs.promises.mkdir(archiveDir, { recursive: true });
    const base = path.basename(filePath);
    let dest = path.join(archiveDir, base);
    if (fs.existsSync(dest)) {
      const ext = path.extname(base);
      const stem = path.basename(base, ext);
      dest = path.join(archiveDir, `${stem}-${Date.now()}${ext}`);
    }
    await fs.promises.rename(filePath, dest);
    log('INFO', `Archived local file to ${path.relative(config.sinkFolder, dest)}`);
  }

  if (subdirs.length > 0) {
    await pruneEmptyParents(parentDir, config.sinkFolder);
  }
}

async function chooseTransport(config, hasSubfolders = false) {
  if (config.transport !== 'auto') return config.transport;

  // Prefer rmapi (Cloud) first: zero tablet restarts, full nested folder support, works anywhere
  if (config.rmapiPath && (await probeRmapi(config.rmapiPath)).authenticated) {
    return 'rmapi';
  }
  if (config.preferUsbWeb && !hasSubfolders && (await probeUsbWeb(config.usbHost))) {
    return 'usb-web';
  }
  if (await resolveSshHost(config)) {
    return 'ssh';
  }
  if (config.preferUsbWeb && (await probeUsbWeb(config.usbHost))) {
    return 'usb-web';
  }
  return null;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

async function acquireSyncLock(sinkFolder) {
  const lockPath = path.join(sinkFolder, '.sink.lock');
  try {
    const fd = await fs.promises.open(lockPath, 'wx');
    await fd.writeFile(String(process.pid));
    await fd.close();
    return async () => {
      await fs.promises.unlink(lockPath).catch(() => {});
    };
  } catch (err) {
    if (err.code === 'EEXIST') {
      try {
        const rawPid = await fs.promises.readFile(lockPath, 'utf8');
        const holderPid = Number.parseInt(rawPid.trim(), 10);
        const stat = await fs.promises.stat(lockPath);
        if (!isPidAlive(holderPid) || Date.now() - stat.mtimeMs > 180_000) {
          await fs.promises.unlink(lockPath).catch(() => {});
          return acquireSyncLock(sinkFolder);
        }
      } catch {
        return acquireSyncLock(sinkFolder);
      }
      return null;
    }
    throw err;
  }
}

async function prepareItemsForUpload(items) {
  const ready = [];
  const cleanups = [];
  let conversionFailures = 0;

  for (const item of items) {
    const ext = path.extname(item.filePath).toLowerCase();
    if (CONVERTIBLE_EXTENSIONS.has(ext)) {
      try {
        log('INFO', `Converting ${item.relPath} -> PDF...`);
        const { pdfPath, cleanup } = await convertToPdf(item.filePath);
        cleanups.push(cleanup);
        ready.push({ ...item, uploadPath: pdfPath, convertedFrom: ext });
      } catch (err) {
        conversionFailures++;
        log('ERROR', `Failed to convert ${item.relPath} to PDF: ${err.message}`);
      }
    } else {
      ready.push({ ...item, uploadPath: item.filePath });
    }
  }

  return { ready, cleanups, conversionFailures };
}

async function processPendingFiles(config) {
  const releaseLock = await acquireSyncLock(config.sinkFolder);
  if (!releaseLock) {
    log('INFO', 'Another reMarkable-Sink instance is currently syncing; skipping overlapping cycle.');
    return { uploadedCount: 0, pendingCount: 0 };
  }

  try {
    return await processPendingFilesUnlocked(config);
  } finally {
    await releaseLock();
  }
}

async function processPendingFilesUnlocked(config) {
  const candidates = await collectPendingItems(config.sinkFolder, config);
  if (candidates.length === 0) return { uploadedCount: 0, pendingCount: 0 };

  // Ensure files have finished writing
  const stableItems = [];
  for (const item of candidates) {
    try {
      if (await waitForFileStability(item.filePath)) {
        stableItems.push(item);
      }
    } catch {
      // File disappeared before upload
    }
  }
  if (stableItems.length === 0) return { uploadedCount: 0, pendingCount: 0 };

  const hasSubfolders = stableItems.some((item) => item.subdirs.length > 0);
  const activeTransport = await chooseTransport(config, hasSubfolders);
  if (!activeTransport) {
    log(
      'WARN',
      `No active transport available (${stableItems.length} file(s) safely queued in ${config.sinkFolder}). Will retry automatically.`,
    );
    return { uploadedCount: 0, pendingCount: stableItems.length };
  }

  // Pre-check rmapi auth before burning time converting files
  if (activeTransport === 'rmapi') {
    const status = await probeRmapi(config.rmapiPath);
    if (!status.installed) {
      log('ERROR', `rmapi binary not found at "${config.rmapiPath}".`);
      return { uploadedCount: 0, pendingCount: stableItems.length };
    }
    if (!status.authenticated) {
      log(
        'WARN',
        `rmapi is not logged in yet. Run "${config.rmapiPath}" once in Terminal and enter your 8-character code from https://my.remarkable.com/device/browser/connect`,
      );
      return { uploadedCount: 0, pendingCount: stableItems.length };
    }
  }

  const { ready, cleanups, conversionFailures } = await prepareItemsForUpload(stableItems);
  let uploadedCount = 0;

  try {
    if (ready.length === 0) {
      return { uploadedCount: 0, pendingCount: stableItems.length };
    }

    log('INFO', `Uploading ${ready.length} file(s) via [${activeTransport}]...`);

    if (activeTransport === 'rmapi') {
      const { uploaded, failed } = await uploadBatchViaRmapi(ready, config);
      for (const item of uploaded) {
        const suffix = item.convertedFrom ? ` (converted from ${item.convertedFrom})` : '';
        log('INFO', `Uploaded via rmapi -> "/${item.remotePath}": ${item.relPath}${suffix}`);
        await finalizeUploadedItem(item, config);
        uploadedCount++;
      }
      for (const item of failed) {
        log('ERROR', `Failed to upload ${item.relPath} via rmapi: ${item.error.message}`);
      }
    } else if (activeTransport === 'usb-web') {
      if (hasSubfolders) {
        log('WARN', 'USB Web Interface uploads are flat (subfolder hierarchy requires rmapi or ssh transport).');
      }
      for (const item of ready) {
        try {
          await uploadViaUsbWeb(item.uploadPath, config);
          const suffix = item.convertedFrom ? ` (converted from ${item.convertedFrom})` : '';
          log('INFO', `Uploaded via USB Web Interface: ${item.relPath}${suffix}`);
          await finalizeUploadedItem(item, config);
          uploadedCount++;
        } catch (err) {
          log('ERROR', `Failed to upload ${item.relPath} via usb-web: ${err.message}`);
        }
      }
    } else if (activeTransport === 'ssh') {
      const { host, uploaded, failed } = await uploadBatchViaSsh(ready, config);
      for (const item of uploaded) {
        const suffix = item.convertedFrom ? ` (converted from ${item.convertedFrom})` : '';
        log(
          'INFO',
          `Uploaded via SSH (${host}) -> "${item.remotePath}" [${item.uuid}]: ${item.relPath}${suffix}`,
        );
        await finalizeUploadedItem(item, config);
        uploadedCount++;
      }
      for (const item of failed) {
        log('ERROR', `Failed to upload ${item.relPath} via ssh: ${item.error.message}`);
      }
    } else {
      throw new Error(`Unknown TRANSPORT="${activeTransport}". Use rmapi, auto, ssh, or usb-web.`);
    }
  } finally {
    await Promise.all(cleanups.map((fn) => fn()));
  }

  return { uploadedCount, pendingCount: stableItems.length - uploadedCount + (conversionFailures ? 0 : 0) };
}

async function runCheck(config) {
  fs.mkdirSync(config.sinkFolder, { recursive: true });
  const rmapiStatus = await probeRmapi(config.rmapiPath);
  const usbWebOk = await probeUsbWeb(config.usbHost);
  const sshHost = await resolveSshHost(config);
  const chromeBin = findChromeBinary();
  const sofficeBin = findLibreOfficeBinary();

  let selected = config.transport;
  if (selected === 'auto') {
    if (rmapiStatus.authenticated) selected = 'rmapi';
    else if (config.preferUsbWeb && usbWebOk) selected = 'usb-web';
    else if (sshHost) selected = 'ssh';
    else selected = null;
  }

  console.log('reMarkable-Sink Configuration Check');
  console.log('-----------------------------------');
  console.log(`Sink folder:        ${config.sinkFolder}`);
  console.log(`Target folder:      ${config.folder || '(root)'}`);
  console.log(`Subfolder support:  recursive (rmapi / ssh)`);
  console.log(`Allowed types:      ${config.allowedExts.join(', ')}`);
  const docxEngine = sofficeBin ? `LibreOffice (${sofficeBin})` : 'built-in OOXML -> Chrome (full color & diagrams)';
  console.log(`PDF Converter:      ${chromeBin ? `READY (${chromeBin})` : 'MISSING Chrome'}`);
  console.log(`DOCX Engine:        ${docxEngine}`);
  console.log(`Post-upload action: ${config.onUploadAction}`);
  console.log(`Configured mode:    ${config.transport}`);
  console.log(
    `rmapi (Cloud):      ${
      !rmapiStatus.installed
        ? 'not installed'
        : rmapiStatus.authenticated
          ? `ONLINE & AUTHENTICATED (${config.rmapiPath})`
          : `INSTALLED — NEEDS ONE-TIME LOGIN (run: ${config.rmapiPath})`
    }`,
  );
  console.log(`USB Web (${config.usbHost}): ${usbWebOk ? 'ONLINE' : 'offline / disabled'}`);
  console.log(`SSH (${config.host} / ${config.usbHost}): ${sshHost ? `ONLINE (${config.user}@${sshHost})` : 'unreachable'}`);
  console.log(`Active transport:   ${selected || 'NONE'}`);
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

  log(
    'INFO',
    `Watching ${config.sinkFolder} recursively (mode=${config.transport}, target="${config.folder}", action=${config.onUploadAction})`,
  );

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

  // Real-time recursive watcher (native macOS FSEvents via Node.js fs.watch — no watchman needed)
  const watcher = fs.watch(config.sinkFolder, { recursive: true }, (_eventType, filename) => {
    if (!filename) return;
    const firstPart = filename.split(path.sep)[0];
    if (IGNORED_DIRS.has(firstPart) || firstPart.startsWith('.')) return;
    scheduleSync();
  });

  watcher.on('error', (err) => {
    log('ERROR', `fs.watch error: ${err.message}`);
  });

  // Periodic retry timer so queued files sync automatically once online / authenticated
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
