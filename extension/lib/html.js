import { isHttpUrl } from './net.js';

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  ndash: '\u2013', mdash: '\u2014', hellip: '\u2026',
  lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201c', rdquo: '\u201d',
  middot: '\u00b7', copy: '\u00a9', reg: '\u00ae', trade: '\u2122'
};

function safeFromCode(code) {
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return '';
  if (code >= 0xd800 && code <= 0xdfff) return '';
  try { return String.fromCodePoint(code); } catch (e) { return ''; }
}

export function decodeEntities(text) {
  return String(text || '')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => safeFromCode(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => safeFromCode(parseInt(dec, 10)))
    .replace(/&([a-zA-Z]+);/g, (raw, name) => Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, name) ? NAMED_ENTITIES[name] : raw);
}

const INLINE_TAG_NAME = 'a|span|b|strong|i|em|u|s|del|strike|code|kbd|sup|sub|small|abbr|cite|time|mark|font|var|samp|q|wbr';
const INLINE_TAG_RE = new RegExp('<\\/?(?:' + INLINE_TAG_NAME + ')\\b(?:"[^"]*"|\'[^\']*\'|[^>])*>', 'gi');

export function stripTags(html) {
  const raw = String(html || '');
  // No '>' anywhere means no complete tag: skip the scans (a tag-open with no
  // closer makes every start position scan to EOF — O(n²) on hostile input)
  if (raw.indexOf('>') === -1) return collapseWhitespace(raw.replace(/</g, ' '));
  // Strip inline tags to '' so adjacent punctuation stays flush ("word," not
  // "word ,"); strip block tags with quoted-attr safety to ' '.
  return raw
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(INLINE_TAG_RE, '')
    .replace(/<[a-zA-Z!/](?:"[^"]*"|'[^']*'|[^>"'])*>/g, ' ')
    .replace(/<[^>]*>/g, ' ');
}

export function collapseWhitespace(text) {
  return String(text || '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

export function cleanText(html) {
  if (!html) return '';
  const unwrapped = String(html).replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  return collapseWhitespace(decodeEntities(stripTags(unwrapped)));
}

export function htmlToText(html) {
  const t = String(html || '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template|iframe|head|select|form|nav|footer)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(br|hr)\b[^>]*>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|section|article|blockquote|pre|table|dl|ul|ol)>/gi, '\n')
    .replace(/<(p|div|li|tr|h[1-6]|section|article|blockquote|pre|table|dl|ul|ol)\b[^>]*>/gi, '\n');
  return collapseWhitespace(decodeEntities(stripTags(t)));
}

export function absUrl(href, baseUrl) {
  try { return new URL(href, baseUrl).href; } catch (e) { return href || ''; }
}

export function extractJsonLdMeta(html) {
  const out = {};
  const re = /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    try {
      const parsed = JSON.parse(m[1].trim());
      const items = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed['@graph']) ? parsed['@graph'] : [parsed]);
      for (const obj of items) {
        if (!obj || typeof obj !== 'object') continue;
        if (!out.title && typeof (obj.headline || obj.name) === 'string') out.title = cleanText(obj.headline || obj.name);
        if (!out.description && typeof obj.description === 'string') out.description = cleanText(obj.description);
        if (!out.published_time && typeof obj.datePublished === 'string') out.published_time = obj.datePublished.trim();
        if (!out.author && obj.author) {
          const a = Array.isArray(obj.author) ? obj.author[0] : obj.author;
          if (typeof a === 'string') out.author = cleanText(a);
          else if (a && typeof a.name === 'string') out.author = cleanText(a.name);
        }
        if (!out.site_name && obj.publisher && typeof obj.publisher.name === 'string') {
          out.site_name = cleanText(obj.publisher.name);
        }
      }
    } catch (e) { /* ignore invalid JSON-LD */ }
  }
  return out;
}

export function extractMetadata(html, baseUrl) {
  const metaAttr = (attrName, attrVal) => {
    const tagRe = new RegExp('<meta\\b[^>]*\\b' + attrName + '=["\']' + attrVal + '["\'][^>]*>', 'i');
    const tag = html.match(tagRe);
    if (!tag) return '';
    const c = tag[0].match(/\bcontent=(?:"([^"]*)"|'([^']*)')/i);
    return c ? cleanText(c[1] !== undefined ? c[1] : c[2]) : '';
  };
  const meta = {};
  const og = (prop) => metaAttr('property', prop);
  const nm = (name) => metaAttr('name', name);
  meta.title = og('og:title') || nm('twitter:title');
  meta.description = og('og:description') || nm('description') || nm('twitter:description');
  meta.site_name = og('og:site_name');
  meta.published_time = og('article:published_time') || nm('date') || nm('pubdate');
  meta.author = nm('author');
  const linkTag = html.match(/<link\b[^>]*\brel=["']canonical["'][^>]*>/i);
  if (linkTag) {
    const h = linkTag[0].match(/\bhref=(?:"([^"]*)"|'([^']*)')/i);
    const canonical = h ? cleanText(h[1] !== undefined ? h[1] : h[2]) : '';
    if (canonical) {
      const abs = absUrl(decodeEntities(canonical), baseUrl);
      if (isHttpUrl(abs)) meta.canonical = abs;
    }
  }
  const ld = extractJsonLdMeta(html);
  for (const k of ['title', 'description', 'published_time', 'author', 'site_name']) {
    if (!meta[k] && ld[k]) meta[k] = ld[k];
  }
  for (const k of Object.keys(meta)) {
    if (!meta[k]) delete meta[k];
  }
  return Object.keys(meta).length > 0 ? meta : null;
}

function encodeMdUrl(url) {
  return String(url || '').replace(/\(/g, '%28').replace(/\)/g, '%29');
}

// Fandom thumbnail URLs carry the render width in the path
// (/revision/latest/scale-to-width-down/NN). Tiny widths render as unreadable
// specks in a Markdown preview, so raise them to a readable floor; larger
// widths pass through unchanged.
function upgradeThumbUrl(url) {
  return String(url || '').replace(
    /\/scale-to-width-down\/(\d+)(?=\?|$)/i,
    (m, n) => '/scale-to-width-down/' + Math.max(Number(n), 400)
  );
}

function escapeMdLabel(label) {
  return String(label || '').replace(/\[/g, '\\[').replace(/\]/g, '\\]');
}

function formatMdLink(label, abs) {
  const trimmed = String(label || '').trim();
  if (!trimmed) return '';
  if (/^!\[/.test(trimmed)) return '[' + trimmed + '](' + encodeMdUrl(abs) + ')';
  return '[' + escapeMdLabel(trimmed) + '](' + encodeMdUrl(abs) + ')';
}

function wrapInlineDelim(inner, delim) {
  const raw = String(inner || '');
  const m = raw.match(/^(\s*)([\s\S]*?)(\s*)$/);
  const core = m ? m[2].trim() : raw.trim();
  if (!core) return '';
  return (m ? m[1] : '') + delim + core + delim + (m ? m[3] : '');
}

function isTinyIconImg(tag, srcAbs, alt) {
  // Only UI chrome (Fandom/Vector icon classes) is dropped here. Size- and
  // name-based rules misfired on real wiki content: Fandom avatar files are
  // named *_Icon.png and rendered as small thumbnails, so e.g. every YoRHa
  // character portrait was stripped (2026-12-22). Small thumbnails are kept
  // and upscaled by upgradeThumbUrl instead.
  return /\b(?:wds-icon|mw-ui-icon|vector-icon)\b/i.test(tag);
}

function stripReferenceSups(html) {
  return String(html || '').replace(/<sup\b[^>]*class="[^"]*\breference\b[^"]*"[^>]*>([\s\S]*?)<\/sup>/gi, (_, inner) => {
    const txt = decodeEntities(stripTags(inner)).replace(/\s+/g, ' ').replace(/\[\s*([^\]]+?)\s*\]/g, '[$1]').trim();
    return txt || '';
  });
}

function stripBalancedTagByMarker(html, openRe, tagName) {
  let out = '';
  let pos = 0;
  let m;
  while ((m = openRe.exec(html)) !== null) {
    if (m.index < pos) continue;
    const start = m.index;
    const contentStart = start + m[0].length;
    const innerRe = new RegExp('<(\\/)?' + tagName + '\\b[^>]*>', 'gi');
    innerRe.lastIndex = contentStart;
    let depth = 1;
    let t;
    let end = -1;
    while ((t = innerRe.exec(html)) !== null) {
      depth += t[1] ? -1 : 1;
      if (depth === 0) { end = t.index + t[0].length; break; }
    }
    if (end === -1) continue;
    out += html.slice(pos, start);
    pos = end;
    openRe.lastIndex = pos;
  }
  return pos === 0 ? html : out + html.slice(pos);
}

function inlineMarkdown(fragment, baseUrl) {
  let s = stripReferenceSups(fragment);
  s = s.replace(/<a\b[^>]*>\s*<img\b[^>]*>\s*<\/a>/gi, (full) => {
    const srcM = full.match(/\bsrc=(?:"([^"]*)"|'([^']*)')/i);
    const src = srcM ? (srcM[1] !== undefined ? srcM[1] : srcM[2]) : '';
    const abs = src ? absUrl(decodeEntities(src), baseUrl) : '';
    const altM = full.match(/\balt=(?:"([^"]*)"|'([^']*)')/i);
    const alt = collapseWhitespace(decodeEntities((altM && (altM[1] !== undefined ? altM[1] : altM[2])) || '')).replace(/[\[\]]/g, '');
    if (!/^https?:/i.test(abs) || isTinyIconImg(full, abs, alt)) return '';
    return full;
  });
  s = s.replace(/<img\b[^>]*\bsrc=(?:"([^"]*)"|'([^']*)')[^>]*>/gi, (tag, s1, s2) => {
    const src = s1 !== undefined ? s1 : s2;
    const abs = absUrl(decodeEntities(src), baseUrl);
    if (!/^https?:/i.test(abs)) return ' ';
    const altM = tag.match(/\balt=(?:"([^"]*)"|'([^']*)')/i);
    const alt = collapseWhitespace(decodeEntities((altM && (altM[1] !== undefined ? altM[1] : altM[2])) || '')).replace(/[\[\]]/g, '');
    if (isTinyIconImg(tag, abs, alt)) return '';
    return alt ? ' ![' + alt + '](' + encodeMdUrl(upgradeThumbUrl(abs)) + ') ' : ' ';
  });
  s = s.replace(/<img\b[^>]*>/gi, ' ');
  s = s.replace(/<a\b[^>]*\bhref=(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi, (_, h1, h2, text) => {
    const href = h1 !== undefined ? h1 : h2;
    const label = collapseWhitespace(decodeEntities(stripTags(text)));
    if (!label) return '';
    const abs = absUrl(decodeEntities(href), baseUrl);
    return /^https?:/i.test(abs) ? formatMdLink(label, abs) : label;
  });
  s = s.replace(/<(?:b|strong)\b[^>]*>([\s\S]*?)<\/(?:b|strong)>/gi, (_, inner) => wrapInlineDelim(inner, '**'));
  s = s.replace(/<(?:i|em)\b[^>]*>([\s\S]*?)<\/(?:i|em)>/gi, (_, inner) => wrapInlineDelim(inner, '*'));
  s = s.replace(/<(?:del|s|strike)\b[^>]*>([\s\S]*?)<\/(?:del|s|strike)>/gi, (_, inner) => wrapInlineDelim(inner, '~~'));
  s = s.replace(/<(?:code|kbd)\b[^>]*>([\s\S]*?)<\/(?:code|kbd)>/gi, (_, inner) => wrapInlineDelim(inner, '`'));
  s = s.replace(/<br\b[^>]*>/gi, ' ');
  return collapseWhitespace(decodeEntities(stripTags(s)))
    .replace(/ +([,.;:!?](?:\s|$))/g, '$1')
    .replace(/\*{4,}/g, '**');
}

function tableToMarkdown(inner, baseUrl) {
  const capMatch = inner.match(/<caption[^>]*>([\s\S]*?)<\/caption>/i);
  const rows = [];
  const trRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  let m;
  while ((m = trRe.exec(inner)) !== null) {
    const cells = [];
    const cellRe = /<(?:th|td)\b[^>]*>([\s\S]*?)<\/(?:th|td)>/gi;
    let c;
    while ((c = cellRe.exec(m[1])) !== null) {
      cells.push(inlineMarkdown(c[1], baseUrl).replace(/\|/g, '\\|'));
    }
    if (cells.length) rows.push(cells);
  }
  if (!rows.length) return '';
  const width = Math.max(...rows.map(r => r.length));
  const pad = r => { const out = r.slice(); while (out.length < width) out.push(''); return out; };
  const lines = [];
  if (capMatch) {
    const cap = inlineMarkdown(capMatch[1], baseUrl);
    if (cap) lines.push('_' + cap + '_', '');
  }
  lines.push('| ' + pad(rows[0]).join(' | ') + ' |');
  lines.push('| ' + Array(width).fill('---').join(' | ') + ' |');
  for (let i = 1; i < rows.length; i++) lines.push('| ' + pad(rows[i]).join(' | ') + ' |');
  return lines.join('\n');
}

function convertTables(html, baseUrl) {
  // depth-counted: the previous lazy ([\s\S]*?)<\/table> truncated at the
  // first inner </table>, mangling nested tables
  let out = '';
  let pos = 0;
  const openRe = /<table\b[^>]*>/gi;
  let m;
  while ((m = openRe.exec(html)) !== null) {
    if (m.index < pos) continue;
    const contentStart = m.index + m[0].length;
    const tagRe = /<(\/)?table\b[^>]*>/gi;
    tagRe.lastIndex = contentStart;
    let depth = 1;
    let t;
    let end = -1;
    while ((t = tagRe.exec(html)) !== null) {
      depth += t[1] ? -1 : 1;
      if (depth === 0) { end = t.index; break; }
    }
    if (end === -1) continue;
    out += html.slice(pos, m.index) + tableToMarkdown(html.slice(contentStart, end), baseUrl);
    const closeM = /^<\/table[^>]*>/i.exec(html.slice(end));
    pos = end + (closeM ? closeM[0].length : 0);
    openRe.lastIndex = pos;
  }
  if (pos === 0) return html;
  return out + html.slice(pos);
}

function convertInfoboxes(html, baseUrl, collected) {
  return html.replace(/<aside\b[^>]*portable-infobox[^>]*>([\s\S]*?)<\/aside>/gi, (_, inner) => {
    const lines = [];
    const title = inlineMarkdown((inner.match(/<(?:h1|h2)\b[^>]*>([\s\S]*?)<\/(?:h1|h2)>/i) || [])[1] || '', baseUrl);
    if (title) lines.push('## ' + title + ' (Infobox)', '');
    const img = inner.match(/<img\b[^>]*\bsrc=(?:"([^"]*)"|'([^']*)')[^>]*>/i);
    if (img) {
      const srcVal = img[1] !== undefined ? img[1] : img[2];
      const alt = ((img[0].match(/\balt=(?:"([^"]*)"|'([^']*)')/i) || [])[1] || '').replace(/[\[\]]/g, '');
      const src = absUrl(decodeEntities(srcVal), baseUrl);
      if (/^https?:/i.test(src)) lines.push('![' + alt + '](' + encodeMdUrl(upgradeThumbUrl(src)) + ')', '');
    }
    const rows = [];
    const dataRe = /<div\b[^>]*pi-data\b[^>]*>\s*<h3\b[^>]*>([\s\S]*?)<\/h3>\s*<div\b[^>]*>([\s\S]*?)<\/div>/gi;
    let d;
    while ((d = dataRe.exec(inner)) !== null) {
      const field = inlineMarkdown(d[1], baseUrl).replace(/\|/g, '\\|');
      const valHtml = d[2].replace(/<\/(?:li|p|div)>/gi, '; ').replace(/<br\b[^>]*>/gi, '; ');
      const val = inlineMarkdown(valHtml, baseUrl).replace(/(?:;\s*)+$/g, '').replace(/\s*;\s*/g, '; ').replace(/\|/g, '\\|');
      rows.push([field, val]);
    }
    if (rows.length) {
      lines.push('| Field | Value |', '| --- | --- |');
      for (const r of rows) lines.push('| ' + r[0] + ' | ' + r[1] + ' |');
    }
    const block = lines.join('\n');
    return block ? '\n' + block + '\n' : '\n';
  });
}

export function htmlToMarkdown(html, baseUrl) {
  let t = String(html || '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|template|iframe|head|select|form|nav|footer)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    // flat per-span match only: the previous nested-alternation form
    // ((?:<span...>|[\s\S])*?<\/span>) was exponentially backtrackable on
    // crafted unclosed-span HTML
    .replace(/<span\b[^>]*class="[^"]*mw-editsection[^"]*"[^>]*>[\s\S]*?<\/span>/gi, ' ')
    .replace(/<a\b[^>]*\b(?:veaction=edit|action=edit(?:&amp;|&)section=)[^>]*>[\s\S]*?<\/a>/gi, ' ');
  t = stripBalancedTagByMarker(t, /<div\b[^>]*(?:\bid=["']toc["']|\bclass=["'][^"']*\btoc\b[^"']*["'])[^>]*>/gi, 'div');
  t = stripBalancedTagByMarker(t, /<span\b[^>]*style=["'][^"']*display\s*:\s*none[^"']*["'][^>]*>/gi, 'span');
  t = stripBalancedTagByMarker(t, /<div\b[^>]*style=["'][^"']*display\s*:\s*none[^"']*["'][^>]*>/gi, 'div');
  t = stripReferenceSups(t);
  t = t.replace(/<math\b[\s\S]*?<\/math>/gi, (mathEl) => {
    let tex = '';
    const dmw = mathEl.match(/data-mw='([^']*)'/i);
    if (dmw) {
      try {
        const obj = JSON.parse(dmw[1]);
        tex = obj && obj.body && typeof obj.body.extsrc === 'string' ? obj.body.extsrc : '';
      } catch (e) { /* fall through */ }
    }
    if (!tex) {
      const ann = mathEl.match(/<annotation[^>]*encoding="application\/x-tex"[^>]*>([\s\S]*?)<\/annotation>/i);
      const alt = mathEl.match(/alttext="([^"]*)"/i);
      tex = (ann && ann[1]) || (alt && alt[1]) || '';
    }
    return tex ? ' $' + decodeEntities(tex).replace(/\$/g, '\\$') + '$ ' : ' ';
  });
  t = t.replace(/<annotation[^>]*encoding="application\/x-tex"[^>]*>([\s\S]*?)<\/annotation>/gi, (_, tex) => {
    return ' $' + decodeEntities(tex).replace(/\$/g, '\\$') + '$ ';
  });
  t = t.replace(/\sdata-mw=(?:'[^']*'|"[^"]*")/gi, '');
  t = t.replace(/<(h[1-6]|a)\b([^>]*)>([\s\S]*?)<\/\1>/gi, (_, tag, attrs, inner) => {
    return '<' + tag + attrs + '>' + inner.replace(/<svg\b[\s\S]*?<\/svg>/gi, ' ') + '</' + tag + '>';
  });
  t = t.replace(/<pre\b[^>]*class="[^"]*mermaid[^"]*"[^>]*>([\s\S]*?)<\/pre>/gi, (_, code) => {
    return '\n```mermaid\n' + collapseWhitespace(decodeEntities(stripTags(code))) + '\n```\n';
  });
  t = t.replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, (svg) => {
    if (/\b(?:wds-icon|mw-ui-icon|vector-icon)\b/i.test(svg)) return ' ';
    return '\n```svg\n' + svg.replace(/\s+/g, ' ') + '\n```\n';
  });
  t = convertInfoboxes(t, baseUrl);
  t = convertTables(t, baseUrl);
  const codeBlocks = [];
  t = t.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_, code) => {
    const langM = code.match(/<code\b[^>]*class="[^"]*\blanguage-([a-zA-Z0-9_+-]+)\b[^"]*"/i);
    const langTag = langM ? langM[1].toLowerCase() : '';
    const cleanedCode = code
      .replace(/<br\b[^>]*>/gi, '\n')
      .replace(/<\/?(?:code|pre|span|a|strong|em|b|i|u|mark|small|sub|sup|font|div)\b[^>]*>/gi, '');
    const rawCode = decodeEntities(cleanedCode)
      .replace(/\r\n?/g, '\n')
      .replace(/^\n+|\n+$/g, '');
    const slot = codeBlocks.length;
    codeBlocks.push('```' + langTag + '\n' + rawCode + '\n```');
    return '\n\uE000SE_CB_' + slot + '\uE000\n';
  });
  t = t.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, lvl, txt) => {
    return '\n' + '#'.repeat(Number(lvl)) + ' ' + inlineMarkdown(txt, baseUrl) + '\n';
  });
  t = t.replace(/<div\b[^>]*class="[^"]*\bhatnote\b[^"]*"[^>]*>([\s\S]*?)<\/div>/gi, (_, note) => {
    const line = inlineMarkdown(note, baseUrl);
    return line ? '\n_' + line + '_\n' : '\n';
  });
  t = t.replace(/<dt\b[^>]*>([\s\S]*?)<\/dt>/gi, (_, dt) => {
    const d = inlineMarkdown(dt, baseUrl);
    return d ? '\n**' + d + '**\n' : '\n';
  });
  t = t.replace(/<a\b[^>]*>\s*<img\b[^>]*>\s*<\/a>/gi, (full) => {
    const srcM = full.match(/\bsrc=(?:"([^"]*)"|'([^']*)')/i);
    const src = srcM ? (srcM[1] !== undefined ? srcM[1] : srcM[2]) : '';
    const abs = src ? absUrl(decodeEntities(src), baseUrl) : '';
    const altM = full.match(/\balt=(?:"([^"]*)"|'([^']*)')/i);
    const alt = ((altM && (altM[1] !== undefined ? altM[1] : altM[2])) || '').replace(/[\[\]]/g, '');
    if (!/^https?:/i.test(abs) || isTinyIconImg(full, abs, alt)) return '';
    return full;
  });
  t = t.replace(/<img\b[^>]*\bsrc=(?:"([^"]*)"|'([^']*)')[^>]*>/gi, (tag, s1, s2) => {
    const src = s1 !== undefined ? s1 : s2;
    const abs = absUrl(decodeEntities(src), baseUrl);
    if (!/^https?:/i.test(abs)) return ' ';
    const altM = tag.match(/\balt=(?:"([^"]*)"|'([^']*)')/i);
    const alt = ((altM && (altM[1] !== undefined ? altM[1] : altM[2])) || '').replace(/[\[\]]/g, '');
    if (isTinyIconImg(tag, abs, alt)) return '';
    return '![' + alt + '](' + encodeMdUrl(upgradeThumbUrl(abs)) + ')';
  });
  t = t.replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_, q) => {
    return '\n> ' + inlineMarkdown(q, baseUrl).replace(/\n/g, '\n> ') + '\n';
  });
  // Lists: innermost-first recursive conversion. The flat li replace closed on
  // the first inner </li>, flattening nested lists into orphaned tags.
  const itemToMdLines = (item) => {
    // like inlineMarkdown but newline-preserving so nested/converted list
    // content keeps its structure
    let s = stripReferenceSups(item);
    s = s.replace(/<a\b[^>]*>\s*<img\b[^>]*>\s*<\/a>/gi, (full) => {
      const srcM = full.match(/\bsrc=(?:"([^"]*)"|'([^']*)')/i);
      const src = srcM ? (srcM[1] !== undefined ? srcM[1] : srcM[2]) : '';
      const abs = src ? absUrl(decodeEntities(src), baseUrl) : '';
      const altM = full.match(/\balt=(?:"([^"]*)"|'([^']*)')/i);
      const alt = collapseWhitespace(decodeEntities((altM && (altM[1] !== undefined ? altM[1] : altM[2])) || '')).replace(/[\[\]]/g, '');
      if (!/^https?:/i.test(abs) || isTinyIconImg(full, abs, alt)) return '';
      return full;
    });
    s = s.replace(/<img\b[^>]*\bsrc=(?:"([^"]*)"|'([^']*)')[^>]*>/gi, (tag, s1, s2) => {
      const src = s1 !== undefined ? s1 : s2;
      const abs = absUrl(decodeEntities(src), baseUrl);
      if (!/^https?:/i.test(abs)) return ' ';
      const altM = tag.match(/\balt=(?:"([^"]*)"|'([^']*)')/i);
      const alt = collapseWhitespace(decodeEntities((altM && (altM[1] !== undefined ? altM[1] : altM[2])) || '')).replace(/[\[\]]/g, '');
      if (isTinyIconImg(tag, abs, alt)) return '';
      return alt ? ' ![' + alt + '](' + encodeMdUrl(upgradeThumbUrl(abs)) + ') ' : ' ';
    });
    s = s.replace(/<a\b[^>]*\bhref=(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi, (_, h1, h2, text) => {
      const href = h1 !== undefined ? h1 : h2;
      const label = collapseWhitespace(decodeEntities(stripTags(text)));
      if (!label) return '';
      const abs = absUrl(decodeEntities(href), baseUrl);
      return /^https?:/i.test(abs) ? formatMdLink(label, abs) : label;
    });
    s = s.replace(/<(?:b|strong)\b[^>]*>([\s\S]*?)<\/(?:b|strong)>/gi, (_, inner) => wrapInlineDelim(inner, '**'));
    s = s.replace(/<(?:i|em)\b[^>]*>([\s\S]*?)<\/(?:i|em)>/gi, (_, inner) => wrapInlineDelim(inner, '*'));
    s = s.replace(/<(?:code|kbd)\b[^>]*>([\s\S]*?)<\/(?:code|kbd)>/gi, (_, inner) => wrapInlineDelim(inner, '`'));
    s = s.replace(/<br\b[^>]*>/gi, '\n');
    s = decodeEntities(stripTags(s));
    return s.replace(/[ \t]+/g, ' ').replace(/ +([,.;:!?](?:\s|$))/g, '$1').replace(/ ?\n ?/g, '\n').replace(/\n{2,}/g, '\n').trim();
  };
  const renderList = (tag, inner) => {
    // split top-level <li> items by depth so nested lists stay inside their item
    const items = [];
    const liRe = /<(\/)?li\b[^>]*>/gi;
    let depth = 0;
    let itemStart = -1;
    let lm;
    while ((lm = liRe.exec(inner)) !== null) {
      if (lm[1]) {
        depth--;
        if (depth === 0 && itemStart >= 0) { items.push(inner.slice(itemStart, lm.index)); itemStart = -1; }
      } else {
        depth++;
        if (depth === 1) itemStart = lm.index + lm[0].length;
      }
    }
    const lines = [];
    let n = 0;
    for (const item of items) {
      n++;
      const rendered = itemToMdLines(item).replace(/\n/g, tag === 'ol' ? '\n   ' : '\n  ');
      lines.push((tag === 'ol' ? n + '. ' : '- ') + rendered);
    }
    return '\n' + lines.join('\n') + '\n';
  };
  let listPrev = '';
  let listLoops = 0;
  while (listPrev !== t && listLoops < 12) {
    listPrev = t;
    // innermost-first: only convert list blocks containing no nested lists
    t = t.replace(/<(ul|ol)\b[^>]*>((?:(?!<(?:ul|ol)\b)[\s\S])*?)<\/\1>/gi, (_, tag, inner) => renderList(tag.toLowerCase(), inner));
    listLoops++;
  }
  t = t.replace(/<hr\b[^>]*>/gi, '\n---\n');
  t = t.replace(/<br\b[^>]*>/gi, '\n');
  t = t.replace(/<figcaption[^>]*>([\s\S]*?)<\/figcaption>/gi, (_, cap) => {
    const c = inlineMarkdown(cap, baseUrl);
    return c ? '\n_Caption: ' + c + '_\n' : '\n';
  });
  t = t.replace(/<p\b[^>]*>([\s\S]*?)<\/p>/gi, (full, inner) => {
    if (inner.includes('```')) return full;
    const p = inlineMarkdown(inner, baseUrl);
    return p ? '\n' + p + '\n' : '\n';
  });
  t = t.replace(/<\/(?:p|div|section|article|h[1-6]|dl|dd|dt|ul|ol|table|tr|figure|figcaption|aside|main|header)>/gi, '\n');
  t = t.replace(/<a\b[^>]*\bhref=(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi, (_, h1, h2, text) => {
    const href = h1 !== undefined ? h1 : h2;
    const label = collapseWhitespace(decodeEntities(stripTags(text)));
    if (!label) return '';
    const abs = absUrl(decodeEntities(href), baseUrl);
    return /^https?:/i.test(abs) ? formatMdLink(label, abs) : label;
  });
  const decoded = decodeEntities(stripTags(t));
  const rawLines = decoded.split('\n').map(l => {
    const m = l.match(/^([ \t]*)(.*)$/);
    const body = (m ? m[2] : l)
      .replace(/[ \t]+/g, ' ')
      .replace(/ +([,.;:!?](?:\s|$))/g, '$1')
      .trimEnd();
    if (!body) return '';
    if (m && m[1] && /^(?:[-*]|\d+\.)\s/.test(body)) return m[1].slice(0, 8) + body;
    return body;
  });
  // Drop redundant plain caption lines directly matching the previous image alt text.
  const lines = [];
  let prevImgAlt = '';
  for (const ln of rawLines) {
    if (!ln) {
      lines.push('');
      continue;
    }
    const imgM = ln.match(/^!\[([^\]]*)\]\([^)]+\)$/);
    if (imgM) {
      prevImgAlt = collapseWhitespace(imgM[1]);
      lines.push(ln);
      continue;
    }
    if (prevImgAlt && collapseWhitespace(ln.replace(/^_Caption:\s*|_+$/g, '')) === prevImgAlt) {
      prevImgAlt = '';
      continue;
    }
    prevImgAlt = '';
    lines.push(ln);
  }
  let out = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  if (codeBlocks.length > 0) {
    out = out.replace(/\uE000SE_CB_(\d+)\uE000/g, (_, idx) => codeBlocks[Number(idx)] || '');
  }
  return out;
}

