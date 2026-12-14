import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { convertDocxToHtml } from './docx.js';

const execFileAsync = promisify(execFile);

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
].filter(Boolean);

const SOFFICE_CANDIDATES = [
  process.env.SOFFICE_PATH,
  '/Applications/LibreOffice.app/Contents/MacOS/soffice',
  '/opt/homebrew/bin/soffice',
  '/usr/local/bin/soffice',
].filter(Boolean);

export const CONVERTIBLE_EXTENSIONS = new Set(['.html', '.htm', '.md', '.markdown', '.docx']);

export function findChromeBinary() {
  for (const p of CHROME_CANDIDATES) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

export function findLibreOfficeBinary() {
  for (const p of SOFFICE_CANDIDATES) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function escapeHtml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderInlineMarkdown(text) {
  let out = escapeHtml(text);
  // Inline code first (protect inner content)
  const codeSlots = [];
  out = out.replace(/`([^`]+)`/g, (_m, code) => {
    const idx = codeSlots.length;
    codeSlots.push(`<code>${code}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });

  // Images ![alt](src)
  out = out.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, '<img alt="$1" src="$2" />');
  // Links [label](url)
  out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>');
  // Bold + italic
  out = out.replace(/\*\*\*([^*]+)\*\*\*/g, '<strong><em>$1</em></strong>');
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/__([^_]+)__/g, '<strong>$1</strong>');
  out = out.replace(/\*([^*]+)\*/g, '<em>$1</em>');
  out = out.replace(/(^|[\s(])_([^_]+)_(?=$|[\s).,!?:;])/g, '$1<em>$2</em>');
  out = out.replace(/~~([^~]+)~~/g, '<del>$1</del>');

  // Restore inline code
  out = out.replace(/\u0000CODE(\d+)\u0000/g, (_m, idx) => codeSlots[Number(idx)]);
  return out;
}

function markdownToHtmlBody(md) {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  const html = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Blank line
    if (!line.trim()) {
      i++;
      continue;
    }

    // Fenced code block
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (fenceMatch) {
      const fenceChar = fenceMatch[1][0];
      const fenceLen = fenceMatch[1].length;
      const lang = fenceMatch[2].trim();
      const codeLines = [];
      i++;
      while (i < lines.length) {
        const closeRe = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
        if (closeRe.test(lines[i])) {
          i++;
          break;
        }
        codeLines.push(lines[i]);
        i++;
      }
      html.push(
        `<pre><code${lang ? ` class="lang-${escapeHtml(lang)}"` : ''}>${escapeHtml(codeLines.join('\n'))}</code></pre>`,
      );
      continue;
    }

    // ATX Headings
    const headingMatch = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      html.push(`<h${level}>${renderInlineMarkdown(headingMatch[2])}</h${level}>`);
      i++;
      continue;
    }

    // Horizontal rule
    if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
      html.push('<hr />');
      i++;
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i++;
      }
      html.push(`<blockquote>${markdownToHtmlBody(quoteLines.join('\n'))}</blockquote>`);
      continue;
    }

    // Pipe table
    if (
      line.includes('|') &&
      i + 1 < lines.length &&
      /^\s*\|?[\s:?-]+(?:\|[\s:?-]+)+\|?\s*$/.test(lines[i + 1])
    ) {
      const parseRow = (row) =>
        row
          .trim()
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split('|')
          .map((c) => c.trim());

      const headers = parseRow(line);
      i += 2; // skip header + separator
      const rows = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        rows.push(parseRow(lines[i]));
        i++;
      }

      const thead = `<thead><tr>${headers.map((h) => `<th>${renderInlineMarkdown(h)}</th>`).join('')}</tr></thead>`;
      const tbody = `<tbody>${rows
        .map((r) => `<tr>${r.map((c) => `<td>${renderInlineMarkdown(c)}</td>`).join('')}</tr>`)
        .join('')}</tbody>`;
      html.push(`<table>${thead}${tbody}</table>`);
      continue;
    }

    // Unordered or ordered list
    const ulMatch = line.match(/^\s*[-*+]\s+(.*)$/);
    const olMatch = line.match(/^\s*\d+\.\s+(.*)$/);
    if (ulMatch || olMatch) {
      const isOrdered = Boolean(olMatch);
      const tag = isOrdered ? 'ol' : 'ul';
      const itemRe = isOrdered ? /^\s*\d+\.\s+(.*)$/ : /^\s*[-*+]\s+(.*)$/;
      const items = [];
      while (i < lines.length) {
        const m = lines[i].match(itemRe);
        if (!m) break;
        let content = m[1];
        // Task list checkbox support
        if (/^\[[ xX]\]\s+/.test(content)) {
          const checked = /^\[[xX]\]/.test(content);
          content = `${checked ? '☑' : '☐'} ${content.replace(/^\[[ xX]\]\s+/, '')}`;
        }
        items.push(`<li>${renderInlineMarkdown(content)}</li>`);
        i++;
      }
      html.push(`<${tag}>${items.join('')}</${tag}>`);
      continue;
    }

    // Paragraph (gather contiguous non-structural lines)
    const paraLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\s*(#{1,6}\s|>|[-*+]\s|\d+\.\s|`{3,}|~{3,})/.test(lines[i])
    ) {
      paraLines.push(lines[i].trim());
      i++;
    }
    html.push(`<p>${renderInlineMarkdown(paraLines.join(' '))}</p>`);
  }

  return html.join('\n');
}

