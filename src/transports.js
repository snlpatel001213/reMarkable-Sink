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
 * Instant ingestion by xochitl with zero service restart.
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
 * Finds or creates a top-level folder (CollectionType) in xochitl and returns its UUID.
 */
async function ensureRemoteFolder(target, folderName) {
  if (!folderName) return '';

  // Safely pass folder name via base64 to avoid shell quoting issues
  const b64Name = Buffer.from(folderName, 'utf8').toString('base64');
  const findScript = `
TARGET_NAME=$(printf '%s' '${b64Name}' | base64 -d)
for f in ${XOCHITL_DIR}/*.metadata; do
  [ -f "$f" ] || continue
  if grep -q '"type":[[:space:]]*"CollectionType"' "$f" && \
     grep -q '"parent":[[:space:]]*""' "$f" && \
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
      parent: '',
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
 * Uploads a batch of PDF/EPUB files directly to xochitl over SSH/SCP and restarts xochitl once.
 * Works over both Wi-Fi (remarkable.local) and USB (10.11.99.1).
 */
export async function uploadBatchViaSsh(filePaths, config) {
  const reachableHost = await resolveSshHost(config);
  if (!reachableHost) {
    throw new Error(
      `Tablet unreachable over SSH (tried ${[config.host, config.usbHost].filter(Boolean).join(', ')})`,
    );
  }

  const target = `${config.user}@${reachableHost}`;
  const parentUuid = await ensureRemoteFolder(target, config.folder);
  const uploaded = [];
  const failed = [];

  for (const filePath of filePaths) {
    const ext = path.extname(filePath).toLowerCase();
    const fileType = ext === '.epub' ? 'epub' : 'pdf';
    const visibleName = path.basename(filePath, ext);
    const uuid = crypto.randomUUID();
    const now = String(Date.now());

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

    try {
      // 1. Copy the document binary via scp
      await runCmd(
        'scp',
        [
          ...sshBaseArgs(5),
          '-q',
          filePath,
          `${target}:${XOCHITL_DIR}/${uuid}.${fileType}`,
        ],
        120_000,
      );

      // 2. Write matching .metadata, .content, and .pagedata atomically
      const metaB64 = Buffer.from(metadata + '\n', 'utf8').toString('base64');
      const contentB64 = Buffer.from(content + '\n', 'utf8').toString('base64');
      const writeMetaCmd = `
printf '%s' '${metaB64}' | base64 -d > "${XOCHITL_DIR}/${uuid}.metadata"
printf '%s' '${contentB64}' | base64 -d > "${XOCHITL_DIR}/${uuid}.content"
: > "${XOCHITL_DIR}/${uuid}.pagedata"
`;
      await runCmd('ssh', [...sshBaseArgs(5), target, writeMetaCmd], 15_000);
      uploaded.push({ filePath, uuid, host: reachableHost });
    } catch (err) {
      // Clean up any partial files for this UUID on failure
      await runCmd(
        'ssh',
        [...sshBaseArgs(5), target, `rm -f "${XOCHITL_DIR}/${uuid}."*`],
        10_000,
      ).catch(() => {});
      failed.push({ filePath, error: err });
    }
  }

  if (uploaded.length > 0 && config.sshRestartXochitl) {
    await runCmd('ssh', [...sshBaseArgs(5), target, 'systemctl restart xochitl'], 20_000);
  }

  return { host: reachableHost, uploaded, failed };
}

/**
 * Uploads a batch of files via ddvk/rmapi (Cloud sync).
 */
export async function uploadBatchViaRmapi(filePaths, config) {
  if (!config.rmapiPath || !fs.existsSync(config.rmapiPath)) {
    throw new Error(`rmapi binary not found at PATH_TO_RMAPI="${config.rmapiPath || ''}"`);
  }

  const remoteDir = config.folder ? `/${config.folder.replace(/^\/+/, '')}` : '/';
  if (remoteDir !== '/') {
    // Ensure target folder exists (ignore error if already exists)
    await runCmd(config.rmapiPath, ['mkdir', remoteDir], 30_000).catch(() => {});
  }

  const uploaded = [];
  const failed = [];

  for (const filePath of filePaths) {
    try {
      await runCmd(config.rmapiPath, ['put', filePath, remoteDir], 120_000);
      uploaded.push({ filePath });
    } catch (err) {
      failed.push({ filePath, error: err });
    }
  }

  return { uploaded, failed };
}