export function extractLinks(html, baseUrl, cap) {
  const links = [];
  const seen = new Set();
  const re = /<a\b[^>]*\bhref=(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html)) !== null && links.length < cap) {
    let href;
    const rawHref = m[1] !== undefined ? m[1] : m[2];
    try { href = new URL(decodeEntities(rawHref), baseUrl).href; } catch (e) { continue; }
    if (!isHttpUrl(href) || seen.has(href)) continue;
    if (href.split('#')[0] === baseUrl.split('#')[0]) continue;
    const label = collapseWhitespace(decodeEntities(stripTags(m[3]))).slice(0, 120);
    if (!label) continue;
    seen.add(href);
    links.push({ title: label, url: href });
  }
  return links;
}

// Depth-counted balanced tag extraction so nested divs/articles do not cut off early.
export function extractTagBlock(html, openRe, tagName) {
  const m = openRe.exec(html);
  if (!m) return '';
  const contentStart = m.index + m[0].length;
  const tagRe = new RegExp('<(\\/)?' + tagName + '\\b[^>]*>', 'gi');
  tagRe.lastIndex = contentStart;
  let depth = 1;
  let t;
  while ((t = tagRe.exec(html)) !== null) {
    if (t[1]) depth--;
    else depth++;
    if (depth === 0) return html.slice(contentStart, t.index);
  }
  return '';
}

