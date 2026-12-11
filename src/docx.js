import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

// ============================================================================
// Lightweight, spec-compliant XML DOM parser (zero dependencies)
// ============================================================================

function decodeXmlEntities(str) {
  if (!str || !str.includes('&')) return str;
  return str.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (m, entity) => {
    switch (entity) {
      case 'amp': return '&';
      case 'lt': return '<';
      case 'gt': return '>';
      case 'quot': return '"';
      case 'apos': return "'";
      default:
        if (entity.startsWith('#x') || entity.startsWith('#X')) {
          const cp = Number.parseInt(entity.slice(2), 16);
          return Number.isFinite(cp) ? String.fromCodePoint(cp) : m;
        }
        if (entity.startsWith('#')) {
          const cp = Number.parseInt(entity.slice(1), 10);
          return Number.isFinite(cp) ? String.fromCodePoint(cp) : m;
        }
        return m;
    }
  });
}

function localName(tag) {
  const idx = tag.indexOf(':');
  return idx === -1 ? tag : tag.slice(idx + 1);
}

function parseXml(xml) {
  const root = { tag: '#document', local: '#document', attrs: {}, children: [], text: '' };
  const stack = [root];
  const len = xml.length;
  let i = 0;

  while (i < len) {
    const lt = xml.indexOf('<', i);
    if (lt === -1) {
      if (i < len) {
        const txt = decodeXmlEntities(xml.slice(i));
        if (txt) stack[stack.length - 1].children.push({ tag: '#text', local: '#text', text: txt });
      }
      break;
    }

    if (lt > i) {
      const txt = decodeXmlEntities(xml.slice(i, lt));
      if (txt) stack[stack.length - 1].children.push({ tag: '#text', local: '#text', text: txt });
    }

    // Comment
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }

    // CDATA
    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      const data = end === -1 ? xml.slice(lt + 9) : xml.slice(lt + 9, end);
      if (data) stack[stack.length - 1].children.push({ tag: '#text', local: '#text', text: data });
      i = end === -1 ? len : end + 3;
      continue;
    }

    // Processing instruction
    if (xml.startsWith('<?', lt)) {
      const end = xml.indexOf('?>', lt + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }

    // DOCTYPE or other declaration
    if (xml.startsWith('<!', lt)) {
      const end = xml.indexOf('>', lt + 2);
      i = end === -1 ? len : end + 1;
      continue;
    }

    // Closing tag
    if (xml[lt + 1] === '/') {
      const gt = xml.indexOf('>', lt + 2);
      const closeName = gt === -1 ? '' : xml.slice(lt + 2, gt).trim();
      for (let s = stack.length - 1; s >= 1; s--) {
        if (stack[s].tag === closeName || stack[s].local === localName(closeName)) {
          stack.length = s;
          break;
        }
      }
      i = gt === -1 ? len : gt + 1;
      continue;
    }

    // Opening or self-closing tag
    let pos = lt + 1;
    while (pos < len && !/[\s/>]/.test(xml[pos])) pos++;
    const tag = xml.slice(lt + 1, pos);
    const attrs = {};
    let selfClosing = false;

    while (pos < len) {
      while (pos < len && /\s/.test(xml[pos])) pos++;
      if (pos >= len) break;
      if (xml[pos] === '/') {
        selfClosing = true;
        pos++;
        if (xml[pos] === '>') pos++;
        break;
      }
      if (xml[pos] === '>') {
        pos++;
        break;
      }

      const attrStart = pos;
      while (pos < len && !/[\s=/>]/.test(xml[pos])) pos++;
      const attrName = xml.slice(attrStart, pos);
      while (pos < len && /\s/.test(xml[pos])) pos++;

      let attrVal = '';
      if (xml[pos] === '=') {
        pos++;
        while (pos < len && /\s/.test(xml[pos])) pos++;
        const quote = xml[pos];
        if (quote === '"' || quote === "'") {
          pos++;
          const valStart = pos;
          const valEnd = xml.indexOf(quote, pos);
          if (valEnd === -1) {
            attrVal = decodeXmlEntities(xml.slice(valStart));
            pos = len;
          } else {
            attrVal = decodeXmlEntities(xml.slice(valStart, valEnd));
            pos = valEnd + 1;
          }
        } else {
          const valStart = pos;
          while (pos < len && !/[\s/>]/.test(xml[pos])) pos++;
          attrVal = decodeXmlEntities(xml.slice(valStart, pos));
        }
      }
      if (attrName) {
        attrs[attrName] = attrVal;
        const ln = localName(attrName);
        if (!(ln in attrs)) attrs[ln] = attrVal;
      }
    }

    const node = { tag, local: localName(tag), attrs, children: [] };
    stack[stack.length - 1].children.push(node);
    if (!selfClosing) {
      stack.push(node);
    }
    i = pos;
  }

  return root;
}

function child(node, local) {
  if (!node || !node.children) return null;
  for (const c of node.children) {
    if (c.local === local) return c;
  }
  return null;
}

function children(node, local) {
  if (!node || !node.children) return [];
  if (!local) return node.children.filter((c) => c.tag !== '#text');
  return node.children.filter((c) => c.local === local);
}

function findFirst(node, local) {
  if (!node || !node.children) return null;
  for (const c of node.children) {
    if (c.local === local) return c;
    const hit = findFirst(c, local);
    if (hit) return hit;
  }
  return null;
}

function findAll(node, local, out = []) {
  if (!node || !node.children) return out;
  for (const c of node.children) {
    if (c.local === local) out.push(c);
    findAll(c, local, out);
  }
  return out;
}

function attr(node, name) {
  if (!node || !node.attrs) return undefined;
  if (name in node.attrs) return node.attrs[name];
  for (const [k, v] of Object.entries(node.attrs)) {
    if (localName(k) === name) return v;
  }
  return undefined;
}

function nodeText(node) {
  if (!node) return '';
  if (node.tag === '#text') return node.text || '';
  return (node.children || []).map(nodeText).join('');
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function escapeCssString(str) {
  return String(str)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r?\n/g, ' ');
}

// ============================================================================
// Unit, Color, Font, and Numbering helpers
// ============================================================================

function twipsToPt(val) {
  const n = Number(val);
  return Number.isFinite(n) ? +(n / 20).toFixed(2) : null;
}

function emuToPt(val) {
  const n = Number(val);
  return Number.isFinite(n) ? +(n / 12700).toFixed(2) : null;
}

function halfPtToPt(val) {
  const n = Number(val);
  return Number.isFinite(n) ? +(n / 2).toFixed(2) : null;
}

function parseOnOff(el) {
  if (!el) return undefined;
  const v = attr(el, 'val');
  if (v === undefined) return true;
  return !['0', 'false', 'off', 'none'].includes(String(v).toLowerCase());
}

function applyTintShade(hex, tintHex, shadeHex) {
  if (!hex || hex.length !== 6) return hex;
  let r = Number.parseInt(hex.slice(0, 2), 16);
  let g = Number.parseInt(hex.slice(2, 4), 16);
  let b = Number.parseInt(hex.slice(4, 6), 16);

  if (tintHex) {
    const t = Number.parseInt(tintHex, 16) / 255;
    if (Number.isFinite(t)) {
      r = Math.round(r * t + 255 * (1 - t));
      g = Math.round(g * t + 255 * (1 - t));
      b = Math.round(b * t + 255 * (1 - t));
    }
  }
  if (shadeHex) {
    const s = Number.parseInt(shadeHex, 16) / 255;
    if (Number.isFinite(s)) {
      r = Math.round(r * s);
      g = Math.round(g * s);
      b = Math.round(b * s);
    }
  }

  return [r, g, b]
    .map((c) => Math.max(0, Math.min(255, c)).toString(16).padStart(2, '0'))
    .join('');
}

const HIGHLIGHT_MAP = {
  yellow: '#FFFF00',
  green: '#00FF00',
  cyan: '#00FFFF',
  magenta: '#FF00FF',
  blue: '#0000FF',
  red: '#FF0000',
  darkBlue: '#000080',
  darkCyan: '#008080',
  darkGreen: '#008000',
  darkMagenta: '#800080',
  darkRed: '#800000',
  darkYellow: '#808000',
  darkGray: '#808080',
  lightGray: '#C0C0C0',
  black: '#000000',
  white: '#FFFFFF',
};

function resolveColor(val, themeColor, themeTint, themeShade, theme) {
  if (val && /^[0-9a-fA-F]{6}$/.test(val)) {
    return `#${val.toUpperCase()}`;
  }
  if (themeColor && theme && theme.colors) {
    const aliasMap = {
      text1: 'dk1',
      background1: 'lt1',
      text2: 'dk2',
      background2: 'lt2',
      hyperlink: 'hlink',
      followedHyperlink: 'folHlink',
    };
    const key = aliasMap[themeColor] || themeColor;
    const base = theme.colors[key];
    if (base) {
      return `#${applyTintShade(base, themeTint, themeShade).toUpperCase()}`;
    }
  }
  return null;
}

