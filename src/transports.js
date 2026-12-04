import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const XOCHITL_DIR = '/home/root/.local/share/remarkable/xochitl';

function sshBaseArgs(connectTimeout = 5) {
  return [
    '-4',
    '-o', 'BatchMode=yes',
    '-o', `ConnectTimeout=${connectTimeout}`,
    '-o', 'StrictHostKeyChecking=accept-new',
  ];
}

async function runCmd(bin, args, timeoutMs = 60_000) {
  const { stdout, stderr } = await execFileAsync(bin, args, {
    timeout: timeoutMs,
    maxBuffer: 10 * 1024 * 1024,
  });
  return { stdout: stdout.trim(), stderr: stderr.trim() };
}

/**
 * Checks if the tablet's built-in USB Web Interface (http://10.11.99.1) is reachable.
 */
export async function probeUsbWeb(usbHost) {
  try {
    const res = await fetch(`http://${usbHost}/documents/`, {
      method: 'GET',
      signal: AbortSignal.timeout(1500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Uploads a single PDF/EPUB via the reMarkable built-in USB Web Interface.
 * Instant ingestion by xochitl with zero service restart (flat upload; no subfolder creation).
 */
export async function uploadViaUsbWeb(filePath, { usbHost }) {
  const fileName = path.basename(filePath);
  const buffer = await fs.promises.readFile(filePath);
  const mime = fileName.toLowerCase().endsWith('.epub')
    ? 'application/epub+zip'
    : 'application/pdf';

  const form = new FormData();
  form.append('file', new Blob([buffer], { type: mime }), fileName);

  const res = await fetch(`http://${usbHost}/upload`, {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(60_000),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`USB Web upload failed (HTTP ${res.status}): ${body}`);
  }
}

/**
 * Finds the first reachable SSH target (prefers remarkable.local, falls back to USB IP).
 */
export async function resolveSshHost({ host, usbHost, user }) {
  const candidates = [...new Set([host, usbHost].filter(Boolean))];
  for (const candidate of candidates) {
    try {
      await runCmd('ssh', [...sshBaseArgs(3), `${user}@${candidate}`, 'true'], 5000);
      return candidate;
    } catch {
      // try next candidate
    }
  }
  return null;
}

/**
 * Finds or creates a single folder (CollectionType) under parentUuid in xochitl.
 */
async function ensureRemoteFolderUnderParent(target, folderName, parentUuid) {
  const b64Name = Buffer.from(folderName, 'utf8').toString('base64');
  const findScript = `
TARGET_NAME=$(printf '%s' '${b64Name}' | base64 -d)
TARGET_PARENT='${parentUuid}'
for f in ${XOCHITL_DIR}/*.metadata; do
  [ -f "$f" ] || continue
  if grep -q '"type":[[:space:]]*"CollectionType"' "$f" && \
     grep -q "\\"parent\\":[[:space:]]*\\"\${TARGET_PARENT}\\"" "$f" && \
     ! grep -q '"deleted":[[:space:]]*true' "$f"; then
    vname=$(sed -n 's/.*"visibleName":[[:space:]]*"\\([^"]*\\)".*/\\1/p' "$f" | head -n 1)
    if [ "$vname" = "$TARGET_NAME" ]; then
      base=$(basename "$f" .metadata)
      echo "$base"
      exit 0
    fi
  fi
done
`;

  const { stdout } = await runCmd('ssh', [...sshBaseArgs(5), target, findScript], 15_000);
  if (stdout) return stdout.split(/\r?\n/)[0].trim();

  // Folder doesn't exist yet — create it
  const folderUuid = crypto.randomUUID();
  const now = String(Date.now());
  const metadata = JSON.stringify(
    {
      createdTime: now,
      lastModified: now,
      new: false,
      parent: parentUuid,
      pinned: false,
      source: '',
      type: 'CollectionType',
      visibleName: folderName,
    },
    null,
    4,
  );

  const metaB64 = Buffer.from(metadata + '\n', 'utf8').toString('base64');
  const createScript = `
printf '%s' '${metaB64}' | base64 -d > "${XOCHITL_DIR}/${folderUuid}.metadata"
printf '{}\n' > "${XOCHITL_DIR}/${folderUuid}.content"
`;
  await runCmd('ssh', [...sshBaseArgs(5), target, createScript], 15_000);
  return folderUuid;
}

/**
 * Ensures an entire nested folder path (e.g. ["Sink", "Research", "2026"]) exists on the tablet,
 * returning the leaf folder UUID (or "" for root).
 */
async function ensureRemoteFolderPath(target, folderSegments, cache) {
  let parentUuid = '';
  for (const segment of folderSegments) {
    if (!segment) continue;
    const cacheKey = `${parentUuid}/${segment}`;
    if (cache.has(cacheKey)) {
      parentUuid = cache.get(cacheKey);
      continue;
    }
    parentUuid = await ensureRemoteFolderUnderParent(target, segment, parentUuid);
    cache.set(cacheKey, parentUuid);
  }
  return parentUuid;
}

function buildRemoteSegments(baseFolder, relSubdirs = []) {
  const baseParts = (baseFolder || '')
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);
  return [...baseParts, ...relSubdirs.filter(Boolean)];
}

/**
 * Uploads a batch of items ({ filePath, relPath, subdirs }) directly to xochitl over SSH/SCP,
 * preserving nested folder hierarchy, and restarts xochitl once per batch.
 * Works over both Wi-Fi (remarkable.local) and USB (10.11.99.1).
 */
export async function uploadBatchViaSsh(items, config) {
  const reachableHost = await resolveSshHost(config);
  if (!reachableHost) {
    throw new Error(
      `Tablet unreachable over SSH (tried ${[config.host, config.usbHost].filter(Boolean).join(', ')})`,
    );
  }

  const target = `${config.user}@${reachableHost}`;
  const folderCache = new Map();
  const uploaded = [];
  const failed = [];

  for (const item of items) {
    const sourceToUpload = item.uploadPath || item.filePath;
    const { subdirs = [] } = item;
    const ext = path.extname(sourceToUpload).toLowerCase();
    const fileType = ext === '.epub' ? 'epub' : 'pdf';
    const visibleName = path.basename(sourceToUpload, ext);
    const uuid = crypto.randomUUID();
    const now = String(Date.now());
    const remoteSegments = buildRemoteSegments(config.folder, subdirs);

    try {
      const parentUuid = await ensureRemoteFolderPath(target, remoteSegments, folderCache);

      const metadata = JSON.stringify(
        {
          createdTime: now,
          lastModified: now,
          new: true,
          parent: parentUuid,
          pinned: false,
          source: '',
          type: 'DocumentType',
          visibleName,
        },
        null,
        4,
      );

      const content = JSON.stringify(
        {
          extraMetadata: {},
          fileType,
          fontName: '',
          formatVersion: 2,
          lineHeight: -1,
          orientation: 'portrait',
          pageCount: 0,
          textScale: 1,
          zoomMode: 'bestFit',
        },
        null,
        4,
      );

      // 1. Copy the document binary via scp
      await runCmd(
        'scp',
        [
          ...sshBaseArgs(5),
          '-q',
          sourceToUpload,
          `${target}:${XOCHITL_DIR}/${uuid}.${fileType}`,
        ],
        120_000,
      );

      // 2. Write matching .metadata and .content (avoid 0-byte .pagedata which triggers empty-hash warnings in rm-sync)
      const metaB64 = Buffer.from(metadata + '\n', 'utf8').toString('base64');
      const contentB64 = Buffer.from(content + '\n', 'utf8').toString('base64');
      const writeMetaCmd = `
printf '%s' '${metaB64}' | base64 -d > "${XOCHITL_DIR}/${uuid}.metadata"
printf '%s' '${contentB64}' | base64 -d > "${XOCHITL_DIR}/${uuid}.content"
`;
      await runCmd('ssh', [...sshBaseArgs(5), target, writeMetaCmd], 15_000);
      uploaded.push({
        ...item,
        uuid,
        host: reachableHost,
        remotePath: remoteSegments.join('/') || '/',
      });
    } catch (err) {
      // Clean up any partial files for this UUID on failure
      await runCmd(
        'ssh',
        [...sshBaseArgs(5), target, `rm -f "${XOCHITL_DIR}/${uuid}."*`],
        10_000,
      ).catch(() => {});
      failed.push({ ...item, error: err });
    }
  }

  if (uploaded.length > 0 && config.sshRestartXochitl) {
    try {
      await runCmd('ssh', [...sshBaseArgs(5), target, 'systemctl restart xochitl'], 20_000);
    } catch (err) {
      // Retry once if systemd canceled a concurrent restart job
      await new Promise((r) => setTimeout(r, 1500));
      try {
        await runCmd('ssh', [...sshBaseArgs(5), target, 'systemctl restart xochitl'], 20_000);
      } catch (retryErr) {
        console.warn(`[WARN] Uploaded successfully, but xochitl restart returned: ${retryErr.message}`);
      }
    }
  }

  return { host: reachableHost, uploaded, failed };
}

/**
 * Checks whether ddvk/rmapi binary exists and is authenticated with reMarkable Cloud.
 */
export async function probeRmapi(rmapiPath) {
  if (!rmapiPath || !fs.existsSync(rmapiPath)) {
    return { installed: false, authenticated: false, error: 'binary not found' };
  }
  try {
    await runCmd(rmapiPath, ['-ni', 'ls', '/'], 15_000);
    return { installed: true, authenticated: true };
  } catch (err) {
    const msg = (err.stderr || err.stdout || err.message || '').trim();
    return { installed: true, authenticated: false, error: msg };
  }
}

/**
 * Uploads a batch of items ({ uploadPath, filePath, relPath, subdirs }) via ddvk/rmapi (Cloud sync),
 * creating nested remote folders as needed. Zero tablet restarts!
 */
export async function uploadBatchViaRmapi(items, config) {
  if (!config.rmapiPath || !fs.existsSync(config.rmapiPath)) {
    throw new Error(`rmapi binary not found at PATH_TO_RMAPI="${config.rmapiPath || ''}"`);
  }

  const createdDirs = new Set();
  const uploaded = [];
  const failed = [];

  for (const item of items) {
    const sourceToUpload = item.uploadPath || item.filePath;
    const remoteSegments = buildRemoteSegments(config.folder, item.subdirs);
    let current = '';
    for (const seg of remoteSegments) {
      current += `/${seg}`;
      if (!createdDirs.has(current)) {
        await runCmd(config.rmapiPath, ['-ni', 'mkdir', current], 30_000).catch(() => {});
        createdDirs.add(current);
      }
    }
    const remoteDir = current || '/';

    try {
      await runCmd(config.rmapiPath, ['-ni', 'put', '--force', sourceToUpload, remoteDir], 180_000);
      uploaded.push({ ...item, remotePath: remoteSegments.join('/') || '/' });
    } catch (err) {
      const detail = (err.stderr || err.stdout || err.message || '').trim();
      failed.push({ ...item, error: new Error(detail) });
    }
  }

  return { uploaded, failed };
}