export function extractMainContentHtml(html) {
  const s = String(html || '');
  const mainBlock = extractTagBlock(s, /<main\b[^>]*>/i, 'main');
  if (mainBlock) return mainBlock;
  const roleMain = extractTagBlock(s, /<div\b[^>]*\brole=["']main["'][^>]*>/i, 'div');
  if (roleMain) return roleMain;
  const articles = s.match(/<article\b[^>]*>[\s\S]*?<\/article>/gi);
  if (articles && articles.length === 1) return articles[0];
  const contentDiv = extractTagBlock(s, /<div\b[^>]*\bid=["'](?:main-content|content|article-body)["'][^>]*>/i, 'div');
  return contentDiv || '';
}

export function applyCap(text, maxChars, offset) {
  const full = String(text || '');
  const total = full.length;
  const start = Math.min(Math.max(0, offset || 0), total);
  let end = maxChars ? Math.min(start + maxChars, total) : total;
  let boundary = '';
  // Boundary-aware cut: a cap landing mid-word/mid-table is worse than a
  // slightly shorter slice — back off to the last paragraph or line break,
  // but never below half the requested slice.
  if (end < total && maxChars) {
    const para = full.lastIndexOf('\n\n', end);
    const line = full.lastIndexOf('\n', end);
    const minCut = start + Math.floor(maxChars * 0.5);
    if (para > minCut) { end = para; boundary = 'paragraph'; }
    else if (line > minCut) { end = line; boundary = 'line'; }
    else boundary = 'char';
  }
  const sliced = full.slice(start, end);
  const truncated = start + sliced.length < total;
  const out = {
    text: sliced,
    chars: sliced.length,
    total_chars: total,
    offset: start,
    remaining_chars: Math.max(0, total - (start + sliced.length)),
    truncated: truncated
  };
  if (boundary) out.truncation_boundary = boundary;
  if (truncated) out.next_offset = start + sliced.length;
  return out;
}

// Heading outline with character offsets so agents can jump via offset
// pagination instead of re-fetching. Bounded to the first `cap` headings.
export function outlineOf(text, cap) {
  const out = [];
  const lines = String(text || '').split('\n');
  let pos = 0;
  for (const raw of lines) {
    const line = raw.trim();
    const md = line.match(/^(#{1,6})\s+(.+)$/);
    if (md) {
      out.push({ level: md[1].length, title: collapseWhitespace(md[2]).slice(0, 120), offset: pos });
      if (out.length >= (cap || 80)) break;
    }
    pos += raw.length + 1;
  }
  return out;
}


// Fandom/Wiki articles lead with template chrome — canon/Legends tab bars,
// protection icons, article-status banners — that converts to icon-only image
// lines/tables before any real content. Strip leading lines that carry a
// visual but no prose; stop at the first line with real text. A bare image
// directly above a prose line is a captioned lead figure and stays.
export function stripLeadingIconBlocks(text) {
  const src = String(text || '');
  const lines = src.split('\n');
  const proseLen = (b) => b
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[\[\s*\d+\s*\]\]/g, '')
    .replace(/[|\-—•·=\s]+/g, ' ')
    .trim().length;
  let i = 0;
  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (!trimmed) { i++; continue; }
    const next = (lines[i + 1] || '').trim();
    // A line followed by a GFM separator row starts a real table — keep it.
    if (/^\|[\s|:\-]+$/.test(next) && proseLen(trimmed) > 0) break;
    const isSeparatorRow = /^\|[\s|:\-]+$/.test(trimmed);
    const hasVisual = /!\[|https?:\/\//.test(trimmed);
    if (hasVisual && proseLen(trimmed) < 20) {
      const captionFollows = /^\!\[/i.test(trimmed) && proseLen(next) >= 20;
      if (captionFollows) break;
      i++;
      continue;
    }
    if (isSeparatorRow && proseLen(trimmed) < 20) { i++; continue; }
    break;
  }
  return i > 0 ? (lines.slice(i).join('\n').trim() || src.trim()) : src.trim();
}

export const WIKI_LANGS = new Set(['en', 'de', 'fr', 'es', 'it', 'ru', 'ja', 'zh', 'pt', 'ar', 'hi', 'ko', 'tr', 'id', 'nl', 'pl', 'sv', 'uk', 'vi', 'th', 'he', 'el', 'bn', 'fa', 'cs', 'hu', 'ro', 'fi', 'no', 'da', 'ca']);
export const NEWS_REGION = { en: 'US', ru: 'RU', zh: 'CN', ja: 'JP', ko: 'KR', de: 'DE', fr: 'FR', es: 'ES', pt: 'BR', hi: 'IN', ar: 'SA', id: 'ID', tr: 'TR', vi: 'VN', th: 'TH', he: 'IL', el: 'GR', bn: 'IN', it: 'IT', pl: 'PL', nl: 'NL', sv: 'SE', uk: 'UA', cs: 'CZ', hu: 'HU', ro: 'RO', fi: 'FI', da: 'DK', no: 'NO', ca: 'ES' };
export const NEWS_QUERY_RE = /\b(news|latest|breaking|headline|headlines|today|yesterday|tonight|this week|this month|update|updates|just happened)\b|最新|ニュース|новости/i;
export const PRODUCT_INTENT_RE = /\b(version|release|release notes|download|install|apk|app store|play store|changelog|docs|documentation|tutorial|guide|manual|github|npm|pypi|api|error)\b/i;
export const FRESHNESS_VALUES = new Set(['day', 'week', 'month', 'year']);

export function inferFreshness(query) {
  const q = String(query || '');
  if (!q) return '';
  const isProduct = PRODUCT_INTENT_RE.test(q);
  if (!isProduct && /\b(today|tonight|right now|just happened|breaking|past 24 hours)\b|今日|今天|сегодня/i.test(q)) return 'day';
  if (!isProduct && /\b(this week|past week|last week|yesterday)\b|今週|本周|на этой неделе/i.test(q)) return 'week';
  if (isProduct) {
    // Keep product/release queries off news engines, but still pass recency
    // freshness so "latest pytorch release notes" ranks current releases above old blogs.
    if (/\b(latest|newest|current|recent|recently|what'?s new|2026)\b|最新|최근/i.test(q)) return 'year';
    return '';
  }
  if (/\b(latest|newest|this month|past month|recent|recently|current news|updates?)\b|最新|최근/i.test(q)) return 'month';
  return '';
}

const SCRIPT_RANGES = [
  [/[\u3040-\u30FF]/, 'ja'],
  [/[\uAC00-\uD7AF]/, 'ko'],
  [/[\u4E00-\u9FFF]/, 'zh'],
  [/[\u0400-\u04FF]/, 'ru'],
  [/[\u0600-\u06FF]/, 'ar'],
  [/[\u0900-\u097F]/, 'hi'],
  [/[\u0370-\u03FF]/, 'el'],
  [/[\u0590-\u05FF]/, 'he'],
  [/[\u0980-\u09FF]/, 'bn'],
  [/[\u0E00-\u0E7F]/, 'th'],
  [/[\u0E80-\u0EFF]/, 'lo'],
  [/[\u10A0-\u10FF]/, 'ka'],
  [/[\u0530-\u058F]/, 'hy']
];

export function extractHtmlLang(html) {
  const m = String(html || '').match(/<html\b[^>]*\blang=["']([a-zA-Z]{2,3})(?:[-_][^"']*)?["']/i);
  return m ? m[1].toLowerCase() : '';
}

export function detectLang(text, latinFallback) {
  const s = String(text || '');
  const latin = (s.match(/[A-Za-z]/g) || []).length;
  let best = latinFallback || 'en', bestScore = latin, kana = 0, han = 0;
  for (const [re, code] of SCRIPT_RANGES) {
    const n = (s.match(new RegExp(re.source, 'g')) || []).length;
    if (code === 'ja') kana = n;
    else if (code === 'zh') han = n;
    const weight = (code === 'ja' || code === 'ko' || code === 'zh') ? 2.5 : 1;
    const score = n * weight;
    if (score >= bestScore && n > 0) { bestScore = score; best = code; }
  }
  if (best === 'zh' && kana > 0 && kana >= han * 0.05) return 'ja';
  return best;
}

const REL_AGE_RE = /(\d+)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|w|months?|mos?|mo|years?|yrs?|y)\s*ago/i;
const REL_UNIT_MS = { s: 1000, sec: 1000, secs: 1000, second: 1000, seconds: 1000, min: 60000, mins: 60000, m: 60000, minute: 60000, minutes: 60000, hour: 3600000, hours: 3600000, hr: 3600000, hrs: 3600000, h: 3600000, day: 864e5, days: 864e5, d: 864e5, week: 6048e5, weeks: 6048e5, w: 6048e5, month: 2592e6, months: 2592e6, mo: 2592e6, mos: 2592e6, year: 31536e6, years: 31536e6, yr: 31536e6, yrs: 31536e6, y: 31536e6 };

export function parseDateToMs(raw, now) {
  if (!raw) return NaN;
  const s = String(raw).trim();
  if (!s || s === 'at') return NaN;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const [y, m, d] = s.split('-').map(Number);
    return Date.UTC(y, m - 1, d);
  }
  if (/^\d{4}\/\d{1,2}\/\d{1,2}$/.test(s)) {
    const [y, m, d] = s.split('/').map(Number);
    return Date.UTC(y, m - 1, d);
  }
  const lower = s.toLowerCase();
  if (/just now/.test(lower)) return now;
  if (/^today$/.test(lower)) return now;
  if (/^yesterday$/.test(lower)) return now - 864e5;
  const m = lower.match(REL_AGE_RE);
  if (m) {
    const unit = REL_UNIT_MS[m[2].toLowerCase()];
    if (unit) return now - parseInt(m[1], 10) * unit;
  }
  const hasTime = /\d{1,2}:\d{2}/.test(s);
  const hasTz = /(GMT|UTC|Z|[+-]\d{2}:?\d{2})\s*$/i.test(s);
  const t = (!hasTime && !hasTz) ? Date.parse(s + ' UTC') : Date.parse(s);
  return Number.isFinite(t) && /\d{4}/.test(s) ? t : NaN;
}

export function parseDateLike(raw, now) {
  const t = parseDateToMs(raw, now);
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : '';
}

export function formatRelativeAge(ts, now) {
  if (!Number.isFinite(ts)) return '';
  // Future-dated advance publications should keep ISO `date` without a bogus "0m ago".
  if (ts > now + 864e5) return '';
  const mins = Math.max(0, Math.round((now - ts) / 60000));
  if (mins < 60) return mins + 'm ago';
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return hrs + 'h ago';
  const days = Math.round(mins / (24 * 60));
  if (days < 30) return days + 'd ago';
  if (days < 365) return Math.floor(days / 30) + 'mo ago';
  return Math.floor(days / 365) + 'y ago';
}

export function relativeAge(dateStr) {
  const ts = parseDateToMs(dateStr, Date.now());
  return formatRelativeAge(ts, Date.now());
}

export function normalizeResultDates(results, nowMs) {
  const relPreciseRe = /^(\d+\s*(?:m|h)\s*ago|just now)$/i;
  for (const r of results) {
    const rawAge = typeof r.age === 'string' ? r.age.trim() : '';
    const rawDate = typeof r.date === 'string' ? r.date.trim() : '';
    // A bare year (Europe PMC "ahead of print": only pubYear known) is kept
    // as-is — parsing it would fabricate a bogus January 1 date.
    if (/^\d{4}$/.test(rawDate)) continue;
    const ts = parseDateToMs(rawDate || rawAge, nowMs);
    if (Number.isFinite(ts)) {
      r.date = new Date(ts).toISOString().slice(0, 10);
      if (!relPreciseRe.test(rawAge)) r.age = formatRelativeAge(ts, nowMs);
    } else if (rawAge) {
      const tsAge = parseDateToMs(rawAge, nowMs);
      if (Number.isFinite(tsAge)) {
        r.date = new Date(tsAge).toISOString().slice(0, 10);
        if (!relPreciseRe.test(rawAge)) r.age = formatRelativeAge(tsAge, nowMs);
      }
    }
  }
}

export function parseRssItems(body, cap) {
  const items = [];
  const re = /<item>([\s\S]*?)<\/item>/g;
  let m;
  while ((m = re.exec(body)) !== null && items.length < cap) {
    const pick = (tag) => {
      const t = m[1].match(new RegExp('<' + tag + '>([\\s\\S]*?)<\\/' + tag + '>'));
      return t ? t[1] : '';
    };
    const sm = m[1].match(/<source\b[^>]*\burl=(?:"([^"]*)"|'([^']*)')/i);
    items.push({
      title: cleanText(pick('title')),
      link: cleanText(pick('link')),
      date: cleanText(pick('pubDate')),
      desc: cleanText(decodeEntities(pick('description'))),
      sourceUrl: sm ? cleanText(decodeEntities(sm[1] !== undefined ? sm[1] : sm[2])) : ''
    });
  }
  return items;
}

export function parseSitemapXml(xml, maxUrls = 3000) {
  const text = String(xml || '');
  const sitemaps = [];
  const urls = [];
  if (/<sitemapindex\b/i.test(text)) {
    const re = /<sitemap\b[^>]*>([\s\S]*?)<\/sitemap>/gi;
    let m;
    while ((m = re.exec(text)) !== null && sitemaps.length < 50) {
      const locM = m[1].match(/<loc>\s*([\s\S]*?)\s*<\/loc>/i);
      if (locM) sitemaps.push(decodeEntities(locM[1].trim()));
    }
    return { sitemaps, urls };
  }
  const urlRe = /<url\b[^>]*>([\s\S]*?)<\/url>/gi;
  let m;
  while ((m = urlRe.exec(text)) !== null && urls.length < maxUrls) {
    const locM = m[1].match(/<loc>\s*([\s\S]*?)\s*<\/loc>/i);
    if (!locM) continue;
    const modM = m[1].match(/<lastmod>\s*([\s\S]*?)\s*<\/lastmod>/i);
    urls.push({ loc: decodeEntities(locM[1].trim()), lastmod: modM ? modM[1].trim().slice(0, 10) : '' });
  }
  return { sitemaps, urls };
}