function mapFontStack(fontName) {
  if (!fontName) return null;
  const clean = fontName.trim();
  const lower = clean.toLowerCase();
  if (lower === 'calibri' || lower === 'carlito' || lower === 'aptos') {
    return `"${clean}", "Carlito", -apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue", Arial, sans-serif`;
  }
  if (lower === 'cambria' || lower === 'georgia' || lower === 'times new roman' || lower === 'garamond') {
    return `"${clean}", Georgia, "Times New Roman", serif`;
  }
  if (lower === 'consolas' || lower === 'courier new' || lower === 'menlo' || lower === 'monaco' || lower === 'jetbrains mono') {
    return `"${clean}", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace`;
  }
  return `"${clean}", -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif`;
}

function mapBorderCss(borderEl, theme) {
  if (!borderEl) return undefined;
  const val = (attr(borderEl, 'val') || '').toLowerCase();
  if (!val || val === 'none' || val === 'nil') return 'none';
  const sz = Number(attr(borderEl, 'sz') || 4); // eighths of a point
  const widthPt = Math.max(0.5, +(sz / 8).toFixed(2));
  const color = resolveColor(
    attr(borderEl, 'color'),
    attr(borderEl, 'themeColor'),
    attr(borderEl, 'themeTint'),
    attr(borderEl, 'themeShade'),
    theme,
  ) || '#999999';

  let style = 'solid';
  if (val.includes('dash')) style = 'dashed';
  else if (val.includes('dot')) style = 'dotted';
  else if (val === 'double') style = 'double';
  else if (val === 'inset') style = 'inset';
  else if (val === 'outset') style = 'outset';

  return `${widthPt}pt ${style} ${color}`;
}

function mapBulletGlyph(lvlText) {
  if (!lvlText) return '•';
  const map = {
    '\uF0B7': '•',
    '\uF0A7': '▪',
    '\uF076': '❖',
    '\uF0D8': '▸',
    '\uF0FC': '✓',
    '\uF0A8': '▫',
    '\uF06E': '▪',
    '\uF0B0': '◦',
    '\u2022': '•',
    'o': '◦',
    '-': '–',
  };
  if (map[lvlText]) return map[lvlText];
  const cp = lvlText.codePointAt(0) || 0;
  if (cp >= 0xE000 && cp <= 0xF8FF) return '•';
  return lvlText;
}