const PRINT_CSS = `
@page {
  size: A4;
  margin: 18mm 16mm;
}
* {
  -webkit-print-color-adjust: exact !important;
  print-color-adjust: exact !important;
}
body {
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  font-size: 11pt;
  line-height: 1.55;
  color: #111827;
  max-width: 100%;
  word-wrap: break-word;
  overflow-wrap: break-word;
}
h1, h2, h3, h4 {
  color: #0f172a;
  line-height: 1.25;
  margin-top: 1.2em;
  margin-bottom: 0.45em;
  page-break-after: avoid;
  break-after: avoid;
}
h1 { font-size: 20pt; border-bottom: 1.5px solid #cbd5e1; padding-bottom: 6px; }
h2 { font-size: 15pt; border-bottom: 1px solid #e2e8f0; padding-bottom: 4px; }
h3 { font-size: 12.5pt; }
p { margin: 0.6em 0; }
a { color: #1d4ed8; text-decoration: underline; }
code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 9.5pt;
  background: #f1f5f9;
  padding: 1px 4px;
  border-radius: 3px;
}
pre {
  background: #f8fafc;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  padding: 10px 12px;
  overflow-x: auto;
  white-space: pre-wrap;
  word-break: break-word;
  page-break-inside: avoid;
  break-inside: avoid;
}
pre code { background: none; padding: 0; font-size: 8.8pt; }
blockquote {
  border-left: 3.5px solid #3b82f6;
  background: #f8fafc;
  margin: 0.8em 0;
  padding: 6px 12px;
  color: #334155;
}
table {
  width: 100%;
  border-collapse: collapse;
  margin: 0.9em 0;
  font-size: 9.5pt;
  page-break-inside: avoid;
  break-inside: avoid;
}
th, td {
  border: 1px solid #cbd5e1;
  padding: 6px 8px;
  text-align: left;
  vertical-align: top;
}
th { background: #f1f5f9; font-weight: 600; }
img { max-width: 100%; height: auto; }
hr { border: none; border-top: 1px solid #cbd5e1; margin: 1.2em 0; }
`;

async function printHtmlFileToPdf(htmlPath, outPdfPath) {
  const chrome = findChromeBinary();
  if (!chrome) {
    throw new Error(
      'Google Chrome (or Chromium/Brave/Edge) not found. Install Chrome or set CHROME_PATH in .env.',
    );
  }

  const fileUrl = pathToFileURL(htmlPath).href;
  const chromeProfileDir = path.join(path.dirname(outPdfPath), '.chrome-profile');
  await fs.promises.mkdir(chromeProfileDir, { recursive: true });

  await execFileAsync(
    chrome,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--no-pdf-header-footer',
      '--virtual-time-budget=10000',
      `--user-data-dir=${chromeProfileDir}`,
      `--print-to-pdf=${outPdfPath}`,
      fileUrl,
    ],
    { timeout: 120_000, maxBuffer: 10 * 1024 * 1024 },
  );

  if (!fs.existsSync(outPdfPath) || fs.statSync(outPdfPath).size === 0) {
    throw new Error(`Chrome failed to generate PDF for ${path.basename(htmlPath)}`);
  }
}

async function convertDocxViaLibreOffice(sofficeBin, sourcePath, tmpDir, outPdfPath) {
  const profileDir = path.join(tmpDir, 'lo-profile');
  await fs.promises.mkdir(profileDir, { recursive: true });
  const profileUrl = pathToFileURL(profileDir).href;

  await execFileAsync(
    sofficeBin,
    [
      '--headless',
      '--nologo',
      '--nodefault',
      '--nofirststartwizard',
      `-env:UserInstallation=${profileUrl}`,
      '--convert-to',
      'pdf',
      '--outdir',
      tmpDir,
      sourcePath,
    ],
    { timeout: 120_000, maxBuffer: 10 * 1024 * 1024 },
  );

  if (!fs.existsSync(outPdfPath) || fs.statSync(outPdfPath).size === 0) {
    throw new Error(`LibreOffice failed to generate PDF for ${path.basename(sourcePath)}`);
  }
}

/**
 * Converts a .html, .htm, .md, .markdown, or .docx file to a temporary .pdf file.
 * Returns { pdfPath, cleanup } where cleanup() deletes the temporary directory.
 */
export async function convertToPdf(sourcePath) {
  const ext = path.extname(sourcePath).toLowerCase();
  const baseName = path.basename(sourcePath, ext);
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rm-sink-pdf-'));
  const outPdfPath = path.join(tmpDir, `${baseName}.pdf`);

  const cleanup = async () => {
    await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  };

  try {
    if (ext === '.html' || ext === '.htm') {
      await printHtmlFileToPdf(sourcePath, outPdfPath);
    } else if (ext === '.md' || ext === '.markdown') {
      const mdContent = await fs.promises.readFile(sourcePath, 'utf8');
      const body = markdownToHtmlBody(mdContent);
      const htmlDoc = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(baseName)}</title>
  <style>${PRINT_CSS}</style>
</head>
<body>${body}</body>
</html>`;
      const tmpHtml = path.join(tmpDir, `${baseName}.html`);
      await fs.promises.writeFile(tmpHtml, htmlDoc, 'utf8');
      await printHtmlFileToPdf(tmpHtml, outPdfPath);
    } else if (ext === '.docx') {
      const mode = (process.env.DOCX_CONVERTER || 'auto').trim().toLowerCase();
      const sofficeBin = mode !== 'ooxml' ? findLibreOfficeBinary() : null;

      if (sofficeBin && (mode === 'auto' || mode === 'soffice')) {
        await convertDocxViaLibreOffice(sofficeBin, sourcePath, tmpDir, outPdfPath);
      } else {
        const { htmlPath } = await convertDocxToHtml(sourcePath, tmpDir, baseName);
        await printHtmlFileToPdf(htmlPath, outPdfPath);
      }
    } else {
      throw new Error(`Unsupported conversion extension: ${ext}`);
    }

    return { pdfPath: outPdfPath, cleanup };
  } catch (err) {
    await cleanup();
    throw err;
  }
}