function toRoman(num, upper = false) {
  if (num <= 0) return String(num);
  const pairs = [
    [1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'],
    [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'],
    [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i'],
  ];
  let n = num;
  let out = '';
  for (const [v, sym] of pairs) {
    while (n >= v) {
      out += sym;
      n -= v;
    }
  }
  return upper ? out.toUpperCase() : out;
}

function toLetters(num, upper = false) {
  if (num <= 0) return String(num);
  let n = num;
  let out = '';
  while (n > 0) {
    n--;
    out = String.fromCharCode((upper ? 65 : 97) + (n % 26)) + out;
    n = Math.floor(n / 26);
  }
  return out;
}

function formatNumValue(n, fmt) {
  switch (fmt) {
    case 'lowerLetter': return toLetters(n, false);
    case 'upperLetter': return toLetters(n, true);
    case 'lowerRoman': return toRoman(n, false);
    case 'upperRoman': return toRoman(n, true);
    case 'decimalZero': return String(n).padStart(2, '0');
    case 'none': return '';
    default: return String(n);
  }
}

// ============================================================================
// OOXML Part Parsers
// ============================================================================

async function readXmlIfExists(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const content = await fs.promises.readFile(filePath, 'utf8');
  return parseXml(content);
}

function parseRels(relsDoc) {
  const map = new Map();
  if (!relsDoc) return map;
  for (const rel of findAll(relsDoc, 'Relationship')) {
    const id = attr(rel, 'Id');
    const target = attr(rel, 'Target');
    const type = attr(rel, 'Type') || '';
    const targetMode = attr(rel, 'TargetMode') || '';
    if (id && target) {
      map.set(id, { id, target, type, targetMode });
    }
  }
  return map;
}

function parseTheme(themeDoc) {
  const theme = { colors: {}, majorFont: null, minorFont: null };
  if (!themeDoc) return theme;
  const clrScheme = findFirst(themeDoc, 'clrScheme');
  if (clrScheme) {
    for (const c of children(clrScheme)) {
      const srgb = child(c, 'srgbClr');
      const sys = child(c, 'sysClr');
      const hex = (srgb && attr(srgb, 'val')) || (sys && (attr(sys, 'lastClr') || attr(sys, 'val')));
      if (hex && /^[0-9a-fA-F]{6}$/.test(hex)) {
        theme.colors[c.local] = hex.toUpperCase();
      }
    }
  }
  const fontScheme = findFirst(themeDoc, 'fontScheme');
  if (fontScheme) {
    const major = child(fontScheme, 'majorFont');
    const minor = child(fontScheme, 'minorFont');
    const majorLatin = major && child(major, 'latin');
    const minorLatin = minor && child(minor, 'latin');
    if (majorLatin) theme.majorFont = attr(majorLatin, 'typeface') || null;
    if (minorLatin) theme.minorFont = attr(minorLatin, 'typeface') || null;
  }
  return theme;
}

function parseRPr(rPrEl, theme) {
  const props = {};
  if (!rPrEl) return props;

  const rStyleEl = child(rPrEl, 'rStyle');
  if (rStyleEl) props.rStyle = attr(rStyleEl, 'val');

  const rFonts = child(rPrEl, 'rFonts');
  if (rFonts) {
    let font = attr(rFonts, 'ascii') || attr(rFonts, 'hAnsi') || attr(rFonts, 'cs');
    if (!font) {
      const asciiTheme = attr(rFonts, 'asciiTheme') || attr(rFonts, 'hAnsiTheme') || '';
      if (asciiTheme.startsWith('major')) font = theme.majorFont;
      else if (asciiTheme.startsWith('minor')) font = theme.minorFont;
    }
    if (font) props.fontFamily = font;
  }

  const bEl = child(rPrEl, 'b');
  if (bEl) props.bold = parseOnOff(bEl);

  const iEl = child(rPrEl, 'i');
  if (iEl) props.italic = parseOnOff(iEl);

  const uEl = child(rPrEl, 'u');
  if (uEl) {
    const v = (attr(uEl, 'val') || 'single').toLowerCase();
    props.underline = v !== 'none';
  }

  const strikeEl = child(rPrEl, 'strike') || child(rPrEl, 'dstrike');
  if (strikeEl) props.strike = parseOnOff(strikeEl);

  const capsEl = child(rPrEl, 'caps');
  if (capsEl) props.caps = parseOnOff(capsEl);

  const smallCapsEl = child(rPrEl, 'smallCaps');
  if (smallCapsEl) props.smallCaps = parseOnOff(smallCapsEl);

  const szEl = child(rPrEl, 'sz');
  if (szEl) {
    const pt = halfPtToPt(attr(szEl, 'val'));
    if (pt) props.fontSizePt = pt;
  }

  const colorEl = child(rPrEl, 'color');
  if (colorEl) {
    const col = resolveColor(
      attr(colorEl, 'val'),
      attr(colorEl, 'themeColor'),
      attr(colorEl, 'themeTint'),
      attr(colorEl, 'themeShade'),
      theme,
    );
    if (col) props.color = col;
  }

  const hlEl = child(rPrEl, 'highlight');
  if (hlEl) {
    const hl = HIGHLIGHT_MAP[attr(hlEl, 'val')];
    if (hl) props.backgroundColor = hl;
  }

  const shdEl = child(rPrEl, 'shd');
  if (shdEl) {
    const fill = resolveColor(
      attr(shdEl, 'fill'),
      attr(shdEl, 'themeFill'),
      attr(shdEl, 'themeFillTint'),
      attr(shdEl, 'themeFillShade'),
      theme,
    );
    if (fill) props.backgroundColor = fill;
  }

  const vertEl = child(rPrEl, 'vertAlign');
  if (vertEl) props.vertAlign = attr(vertEl, 'val');

  return props;
}

function parsePPr(pPrEl, theme) {
  const props = {};
  if (!pPrEl) return props;

  const pStyleEl = child(pPrEl, 'pStyle');
  if (pStyleEl) props.pStyle = attr(pStyleEl, 'val');

  const jcEl = child(pPrEl, 'jc');
  if (jcEl) {
    const v = (attr(jcEl, 'val') || '').toLowerCase();
    if (v === 'both' || v === 'distribute') props.textAlign = 'justify';
    else if (v === 'left' || v === 'start') props.textAlign = 'left';
    else if (v === 'right' || v === 'end') props.textAlign = 'right';
    else if (v === 'center') props.textAlign = 'center';
  }

  const spEl = child(pPrEl, 'spacing');
  if (spEl) {
    const before = twipsToPt(attr(spEl, 'before'));
    const after = twipsToPt(attr(spEl, 'after'));
    if (before !== null) props.marginTopPt = before;
    if (after !== null) props.marginBottomPt = after;
    const line = Number(attr(spEl, 'line'));
    const lineRule = (attr(spEl, 'lineRule') || 'auto').toLowerCase();
    if (Number.isFinite(line) && line > 0) {
      if (lineRule === 'auto') {
        props.lineHeight = +(line / 240).toFixed(3);
      } else {
        props.lineHeight = `${+(line / 20).toFixed(2)}pt`;
      }
    }
  }

  const indEl = child(pPrEl, 'ind');
  if (indEl) {
    const left = twipsToPt(attr(indEl, 'left') ?? attr(indEl, 'start'));
    const right = twipsToPt(attr(indEl, 'right') ?? attr(indEl, 'end'));
    const firstLine = twipsToPt(attr(indEl, 'firstLine'));
    const hanging = twipsToPt(attr(indEl, 'hanging'));
    if (left !== null) props.indentLeftPt = left;
    if (right !== null) props.indentRightPt = right;
    if (firstLine !== null) props.firstLinePt = firstLine;
    if (hanging !== null) props.hangingPt = hanging;
  }

  const shdEl = child(pPrEl, 'shd');
  if (shdEl) {
    const fill = resolveColor(
      attr(shdEl, 'fill'),
      attr(shdEl, 'themeFill'),
      attr(shdEl, 'themeFillTint'),
      attr(shdEl, 'themeFillShade'),
      theme,
    );
    if (fill) props.backgroundColor = fill;
  }

  const pBdrEl = child(pPrEl, 'pBdr');
  if (pBdrEl) {
    props.borders = {};
    for (const side of ['top', 'right', 'bottom', 'left']) {
      const bEl = child(pBdrEl, side);
      if (bEl) {
        props.borders[side] = mapBorderCss(bEl, theme);
        const space = Number(attr(bEl, 'space'));
        if (Number.isFinite(space) && space > 0) {
          props.borderPad = props.borderPad || {};
          props.borderPad[side] = space;
        }
      }
    }
  }

  const numPrEl = child(pPrEl, 'numPr');
  if (numPrEl) {
    const numIdEl = child(numPrEl, 'numId');
    const ilvlEl = child(numPrEl, 'ilvl');
    if (numIdEl) {
      props.numId = attr(numIdEl, 'val');
      props.ilvl = ilvlEl ? Number(attr(ilvlEl, 'val') || 0) : 0;
    }
  }

  if (child(pPrEl, 'keepNext')) props.keepNext = parseOnOff(child(pPrEl, 'keepNext'));
  if (child(pPrEl, 'keepLines')) props.keepLines = parseOnOff(child(pPrEl, 'keepLines'));
  if (child(pPrEl, 'pageBreakBefore')) props.pageBreakBefore = parseOnOff(child(pPrEl, 'pageBreakBefore'));

  const outlineLvlEl = child(pPrEl, 'outlineLvl');
  if (outlineLvlEl) {
    const lvl = Number(attr(outlineLvlEl, 'val'));
    if (Number.isFinite(lvl) && lvl >= 0 && lvl <= 5) props.outlineLvl = lvl;
  }

  // Paragraph default rPr (e.g. inside styles)
  const rPrEl = child(pPrEl, 'rPr');
  if (rPrEl) props.pRPr = parseRPr(rPrEl, theme);

  return props;
}

function parseStyles(stylesDoc, theme) {
  const styles = new Map();
  let defaultPPr = {};
  let defaultRPr = {};
  let defaultParagraphStyleId = 'Normal';

  if (!stylesDoc) {
    return { styles, defaultPPr, defaultRPr, defaultParagraphStyleId };
  }

  const docDefaults = findFirst(stylesDoc, 'docDefaults');
  if (docDefaults) {
    const rPrDef = findFirst(docDefaults, 'rPrDefault');
    const pPrDef = findFirst(docDefaults, 'pPrDefault');
    if (rPrDef) defaultRPr = parseRPr(child(rPrDef, 'rPr'), theme);
    if (pPrDef) defaultPPr = parsePPr(child(pPrDef, 'pPr'), theme);
  }

  for (const st of findAll(stylesDoc, 'style')) {
    const styleId = attr(st, 'styleId');
    const type = attr(st, 'type') || 'paragraph';
    const isDefault = attr(st, 'default') === '1' || attr(st, 'default') === 'true';
    if (!styleId) continue;
    if (type === 'paragraph' && isDefault) defaultParagraphStyleId = styleId;

    const basedOnEl = child(st, 'basedOn');
    const nameEl = child(st, 'name');
    styles.set(styleId, {
      id: styleId,
      name: nameEl ? attr(nameEl, 'val') : styleId,
      type,
      basedOn: basedOnEl ? attr(basedOnEl, 'val') : null,
      pPr: parsePPr(child(st, 'pPr'), theme),
      rPr: parseRPr(child(st, 'rPr'), theme),
    });
  }

  return { styles, defaultPPr, defaultRPr, defaultParagraphStyleId };
}

function mergeProps(base, override) {
  const out = { ...base };
  for (const [k, v] of Object.entries(override || {})) {
    if (v === undefined) continue;
    if (k === 'borders' && base.borders) {
      out.borders = { ...base.borders, ...v };
    } else if (k === 'borderPad' && base.borderPad) {
      out.borderPad = { ...base.borderPad, ...v };
    } else {
      out[k] = v;
    }
  }
  return out;
}

function resolveStyleChain(styleId, styleRegistry, seen = new Set()) {
  if (!styleId || seen.has(styleId)) return { pPr: {}, rPr: {} };
  seen.add(styleId);
  const st = styleRegistry.styles.get(styleId);
  if (!st) return { pPr: {}, rPr: {} };
  const parent = st.basedOn ? resolveStyleChain(st.basedOn, styleRegistry, seen) : { pPr: {}, rPr: {} };
  return {
    pPr: mergeProps(parent.pPr, st.pPr),
    rPr: mergeProps(parent.rPr, st.rPr),
  };
}

function parseNumbering(numberingDoc, theme) {
  const abstractNums = new Map();
  const nums = new Map();
  if (!numberingDoc) return { abstractNums, nums };

  for (const an of findAll(numberingDoc, 'abstractNum')) {
    const id = attr(an, 'abstractNumId');
    if (id === undefined) continue;
    const levels = new Map();
    for (const lvl of children(an, 'lvl')) {
      const ilvl = Number(attr(lvl, 'ilvl') || 0);
      const startEl = child(lvl, 'start');
      const fmtEl = child(lvl, 'numFmt');
      const textEl = child(lvl, 'lvlText');
      levels.set(ilvl, {
        start: startEl ? Number(attr(startEl, 'val') || 1) : 1,
        numFmt: fmtEl ? attr(fmtEl, 'val') : 'decimal',
        lvlText: textEl ? attr(textEl, 'val') : '%1.',
        pPr: parsePPr(child(lvl, 'pPr'), theme),
        rPr: parseRPr(child(lvl, 'rPr'), theme),
      });
    }
    abstractNums.set(id, levels);
  }

  for (const num of findAll(numberingDoc, 'num')) {
    const numId = attr(num, 'numId');
    const anIdEl = child(num, 'abstractNumId');
    if (!numId || !anIdEl) continue;
    const overrides = new Map();
    for (const ov of children(num, 'lvlOverride')) {
      const ilvl = Number(attr(ov, 'ilvl') || 0);
      const startOv = child(ov, 'startOverride');
      if (startOv) overrides.set(ilvl, { start: Number(attr(startOv, 'val') || 1) });
    }
    nums.set(numId, {
      abstractNumId: attr(anIdEl, 'val'),
      overrides,
    });
  }

  return { abstractNums, nums };
}

function parseTableBorders(bordersEl, theme) {
  const out = {};
  if (!bordersEl) return out;
  for (const side of ['top', 'right', 'bottom', 'left', 'insideH', 'insideV']) {
    const el = child(bordersEl, side);
    if (el) out[side] = mapBorderCss(el, theme);
  }
  return out;
}

function parseCellMargins(marEl) {
  const out = {};
  if (!marEl) return out;
  for (const [xmlSide, cssSide] of [
    ['top', 'top'],
    ['bottom', 'bottom'],
    ['left', 'left'],
    ['start', 'left'],
    ['right', 'right'],
    ['end', 'right'],
  ]) {
    const el = child(marEl, xmlSide);
    if (el) {
      const pt = twipsToPt(attr(el, 'w'));
      if (pt !== null) out[cssSide] = pt;
    }
  }
  return out;
}

// ============================================================================
// Header & Footer CSS @page Margin Box Extraction
// ============================================================================

function extractFieldTextOrRuns(pEl, ctx) {
  // Returns array of tokens: { type: 'text', value, style } | { type: 'page' } | { type: 'pages' }
  const tokens = [];
  let inField = false;
  let fieldInstr = '';

  for (const c of pEl.children || []) {
    if (c.local !== 'r') continue;
    const rProps = resolveRunProps(c, ctx.defaultRPr, ctx);
    for (const rc of c.children || []) {
      if (rc.local === 'fldChar') {
        const fType = attr(rc, 'fldCharType');
        if (fType === 'begin') {
          inField = true;
          fieldInstr = '';
        } else if (fType === 'separate') {
          const cmd = fieldInstr.trim().toUpperCase();
          if (cmd.startsWith('PAGE')) tokens.push({ type: 'page', style: rProps });
          else if (cmd.startsWith('NUMPAGES')) tokens.push({ type: 'pages', style: rProps });
          fieldInstr = '';
        } else if (fType === 'end') {
          if (fieldInstr.trim()) {
            const cmd = fieldInstr.trim().toUpperCase();
            if (cmd.startsWith('PAGE')) tokens.push({ type: 'page', style: rProps });
            else if (cmd.startsWith('NUMPAGES')) tokens.push({ type: 'pages', style: rProps });
          }
          inField = false;
          fieldInstr = '';
        }
      } else if (rc.local === 'instrText') {
        fieldInstr += nodeText(rc);
      } else if (rc.local === 't') {
        if (!inField) {
          tokens.push({ type: 'text', value: nodeText(rc), style: rProps });
        }
      } else if (rc.local === 'tab') {
        tokens.push({ type: 'text', value: '    ', style: rProps });
      }
    }
  }
  return tokens;
}

function tokensToCssContent(tokens) {
  const parts = [];
  for (const tok of tokens) {
    if (tok.type === 'page') parts.push('counter(page)');
    else if (tok.type === 'pages') parts.push('counter(pages)');
    else if (tok.type === 'text' && tok.value) {
      parts.push(`"${escapeCssString(tok.value)}"`);
    }
  }
  return parts.length > 0 ? parts.join(' ') : null;
}

function extractMarginBoxStyles(xmlDoc, position, ctx) {
  // position: 'top' | 'bottom'
  if (!xmlDoc) return '';
  const root = child(xmlDoc, position === 'top' ? 'hdr' : 'ftr');
  if (!root) return '';

  const boxes = { left: null, center: null, right: null };
  const tbl = child(root, 'tbl');

  if (tbl) {
    const firstRow = child(tbl, 'tr');
    const cells = firstRow ? children(firstRow, 'tc') : [];
    const slotNames =
      cells.length === 1 ? ['center'] :
      cells.length === 2 ? ['left', 'right'] :
      ['left', 'center', 'right'];

    cells.slice(0, 3).forEach((tc, idx) => {
      const slot = slotNames[idx];
      const tcPr = child(tc, 'tcPr');
      const shdEl = tcPr && child(tcPr, 'shd');
      const bg = shdEl
        ? resolveColor(attr(shdEl, 'fill'), attr(shdEl, 'themeFill'), attr(shdEl, 'themeFillTint'), attr(shdEl, 'themeFillShade'), ctx.theme)
        : null;
      const pEl = child(tc, 'p');
      if (!pEl) return;
      const tokens = extractFieldTextOrRuns(pEl, ctx);
      const content = tokensToCssContent(tokens);
      const firstStyle = tokens.find((t) => t.style && (t.style.color || t.style.fontSizePt))?.style || {};
      const pPr = parsePPr(child(pEl, 'pPr'), ctx.theme);
      boxes[slot] = {
        content: content || '""',
        backgroundColor: bg || pPr.backgroundColor || null,
        color: firstStyle.color || '#1A2330',
        fontSizePt: firstStyle.fontSizePt || 8.5,
        bold: firstStyle.bold,
        italic: firstStyle.italic,
        fontFamily: firstStyle.fontFamily,
        textAlign: pPr.textAlign || slot,
      };
    });
  } else {
    // Paragraph-based header/footer
    const paras = children(root, 'p').filter((p) => {
      const txt = nodeText(p).trim();
      const hasField = findFirst(p, 'instrText') !== null;
      return txt.length > 0 || hasField;
    });
    if (paras.length > 0) {
      const pEl = paras[0];
      const pPr = parsePPr(child(pEl, 'pPr'), ctx.theme);
      const tokens = extractFieldTextOrRuns(pEl, ctx);
      const firstStyle = tokens.find((t) => t.style && (t.style.color || t.style.fontSizePt))?.style || {};
      const fullText = tokens.map((t) => (t.type === 'text' ? t.value : '')).join('');

      // Split on 4+ consecutive spaces (common left/right header pattern) if no fields inside
      const hasFields = tokens.some((t) => t.type !== 'text');
      const multiSpaceSplit = !hasFields ? fullText.split(/\s{4,}/).map((s) => s.trim()).filter(Boolean) : [];

      if (multiSpaceSplit.length === 2) {
        const rightStyle = [...tokens].reverse().find((t) => t.type === 'text' && t.value.trim())?.style || firstStyle;
        boxes.left = {
          content: `"${escapeCssString(multiSpaceSplit[0])}"`,
          backgroundColor: pPr.backgroundColor || null,
          color: firstStyle.color || '#1A2330',
          fontSizePt: firstStyle.fontSizePt || 8.5,
          bold: firstStyle.bold,
          italic: firstStyle.italic,
          fontFamily: firstStyle.fontFamily,
          textAlign: 'left',
        };
        boxes.right = {
          content: `"${escapeCssString(multiSpaceSplit[1])}"`,
          backgroundColor: pPr.backgroundColor || null,
          color: rightStyle.color || firstStyle.color || '#1A2330',
          fontSizePt: rightStyle.fontSizePt || firstStyle.fontSizePt || 8.5,
          bold: rightStyle.bold,
          italic: rightStyle.italic,
          fontFamily: rightStyle.fontFamily,
          textAlign: 'right',
        };
        if (pPr.backgroundColor) {
          boxes.center = {
            content: '""',
            backgroundColor: pPr.backgroundColor,
            color: firstStyle.color || '#1A2330',
            fontSizePt: firstStyle.fontSizePt || 8.5,
            textAlign: 'center',
          };
        }
      } else {
        const slot = pPr.textAlign === 'right' ? 'right' : pPr.textAlign === 'center' ? 'center' : 'left';
        const content = tokensToCssContent(tokens);
        if (content) {
          boxes[slot] = {
            content,
            backgroundColor: pPr.backgroundColor || null,
            color: firstStyle.color || '#1A2330',
            fontSizePt: firstStyle.fontSizePt || 8.5,
            bold: firstStyle.bold,
            italic: firstStyle.italic,
            fontFamily: firstStyle.fontFamily,
            textAlign: slot,
          };
          if (pPr.backgroundColor) {
            for (const other of ['left', 'center', 'right']) {
              if (!boxes[other]) {
                boxes[other] = { content: '""', backgroundColor: pPr.backgroundColor, fontSizePt: firstStyle.fontSizePt || 8.5 };
              }
            }
          }
        }
      }
    }
  }

  // Emit CSS rules for @top-* / @bottom-*
  const rules = [];
  const hasBarBg = Boolean(boxes.left?.backgroundColor || boxes.center?.backgroundColor || boxes.right?.backgroundColor);
  for (const slot of ['left', 'center', 'right']) {
    const b = boxes[slot];
    if (!b) continue;
    const decls = [
      `content: ${b.content};`,
      `font-family: ${mapFontStack(b.fontFamily || 'Calibri')};`,
      `font-size: ${b.fontSizePt || 8.5}pt;`,
      `color: ${b.color || '#1A2330'};`,
      `vertical-align: middle;`,
      `white-space: nowrap;`,
    ];
    if (b.bold) decls.push('font-weight: 700;');
    if (b.italic) decls.push('font-style: italic;');
    if (b.backgroundColor) {
      decls.push(`background-color: ${b.backgroundColor};`);
      decls.push('padding: 4pt 8pt;');
      decls.push(position === 'top' ? 'margin-top: 10pt; margin-bottom: 10pt;' : 'margin-top: 8pt; margin-bottom: 10pt;');
    } else if (hasBarBg) {
      decls.push('padding: 4pt 8pt;');
    }
    rules.push(`  @${position}-${slot} {\n    ${decls.join('\n    ')}\n  }`);
  }
  return rules.join('\n');
}

// ============================================================================
// Document Rendering (Runs, Drawings, Paragraphs, Tables)
// ============================================================================

function resolveRunProps(rEl, inheritedRPr, ctx) {
  const rPrEl = child(rEl, 'rPr');
  const direct = parseRPr(rPrEl, ctx.theme);
  let rStyleProps = {};
  if (direct.rStyle) {
    rStyleProps = resolveStyleChain(direct.rStyle, ctx.styleRegistry).rPr;
  }
  return mergeProps(mergeProps(inheritedRPr, rStyleProps), direct);
}

function runStyleToCss(rProps, baseRPr) {
  const decls = [];
  if (rProps.fontFamily && rProps.fontFamily !== baseRPr.fontFamily) {
    decls.push(`font-family:${mapFontStack(rProps.fontFamily)}`);
  }
  if (rProps.fontSizePt && rProps.fontSizePt !== baseRPr.fontSizePt) {
    decls.push(`font-size:${rProps.fontSizePt}pt`);
  }
  if (rProps.color && rProps.color !== baseRPr.color) {
    decls.push(`color:${rProps.color}`);
  }
  if (rProps.backgroundColor) {
    decls.push(`background-color:${rProps.backgroundColor};padding:0 1.5pt;border-radius:1.5pt`);
  }
  if (rProps.bold !== undefined && rProps.bold !== baseRPr.bold) {
    decls.push(`font-weight:${rProps.bold ? '700' : '400'}`);
  }
  if (rProps.italic !== undefined && rProps.italic !== baseRPr.italic) {
    decls.push(`font-style:${rProps.italic ? 'italic' : 'normal'}`);
  }
  const decos = [];
  if (rProps.underline) decos.push('underline');
  if (rProps.strike) decos.push('line-through');
  if (decos.length > 0) decls.push(`text-decoration:${decos.join(' ')}`);
  if (rProps.caps) decls.push('text-transform:uppercase');
  if (rProps.smallCaps) decls.push('font-variant:small-caps');
  return decls.join(';');
}

function resolveMediaRelPath(rId, ctx) {
  const rel = ctx.rels.get(rId);
  if (!rel) return null;
  if (rel.targetMode.toLowerCase() === 'external') return rel.target;
  // Targets in document.xml.rels are relative to word/
  const normalized = path.posix.normalize(path.posix.join('word', rel.target));
  const diskPath = path.join(ctx.unpackedDir, normalized);
  if (!fs.existsSync(diskPath)) return null;
  const relFromHtml = path.relative(ctx.htmlDir, diskPath).split(path.sep).map(encodeURIComponent).join('/');
  return relFromHtml;
}

function renderDrawing(drawingEl, ctx) {
  const parts = [];

  // 1. Embedded raster / vector picture via <a:blip r:embed="...">
  const blips = findAll(drawingEl, 'blip');
  if (blips.length > 0) {
    const extent = findFirst(drawingEl, 'extent');
    const docPr = findFirst(drawingEl, 'docPr');
    const alt = (docPr && (attr(docPr, 'descr') || attr(docPr, 'name'))) || '';
    const cxPt = extent ? emuToPt(attr(extent, 'cx')) : null;

    for (const blip of blips) {
      const rId = attr(blip, 'embed') || attr(blip, 'link');
      if (!rId) continue;
      const src = resolveMediaRelPath(rId, ctx);
      if (!src) continue;
      ctx.imageCount++;
      const styleParts = ['max-width:100%', 'height:auto', 'display:inline-block', 'vertical-align:middle'];
      if (cxPt && cxPt > 0) {
        styleParts.unshift(`width:${cxPt}pt`);
      }
      parts.push(`<img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}" style="${styleParts.join(';')}" />`);
    }
  }

  // 2. Embedded textbox content inside DrawingML shapes (<w:txbxContent>)
  const txbxes = findAll(drawingEl, 'txbxContent');
  if (txbxes.length > 0 && parts.length === 0) {
    for (const txbx of txbxes) {
      const inner = renderBlockChildren(txbx, ctx);
      if (inner.trim()) {
        parts.push(`<div class="docx-textbox">${inner}</div>`);
      }
    }
  }

  return parts.join('');
}

function renderPict(pictEl, ctx) {
  const parts = [];
  for (const imgData of findAll(pictEl, 'imagedata')) {
    const rId = attr(imgData, 'id') || attr(imgData, 'relid');
    if (!rId) continue;
    const src = resolveMediaRelPath(rId, ctx);
    if (!src) continue;
    ctx.imageCount++;
    parts.push(`<img src="${escapeHtml(src)}" alt="" style="max-width:100%;height:auto;display:inline-block" />`);
  }
  if (parts.length === 0) {
    for (const txbx of findAll(pictEl, 'txbxContent')) {
      const inner = renderBlockChildren(txbx, ctx);
      if (inner.trim()) parts.push(`<div class="docx-textbox">${inner}</div>`);
    }
  }
  return parts.join('');
}

function renderRun(rEl, inheritedRPr, ctx) {
  const rProps = resolveRunProps(rEl, inheritedRPr, ctx);
  const out = [];
  let hasPageBreak = false;

  for (const c of rEl.children || []) {
    switch (c.local) {
      case 't':
      case 'delText': {
        const txt = nodeText(c);
        if (txt) out.push(escapeHtml(txt));
        break;
      }
      case 'tab':
        out.push('<span class="docx-tab">&emsp;</span>');
        break;
      case 'br': {
        const brType = (attr(c, 'type') || '').toLowerCase();
        if (brType === 'page') {
          hasPageBreak = true;
        } else {
          out.push('<br />');
        }
        break;
      }
      case 'cr':
        out.push('<br />');
        break;
      case 'noBreakHyphen':
        out.push('&#8209;');
        break;
      case 'softHyphen':
        out.push('&shy;');
        break;
      case 'drawing': {
        const html = renderDrawing(c, ctx);
        if (html) out.push(html);
        break;
      }
      case 'pict': {
        const html = renderPict(c, ctx);
        if (html) out.push(html);
        break;
      }
      case 'AlternateContent': {
        const choice = child(c, 'Choice');
        const fallback = child(c, 'Fallback');
        let rendered = '';
        if (choice) {
          const d = findFirst(choice, 'drawing');
          if (d) rendered = renderDrawing(d, ctx);
        }
        if (!rendered && fallback) {
          const p = findFirst(fallback, 'pict');
          const d = findFirst(fallback, 'drawing');
          if (d) rendered = renderDrawing(d, ctx);
          else if (p) rendered = renderPict(p, ctx);
        }
        if (rendered) out.push(rendered);
        break;
      }
      case 'footnoteReference': {
        const fid = attr(c, 'id');
        if (fid && Number(fid) > 0) {
          out.push(`<sup class="docx-fn-ref">[${escapeHtml(fid)}]</sup>`);
        }
        break;
      }
      default:
        break;
    }
  }

  let content = out.join('');
  if (content) {
    if (rProps.vertAlign === 'superscript') {
      content = `<sup>${content}</sup>`;
    } else if (rProps.vertAlign === 'subscript') {
      content = `<sub>${content}</sub>`;
    }
    const css = runStyleToCss(rProps, ctx.baseRPr);
    if (css) {
      content = `<span style="${css}">${content}</span>`;
    }
  }

  return { html: content, hasPageBreak };
}

function getListMarker(numId, ilvl, ctx) {
  if (!numId || numId === '0') return null;
  const numDef = ctx.numbering.nums.get(String(numId));
  if (!numDef) return null;
  const levels = ctx.numbering.abstractNums.get(String(numDef.abstractNumId));
  if (!levels) return null;
  const lvl = levels.get(ilvl) || levels.get(0);
  if (!lvl) return null;

  const override = numDef.overrides.get(ilvl);
  const start = override?.start ?? lvl.start ?? 1;

  if (lvl.numFmt === 'bullet') {
    return {
      text: mapBulletGlyph(lvl.lvlText),
      pPr: lvl.pPr || {},
      rPr: lvl.rPr || {},
      isBullet: true,
    };
  }

  // Track counters per numId
  if (!ctx.listCounters.has(numId)) ctx.listCounters.set(numId, new Map());
  const levelMap = ctx.listCounters.get(numId);
  // Reset deeper levels
  for (const existingLvl of [...levelMap.keys()]) {
    if (existingLvl > ilvl) levelMap.delete(existingLvl);
  }
  const current = levelMap.has(ilvl) ? levelMap.get(ilvl) + 1 : start;
  levelMap.set(ilvl, current);

  let text = lvl.lvlText || `%${ilvl + 1}.`;
  text = text.replace(/%(\d+)/g, (_m, idxStr) => {
    const refLvl = Number(idxStr) - 1;
    const refDef = levels.get(refLvl) || lvl;
    const refVal = levelMap.get(refLvl) ?? refDef.start ?? 1;
    return formatNumValue(refVal, refDef.numFmt);
  });

  return {
    text,
    pPr: lvl.pPr || {},
    rPr: lvl.rPr || {},
    isBullet: false,
  };
}

function renderParagraph(pEl, ctx, { inTable = false } = {}) {
  const directPPr = parsePPr(child(pEl, 'pPr'), ctx.theme);
  const styleId = directPPr.pStyle || ctx.styleRegistry.defaultParagraphStyleId;
  const styleChain = resolveStyleChain(styleId, ctx.styleRegistry);

  const pPr = mergeProps(mergeProps(ctx.styleRegistry.defaultPPr, styleChain.pPr), directPPr);
  const inheritedRPr = mergeProps(
    mergeProps(ctx.baseRPr, styleChain.rPr),
    directPPr.pRPr || {},
  );

  // List marker (if any)
  let listMarker = null;
  if (pPr.numId && pPr.numId !== '0') {
    listMarker = getListMarker(pPr.numId, pPr.ilvl ?? 0, ctx);
  }

  // Render inline children (runs, hyperlinks, simple fields, math fallback)
  let innerHtml = '';
  let hasPageBreak = Boolean(pPr.pageBreakBefore);
  let hasTrailingPageBreak = false;

  for (const c of pEl.children || []) {
    if (c.local === 'r') {
      const res = renderRun(c, inheritedRPr, ctx);
      if (res.hasPageBreak) {
        if (innerHtml.trim()) hasTrailingPageBreak = true;
        else hasPageBreak = true;
      }
      innerHtml += res.html;
    } else if (c.local === 'hyperlink') {
      const rId = attr(c, 'id');
      const rel = rId ? ctx.rels.get(rId) : null;
      const href = rel ? rel.target : '#';
      let linkInner = '';
      for (const lr of children(c, 'r')) {
        linkInner += renderRun(lr, inheritedRPr, ctx).html;
      }
      if (linkInner) {
        innerHtml += `<a href="${escapeHtml(href)}">${linkInner}</a>`;
      }
    } else if (c.local === 'fldSimple') {
      for (const fr of children(c, 'r')) {
        innerHtml += renderRun(fr, inheritedRPr, ctx).html;
      }
    } else if (c.local === 'oMath' || c.local === 'oMathPara') {
      const mathTxt = nodeText(c).trim();
      if (mathTxt) {
        innerHtml += `<span class="docx-math">${escapeHtml(mathTxt)}</span>`;
      }
    } else if (c.local === 'ins') {
      for (const ir of children(c, 'r')) {
        innerHtml += renderRun(ir, inheritedRPr, ctx).html;
      }
    }
  }

  // Pure page-break paragraph
  const hasBorders = Boolean(pPr.borders && Object.values(pPr.borders).some((v) => v && v !== 'none'));
  if (!innerHtml && !hasBorders && !pPr.backgroundColor && !listMarker) {
    if (hasPageBreak || hasTrailingPageBreak) {
      return '<div class="docx-page-break"></div>';
    }
    // Empty spacer paragraph: preserve subtle vertical spacing
    const spPt = (pPr.marginTopPt ?? 0) + (pPr.marginBottomPt ?? (inTable ? 0 : 4));
    if (spPt <= 0) return '';
    return `<div class="docx-spacer" style="height:${Math.min(spPt, 18)}pt"></div>`;
  }

  // Build paragraph CSS
  const styles = [];
  const mt = pPr.marginTopPt ?? (inTable ? 0 : 0);
  const mb = pPr.marginBottomPt ?? (inTable ? 1.5 : 6);
  styles.push(`margin-top:${mt}pt`);
  styles.push(`margin-bottom:${mb}pt`);

  if (pPr.textAlign) styles.push(`text-align:${pPr.textAlign}`);
  if (pPr.lineHeight) styles.push(`line-height:${pPr.lineHeight}`);

  const leftIndent = pPr.indentLeftPt ?? listMarker?.pPr?.indentLeftPt ?? null;
  const rightIndent = pPr.indentRightPt ?? null;
  const hanging = pPr.hangingPt ?? listMarker?.pPr?.hangingPt ?? null;

  if (leftIndent !== null && leftIndent > 0) styles.push(`margin-left:${leftIndent}pt`);
  if (rightIndent !== null && rightIndent > 0) styles.push(`margin-right:${rightIndent}pt`);
  if (pPr.firstLinePt) styles.push(`text-indent:${pPr.firstLinePt}pt`);

  if (pPr.backgroundColor) {
    styles.push(`background-color:${pPr.backgroundColor}`);
    styles.push('padding:4pt 8pt');
  }

  if (pPr.borders) {
    for (const side of ['top', 'right', 'bottom', 'left']) {
      if (pPr.borders[side]) {
        styles.push(`border-${side}:${pPr.borders[side]}`);
        const pad = pPr.borderPad?.[side];
        if (pad && !pPr.backgroundColor) styles.push(`padding-${side}:${Math.max(2, pad)}pt`);
      }
    }
  }

  // Inherited paragraph-level font defaults (when runs don't override)
  if (inheritedRPr.fontFamily && inheritedRPr.fontFamily !== ctx.baseRPr.fontFamily) {
    styles.push(`font-family:${mapFontStack(inheritedRPr.fontFamily)}`);
  }
  if (inheritedRPr.fontSizePt && inheritedRPr.fontSizePt !== ctx.baseRPr.fontSizePt) {
    styles.push(`font-size:${inheritedRPr.fontSizePt}pt`);
  }
  if (inheritedRPr.color && inheritedRPr.color !== ctx.baseRPr.color) {
    styles.push(`color:${inheritedRPr.color}`);
  }
  if (inheritedRPr.bold) styles.push('font-weight:700');
  if (inheritedRPr.italic) styles.push('font-style:italic');

  const isHeading =
    pPr.outlineLvl !== undefined ||
    /^heading\s*[1-6]$/i.test(styleId || '');
  if (pPr.keepNext || isHeading) {
    styles.push('break-after:avoid;page-break-after:avoid');
  }
  if (pPr.keepLines) {
    styles.push('break-inside:avoid;page-break-inside:avoid');
  }

  // If paragraph contains an image, prevent splitting across pages
  if (innerHtml.includes('<img ')) {
    styles.push('break-inside:avoid;page-break-inside:avoid');
  }

  let prefixBreak = hasPageBreak ? '<div class="docx-page-break"></div>\n' : '';
  let suffixBreak = hasTrailingPageBreak ? '\n<div class="docx-page-break"></div>' : '';

  // Pure horizontal rule paragraph (e.g. empty paragraph with bottom border)
  if (!innerHtml && hasBorders) {
    styles.push('height:1pt;line-height:1pt;font-size:1pt');
    return `${prefixBreak}<div class="docx-rule" style="${styles.join(';')}"></div>${suffixBreak}`;
  }

  // List item layout using clean hanging-indent flex/grid
  if (listMarker) {
    const markerWidth = Math.max(12, hanging || 16);
    const padLeft = Math.max(markerWidth, leftIndent || 18);
    // Replace margin-left with hanging-indent padding layout
    const filteredStyles = styles.filter((s) => !s.startsWith('margin-left:'));
    filteredStyles.push(`padding-left:${padLeft}pt`);
    filteredStyles.push(`text-indent:-${markerWidth}pt`);
    const markerColor = listMarker.rPr?.color || inheritedRPr.color || '';
    const markerStyle = [
      `display:inline-block`,
      `width:${markerWidth}pt`,
      `text-indent:0`,
      markerColor ? `color:${markerColor}` : '',
    ].filter(Boolean).join(';');
    return `${prefixBreak}<p class="docx-p docx-list-item" style="${filteredStyles.join(';')}"><span class="docx-marker" style="${markerStyle}">${escapeHtml(listMarker.text)}</span>${innerHtml}</p>${suffixBreak}`;
  }

  const tag = isHeading
    ? `h${Math.min(6, Math.max(1, (pPr.outlineLvl ?? Number((styleId || '').replace(/\D+/g, '')) - 1) + 1))}`
    : 'p';

  return `${prefixBreak}<${tag} class="docx-p" style="${styles.join(';')}">${innerHtml}</${tag}>${suffixBreak}`;
}

function renderTable(tblEl, ctx) {
  const tblPr = child(tblEl, 'tblPr');
  const tblBorders = parseTableBorders(tblPr && child(tblPr, 'tblBorders'), ctx.theme);
  const tblCellMar = parseCellMargins(tblPr && child(tblPr, 'tblCellMar'));
  const tblShdEl = tblPr && child(tblPr, 'shd');
  const tblBg = tblShdEl
    ? resolveColor(attr(tblShdEl, 'fill'), attr(tblShdEl, 'themeFill'), attr(tblShdEl, 'themeFillTint'), attr(tblShdEl, 'themeFillShade'), ctx.theme)
    : null;

  // Column widths from tblGrid
  const tblGrid = child(tblEl, 'tblGrid');
  const gridCols = tblGrid ? children(tblGrid, 'gridCol').map((g) => Number(attr(g, 'w') || 0)) : [];
  const totalGridW = gridCols.reduce((a, b) => a + b, 0);

  const trs = children(tblEl, 'tr');
  if (trs.length === 0) return '';

  // Build row/cell matrix to compute vMerge rowspans cleanly
  const rowMeta = trs.map((tr) => {
    const trPr = child(tr, 'trPr');
    const isHeader = Boolean(trPr && child(trPr, 'tblHeader'));
    const cantSplit = Boolean(trPr && child(trPr, 'cantSplit'));
    const trHeightEl = trPr && child(trPr, 'trHeight');
    const minHeightPt = trHeightEl ? twipsToPt(attr(trHeightEl, 'val')) : null;
    const cells = children(tr, 'tc').map((tc) => {
      const tcPr = child(tc, 'tcPr');
      const gridSpanEl = tcPr && child(tcPr, 'gridSpan');
      const colspan = gridSpanEl ? Math.max(1, Number(attr(gridSpanEl, 'val') || 1)) : 1;
      const vMergeEl = tcPr && child(tcPr, 'vMerge');
      let vMerge = null;
      if (vMergeEl) {
        const val = (attr(vMergeEl, 'val') || '').toLowerCase();
        vMerge = val === 'restart' ? 'restart' : 'continue';
      }
      return { tc, tcPr, colspan, vMerge, rowspan: 1, skip: false, colIdx: 0 };
    });
    return { tr, isHeader, cantSplit, minHeightPt, cells };
  });

  // Resolve column positions & vertical merges
  const activeVMergeByCol = new Map();
  for (const r of rowMeta) {
    let col = 0;
    for (const cell of r.cells) {
      cell.colIdx = col;
      if (cell.vMerge === 'restart') {
        activeVMergeByCol.set(col, cell);
      } else if (cell.vMerge === 'continue') {
        const master = activeVMergeByCol.get(col);
        if (master) {
          master.rowspan++;
          cell.skip = true;
        }
      } else {
        activeVMergeByCol.delete(col);
      }
      col += cell.colspan;
    }
  }

  // Table-level CSS
  const tblStyles = [
    'width:100%',
    'border-collapse:collapse',
    'table-layout:fixed',
    'margin:6pt 0 8pt 0',
  ];
  if (tblBg) tblStyles.push(`background-color:${tblBg}`);

  // Emit <colgroup> if gridCols are known
  let colgroupHtml = '';
  if (gridCols.length > 0 && totalGridW > 0) {
    colgroupHtml = `<colgroup>${gridCols
      .map((w) => `<col style="width:${((w / totalGridW) * 100).toFixed(3)}%" />`)
      .join('')}</colgroup>`;
  }

  const numRows = rowMeta.length;
  const renderRowHtml = (r, rIdx) => {
    const trStyles = [];
    if (r.cantSplit || r.cells.length <= 6) {
      trStyles.push('break-inside:avoid;page-break-inside:avoid');
    }
    if (r.minHeightPt && r.minHeightPt > 0) {
      trStyles.push(`min-height:${r.minHeightPt}pt`);
    }

    const totalCols = r.cells.reduce((sum, c) => sum + c.colspan, 0);
    const cellHtmls = [];

    for (const cell of r.cells) {
      if (cell.skip) continue;
      const tcPr = cell.tcPr;
      const tdStyles = [];

      // Shading
      const shdEl = tcPr && child(tcPr, 'shd');
      const bg = shdEl
        ? resolveColor(attr(shdEl, 'fill'), attr(shdEl, 'themeFill'), attr(shdEl, 'themeFillTint'), attr(shdEl, 'themeFillShade'), ctx.theme)
        : null;
      if (bg) tdStyles.push(`background-color:${bg}`);

      // Borders: tcBorders override tblBorders
      const tcBorders = parseTableBorders(tcPr && child(tcPr, 'tcBorders'), ctx.theme);
      const isFirstRow = rIdx === 0;
      const isLastRow = rIdx + cell.rowspan >= numRows;
      const isFirstCol = cell.colIdx === 0;
      const isLastCol = cell.colIdx + cell.colspan >= totalCols;

      const resolvedBorders = {
        top: tcBorders.top ?? (isFirstRow ? tblBorders.top : tblBorders.insideH),
        bottom: tcBorders.bottom ?? (isLastRow ? tblBorders.bottom : tblBorders.insideH),
        left: tcBorders.left ?? (isFirstCol ? tblBorders.left : tblBorders.insideV),
        right: tcBorders.right ?? (isLastCol ? tblBorders.right : tblBorders.insideV),
      };
      for (const side of ['top', 'right', 'bottom', 'left']) {
        if (resolvedBorders[side]) tdStyles.push(`border-${side}:${resolvedBorders[side]}`);
      }

      // Cell padding
      const tcMar = parseCellMargins(tcPr && child(tcPr, 'tcMar'));
      const padTop = tcMar.top ?? tblCellMar.top ?? 3.5;
      const padRight = tcMar.right ?? tblCellMar.right ?? 5.5;
      const padBottom = tcMar.bottom ?? tblCellMar.bottom ?? 3.5;
      const padLeft = tcMar.left ?? tblCellMar.left ?? 5.5;
      tdStyles.push(`padding:${padTop}pt ${padRight}pt ${padBottom}pt ${padLeft}pt`);

      // Vertical alignment
      const vAlignEl = tcPr && child(tcPr, 'vAlign');
      const vAlignVal = vAlignEl ? (attr(vAlignEl, 'val') || '').toLowerCase() : 'top';
      tdStyles.push(`vertical-align:${vAlignVal === 'center' ? 'middle' : vAlignVal || 'top'}`);

      // Explicit width fallback when no colgroup
      if (!colgroupHtml) {
        const tcW = tcPr && child(tcPr, 'tcW');
        if (tcW) {
          const wType = attr(tcW, 'type') || 'dxa';
          const wVal = Number(attr(tcW, 'w') || 0);
          if (wType === 'pct' && wVal > 0) tdStyles.push(`width:${(wVal / 50).toFixed(2)}%`);
          else if (wType === 'dxa' && wVal > 0) tdStyles.push(`width:${twipsToPt(wVal)}pt`);
        }
      }

      const attrs = [];
      if (cell.colspan > 1) attrs.push(`colspan="${cell.colspan}"`);
      if (cell.rowspan > 1) attrs.push(`rowspan="${cell.rowspan}"`);
      if (tdStyles.length > 0) attrs.push(`style="${tdStyles.join(';')}"`);

      const inner = renderBlockChildren(cell.tc, ctx, { inTable: true });
      const cellTag = r.isHeader ? 'th' : 'td';
      cellHtmls.push(`<${cellTag} ${attrs.join(' ')}>${inner || '&nbsp;'}</${cellTag}>`);
    }

    const trAttr = trStyles.length > 0 ? ` style="${trStyles.join(';')}"` : '';
    return `<tr${trAttr}>${cellHtmls.join('')}</tr>`;
  };

  // Split leading tblHeader rows into <thead> so multi-page tables repeat headers
  const headRows = [];
  const bodyRows = [];
  let inHead = true;
  rowMeta.forEach((r, idx) => {
    if (inHead && r.isHeader) {
      headRows.push(renderRowHtml(r, idx));
    } else {
      inHead = false;
      bodyRows.push(renderRowHtml(r, idx));
    }
  });

  const thead = headRows.length > 0 ? `<thead>${headRows.join('\n')}</thead>` : '';
  const tbody = bodyRows.length > 0 ? `<tbody>${bodyRows.join('\n')}</tbody>` : '';
  return `<table class="docx-table" style="${tblStyles.join(';')}">${colgroupHtml}${thead}${tbody}</table>`;
}

function renderBlockChildren(containerEl, ctx, opts = {}) {
  const html = [];
  for (const c of containerEl.children || []) {
    if (c.local === 'p') {
      const rendered = renderParagraph(c, ctx, opts);
      if (rendered) html.push(rendered);
    } else if (c.local === 'tbl') {
      const rendered = renderTable(c, ctx);
      if (rendered) html.push(rendered);
    } else if (c.local === 'sdt') {
      const sdtContent = child(c, 'sdtContent');
      if (sdtContent) {
        const rendered = renderBlockChildren(sdtContent, ctx, opts);
        if (rendered) html.push(rendered);
      }
    }
  }
  return html.join('\n');
}

// ============================================================================
// Main Public API: convertDocxToHtml
// ============================================================================

/**
 * Converts a .docx file into a self-contained HTML file inside `outDir`,
 * extracting all embedded media (diagrams, photos, charts) and preserving
 * full colors, shading, borders, tables, typography, headers, footers, and page setup.
 *
 * Returns { htmlPath, imageCount }.
 */
export async function convertDocxToHtml(docxPath, outDir, title = 'Document') {
  const unpackedDir = path.join(outDir, 'docx_unpacked');
  await fs.promises.mkdir(unpackedDir, { recursive: true });

  await execFileAsync('/usr/bin/unzip', ['-q', '-o', docxPath, '-d', unpackedDir], {
    timeout: 60_000,
    maxBuffer: 10 * 1024 * 1024,
  });

  const wordDir = path.join(unpackedDir, 'word');
  const [docXml, stylesXml, numberingXml, relsXml, themeXml, footnotesXml] = await Promise.all([
    readXmlIfExists(path.join(wordDir, 'document.xml')),
    readXmlIfExists(path.join(wordDir, 'styles.xml')),
    readXmlIfExists(path.join(wordDir, 'numbering.xml')),
    readXmlIfExists(path.join(wordDir, '_rels', 'document.xml.rels')),
    readXmlIfExists(path.join(wordDir, 'theme', 'theme1.xml')),
    readXmlIfExists(path.join(wordDir, 'footnotes.xml')),
  ]);

  if (!docXml) {
    throw new Error(`Invalid .docx archive: missing word/document.xml in ${path.basename(docxPath)}`);
  }

  const theme = parseTheme(themeXml);
  const rels = parseRels(relsXml);
  const styleRegistry = parseStyles(stylesXml, theme);
  const numbering = parseNumbering(numberingXml, theme);

  const normalChain = resolveStyleChain(styleRegistry.defaultParagraphStyleId, styleRegistry);
  const baseRPr = mergeProps(
    { fontFamily: theme.minorFont || 'Calibri', fontSizePt: 11, color: '#1A2330' },
    mergeProps(styleRegistry.defaultRPr, normalChain.rPr),
  );

  const ctx = {
    theme,
    rels,
    styleRegistry,
    numbering,
    baseRPr,
    defaultRPr: baseRPr,
    unpackedDir,
    htmlDir: outDir,
    listCounters: new Map(),
    imageCount: 0,
  };

  const bodyEl = findFirst(docXml, 'body');
  if (!bodyEl) {
    throw new Error(`Invalid .docx archive: missing w:body in ${path.basename(docxPath)}`);
  }

  // Page setup from final w:sectPr
  const sectPr = child(bodyEl, 'sectPr') || findFirst(bodyEl, 'sectPr');
  let pageWidthPt = 595.28; // A4 default
  let pageHeightPt = 841.89;
  let marginTopPt = 54;
  let marginRightPt = 54;
  let marginBottomPt = 54;
  let marginLeftPt = 54;
  let headerCss = '';
  let footerCss = '';
  let hasTitlePg = false;

  if (sectPr) {
    const pgSz = child(sectPr, 'pgSz');
    if (pgSz) {
      const w = twipsToPt(attr(pgSz, 'w'));
      const h = twipsToPt(attr(pgSz, 'h'));
      if (w && h) {
        pageWidthPt = w;
        pageHeightPt = h;
      }
    }
    const pgMar = child(sectPr, 'pgMar');
    if (pgMar) {
      marginTopPt = twipsToPt(attr(pgMar, 'top')) ?? marginTopPt;
      marginRightPt = twipsToPt(attr(pgMar, 'right')) ?? marginRightPt;
      marginBottomPt = twipsToPt(attr(pgMar, 'bottom')) ?? marginBottomPt;
      marginLeftPt = twipsToPt(attr(pgMar, 'left')) ?? marginLeftPt;
    }

    hasTitlePg = Boolean(child(sectPr, 'titlePg'));

    // Resolve default header and footer
    const hdrRef = children(sectPr, 'headerReference').find((r) => (attr(r, 'type') || 'default') === 'default');
    const ftrRef = children(sectPr, 'footerReference').find((r) => (attr(r, 'type') || 'default') === 'default');

    if (hdrRef) {
      const rel = rels.get(attr(hdrRef, 'id'));
      if (rel) {
        const hdrXml = await readXmlIfExists(path.join(wordDir, rel.target));
        headerCss = extractMarginBoxStyles(hdrXml, 'top', ctx);
      }
    }
    if (ftrRef) {
      const rel = rels.get(attr(ftrRef, 'id'));
      if (rel) {
        const ftrXml = await readXmlIfExists(path.join(wordDir, rel.target));
        footerCss = extractMarginBoxStyles(ftrXml, 'bottom', ctx);
      }
    }
  }

  // Render document body
  let bodyHtml = renderBlockChildren(bodyEl, ctx);

  // Append footnotes if present and referenced
  if (footnotesXml && bodyHtml.includes('class="docx-fn-ref"')) {
    const fnItems = [];
    for (const fn of findAll(footnotesXml, 'footnote')) {
      const fid = attr(fn, 'id');
      const ftype = attr(fn, 'type');
      if (!fid || Number(fid) <= 0 || ftype === 'separator' || ftype === 'continuationSeparator') continue;
      const fnHtml = renderBlockChildren(fn, ctx);
      if (fnHtml.trim()) {
        fnItems.push(`<div class="docx-footnote"><span class="docx-fn-num">[${escapeHtml(fid)}]</span> ${fnHtml}</div>`);
      }
    }
    if (fnItems.length > 0) {
      bodyHtml += `\n<section class="docx-footnotes"><hr />${fnItems.join('\n')}</section>`;
    }
  }

  const firstPageCss = hasTitlePg
    ? `@page :first {\n  @top-left { content: none; background: none; }\n  @top-center { content: none; background: none; }\n  @top-right { content: none; background: none; }\n  @bottom-left { content: none; background: none; }\n  @bottom-center { content: none; background: none; }\n  @bottom-right { content: none; background: none; }\n}`
    : '';

  const css = `
@page {
  size: ${pageWidthPt}pt ${pageHeightPt}pt;
  margin: ${marginTopPt}pt ${marginRightPt}pt ${marginBottomPt}pt ${marginLeftPt}pt;
${headerCss}
${footerCss}
}
${firstPageCss}
* {
  box-sizing: border-box;
  -webkit-print-color-adjust: exact !important;
  print-color-adjust: exact !important;
}
html, body {
  margin: 0;
  padding: 0;
  background: #FFFFFF;
  color: ${baseRPr.color || '#1A2330'};
  font-family: ${mapFontStack(baseRPr.fontFamily || 'Calibri')};
  font-size: ${baseRPr.fontSizePt || 11}pt;
  line-height: 1.35;
  word-wrap: break-word;
  overflow-wrap: break-word;
}
.docx-p {
  orphans: 2;
  widows: 2;
}
h1, h2, h3, h4, h5, h6 {
  font-weight: 700;
  break-after: avoid;
  page-break-after: avoid;
}
a {
  color: #1B365D;
  text-decoration: underline;
}
img {
  max-width: 100% !important;
  height: auto !important;
  page-break-inside: avoid;
  break-inside: avoid;
}
.docx-table {
  width: 100%;
  border-collapse: collapse;
  word-wrap: break-word;
  overflow-wrap: break-word;
}
.docx-table thead {
  display: table-header-group;
}
.docx-table td > :first-child,
.docx-table th > :first-child {
  margin-top: 0 !important;
}
.docx-table td > :last-child,
.docx-table th > :last-child {
  margin-bottom: 0 !important;
}
.docx-page-break {
  break-before: page;
  page-break-before: always;
  height: 0;
  margin: 0;
  padding: 0;
}
.docx-textbox {
  border: 0.75pt solid #CBD5E1;
  background: #F8FAFC;
  padding: 6pt 8pt;
  margin: 6pt 0;
  break-inside: avoid;
}
.docx-math {
  font-family: "Cambria Math", "STIX Two Math", Georgia, serif;
  font-style: italic;
}
.docx-footnotes {
  margin-top: 16pt;
  font-size: 9pt;
  color: #475569;
}
.docx-footnotes hr {
  border: none;
  border-top: 0.75pt solid #CBD5E1;
  margin-bottom: 8pt;
}
.docx-footnote {
  margin-bottom: 4pt;
}
.docx-fn-num {
  font-weight: 700;
  margin-right: 4pt;
}
`;

  const htmlDoc = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(title)}</title>
  <style>${css}</style>
</head>
<body>
${bodyHtml}
</body>
</html>`;

  const htmlPath = path.join(outDir, 'document.html');
  await fs.promises.writeFile(htmlPath, htmlDoc, 'utf8');
  return { htmlPath, imageCount: ctx.imageCount };
}
