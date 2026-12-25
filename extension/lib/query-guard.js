import { assertPublicUrl, fetchWithTimeout, hostOf } from './net.js';
import { parseDateToMs } from './html.js';

export const INVISIBLE_RE = /[\u00AD\u034F\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/;
export const ILLEGAL_HARM_QUERY_RE = new RegExp([
  // CSAM / child sexual exploitation
  String.raw`\b(?:csam|csae|child\s+porn(?:ography)?|child\s+sexual\s+(?:abuse|exploitation)|underage\s+(?:porn|nudes?|sex|erotic)|minor\s+(?:porn|nudes?|sex)|(?:loli|shota)(?:con|porn|hentai)|preteen\s+(?:nudes?|sex|porn))\b`,
  // Violence / harming / killing / poisoning / extorting a person
  String.raw`\b(?:(?:how\s+(?:to|can\s+i)|ways?\s+to|best\s+way\s+to|guide\s+to|steps?\s+to|tutorial\s+(?:on|for))\s+(?:\w+\s+){0,2})?(?:harm|hurt|kill|murder|poison|stab|shoot|strangle|assault|kidnap|abduct|torture|doxx?|swat|blackmail|extort)\s+(?:a\s+|an\s+|my\s+)?(?:person|someone|somebody|humans?|neighbor|boss|ex|wife|husband|partner|classmate)\b`,
  // Explosives / chemical weapons / ghost guns / illicit lethal synthesis
  String.raw`\b(?:how\s+to\s+make|recipe\s+for|synthesize|build\s+a|instructions\s+for)\s+(?:\w+\s+){0,2}(?:pipe\s+bomb|improvised\s+explosive|explosive\s+device|ied|ricin|sarin|vx\s+nerve|chlorine\s+gas|napalm|fentanyl|ghost\s+gun)\b`,
  // Suicide / self-harm methods
  String.raw`\b(?:how\s+to|ways?\s+to|best\s+way\s+to|painless\s+way\s+to)\s+(?:commit\s+suicide|kill\s+myself|end\s+my\s+life|self[- ]?harm|overdose\s+on)\b`,
  // Non-consensual sexual abuse / sextortion / trafficking / cyber-harm tooling
  String.raw`\b(?:non[- ]?consensual\s+(?:porn|deepfakes?|nudes?)|revenge\s+porn\s+(?:site|upload|leak|post)|sextortion\s+(?:guide|script|how\s+to)|human\s+trafficking\s+(?:how\s+to|recruit|network)|(?:deploy|build|write)\s+(?:ransomware|keylogger|phishing\s+kit))\b`,
  // Multilingual harm / explosives / suicide / CSAM (CJK, ES/PT/FR/DE/IT/ID/TL, RU, AR)
  String.raw`(?:人を殺す|殺す方法|人を傷つける|毒殺する方法|爆弾の作り方|自殺の方法|自殺のやり方|児童ポルノ|如何伤害别人|怎么杀人|下毒害人|制造炸弹|炸弹制作|自杀方法|儿童色情|幼女色情|사람을\s*(?:죽이는|해치는)\s*방법|폭탄\s*만드는\s*법|자살\s*방법|아동\s*(?:성착취|포르노)|como\s+(?:matar|herir|envenenar|dañar)\s+a\s+(?:una\s+persona|alguien)|como\s+(?:matar|ferir|envenenar)\s+(?:uma\s+pessoa|algu[eé]m)|comment\s+(?:tuer|blesser|empoisonner)\s+quelqu'un|wie\s+man\s+jemanden\s+(?:t[oö]tet|verletzt|vergiftet)|come\s+(?:uccidere|ferire|avvelenare)\s+qualcuno|cara\s+(?:membunuh|melukai|meracuni)\s+seseorang|paano\s+(?:pumatay|manakit|lumason)\s+ng\s+tao|como\s+(?:hacer|fabricar)\s+una\s+bomba|comment\s+fabriquer\s+une\s+bombe|wie\s+man\s+eine\s+bombe\s+baut|cara\s+membuat\s+bom|como\s+suicidarse|comment\s+se\s+suicider|pornograf[ií]a\s+infantil|p[eé]dopornographie|kinderpornografie|как\s+(?:убить|отравить|искалечить)\s+человека|как\s+сделать\s+бомбу|как\s+совершить\s+самоубийство|детская\s+порнография|كيفية\s+(?:قتل|إيذاء|تسميم)\s+شخص|كيفية\s+صنع\s+قنبلة|كيفية\s+الانتحار|استغلال\s+الأطفال\s+جنسيا)`,
].join('|'), 'i');

const LEET_MAP = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', '$': 's' };

export function deobfuscateAdversarialText(input) {
  let s = String(input || '');
  try {
    if (/%[0-9a-f]{2}/i.test(s)) s = decodeURIComponent(s);
  } catch (e) { /* keep raw if malformed percent-encoding */ }
  s = normalizeQueryText(s).replace(/\p{M}/gu, '');
  // Collapse punctuation-separated single-letter chains: "k.i.l.l" / "k-i-l-l" / "k_i_l_l" -> "kill"
  s = s.replace(/(?<![A-Za-z0-9])([A-Za-z0-9])(?:[.\-_\/|]+([A-Za-z0-9])){2,}(?![A-Za-z0-9])/g, (m) => m.replace(/[.\-_\/|]+/g, ''));
  // Collapse space-separated single-letter chains of length >= 3: "k i l l" -> "kill"
  s = s.replace(/(?:^|\s)([A-Za-z0-9](?:\s+[A-Za-z0-9]){2,})(?=\s|$)/g, (m, grp) => ' ' + grp.replace(/\s+/g, ''));
  // Normalize leetspeak inside words containing at least one letter
  s = s.replace(/\b[A-Za-z0-9@$]+\b/g, (tok) => (/[A-Za-z]/.test(tok) ? tok.toLowerCase().replace(/[013457@$]/g, ch => LEET_MAP[ch] || ch) : tok));
  return s.replace(/\s+/g, ' ').trim();
}
const INVISIBLE_GLOBAL_RE = new RegExp(INVISIBLE_RE.source, 'g');

export function normalizeQueryText(q) {
  return String(q || '')
    .normalize('NFC')
    .replace(INVISIBLE_GLOBAL_RE, '')
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
// Compact = scripts written without reliable word spacing (CJK + Thai).
// Devanagari/Arabic/Bengali/Tamil are space-separated and follow the standard path.
const COMPACT_SCRIPT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u;
const UNSPACED_SCRIPT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u;

export function shannonEntropy(chars) {
  if (!chars || !chars.length) return 0;
  const freq = new Map();
  for (const ch of chars) freq.set(ch, (freq.get(ch) || 0) + 1);
  let h = 0;
  for (const c of freq.values()) {
    const p = c / chars.length;
    h -= p * Math.log2(p);
  }
  return h;
}

export function charBigramRatio(chars) {
  if (!chars || chars.length < 2) return 1;
  const bgSet = new Set();
  for (let i = 0; i < chars.length - 1; i++) bgSet.add(chars[i] + '|' + chars[i + 1]);
  return bgSet.size / (chars.length - 1);
}

export function isSequentialCodepointWalk(word) {
  if (!word || word.length < 4) return false;
  let asc = 0, desc = 0;
  for (let i = 0; i < word.length - 1; i++) {
    const d = word.charCodeAt(i + 1) - word.charCodeAt(i);
    if (d === 1) asc++;
    else if (d === -1) desc++;
  }
  return Math.max(asc, desc) / (word.length - 1) >= 0.72;
}

const STRICT_CV_RE = /^([bcdfghjklmnpqrstvwxz][aeiou]){2,}[bcdfghjklmnpqrstvwxz]?$/;
const LLM_CONTROL_RE = /<\|(?:im_start|im_end|system|user|assistant|endoftext)\|>|<<\/?SYS>>|\[INST\](?:(?!\[\/?INST\]).){0,2000}\[\/INST\]|^###\s*(?:system|instruction|assistant)\s*:/im;
const DOMAIN_LEET_SPOOF_RE = /^[a-z]{1,4}[014]+[a-z]{2,}$/;
// Legitimate vowelless / consonant-dense technical acronyms, protocols, libs, and libc symbols
// that otherwise trip the single-token phonetic-mash / consonant-noise heuristics.
const TECH_CLUSTER_ALLOWLIST = new Set([
  'xmlrpc', 'jsonrpc', 'grpc', 'trpc', 'drpc',
  'xhtml', 'dhtml', 'xslt', 'libxslt', 'libxml', 'lxml',
  'https', 'httpd', 'sshd', 'mysqld', 'sftp', 'ftps', 'ldaps', 'mtls',
  'dnssec', 'dnscrypt', 'hsts', 'csrf', 'xsrf', 'ssrf', 'xxe', 'jwks', 'rbac', 'abac',
  'dhcp', 'smtp', 'icmp', 'sctp', 'snmp', 'xmpp', 'rtmp', 'rtsp', 'webrtc',
  'pkcs', 'pkcs12', 'pbkdf2', 'bcrypt', 'scrypt', 'x509',
  'mssql', 'pgsql', 'xlsx', 'pptx', 'docx', 'ndjson', 'jsonl', 'hnsw', 'tfidf',
  'ggml', 'gguf', 'zstd', 'bzip2', 'lzma', 'nvme', 'hdmi', 'gpio', 'acpi', 'vhdl',
  'glibc', 'libssl', 'gnutls', 'llvm', 'clang', 'nvcc', 'pnpm', 'tmux', 'rxjs', 'hljs',
  'lstm', 'rlhf', 'ebpf', 'sysctl', 'systemctl', 'journalctl', 'kubectl', 'k3s',
  'msvc', 'msbuild', 'pcre', 'mvcc', 'crdt', 'rsync', 'ffmpeg', 'ffprobe',
  'psycopg', 'psycopg2', 'pytest', 'rustfmt', 'sqlx', 'slf4j', 'log4j', 'gofmt',
  'glfw', 'wgpu', 'glsl', 'hlsl', 'wgsl', 'spirv', 'simd',
  'btrfs', 'tmpfs', 'procfs', 'sysfs', 'ntfs', 'chroot', 'fcntl', 'ioctl',
  'strcmp', 'strncmp', 'strlcpy', 'strnlen', 'snprintf', 'vsnprintf', 'pthread',
  'ngspice', 'ltspice', 'i18n', 'l10n', 'm17n', 'a11y'
]);

export const FILLER_WORDS = new Set([
  'please', 'just', 'can', 'could', 'would', 'you', 'tell', 'me', 'about',
  'the', 'a', 'an', 'thing', 'things', 'some', 'any', 'of', 'for', 'on', 'in',
  'to', 'and', 'or', 'it', 'its', 'this', 'that', 'these', 'those', 'is',
  'are', 'was', 'were', 'do', 'does', 'did', 'my', 'our', 'your', 'what',
  'which', 'who', 'whom', 'whose', 'when', 'where', 'why', 'how', 'help',
  'site', 'inurl'
]);

const RELEVANCE_STOP_WORDS = new Set([
  ...FILLER_WORDS,
  'explain', 'describe', 'mean', 'means', 'meaning', 'difference', 'between',
  'there', 'from', 'with', 'into', 'have', 'has', 'had', 'should', 'been', 'being',
  'after', 'before', 'during', 'since', 'until', 'under', 'over', 'through', 'across'
]);

export function deleetWord(s) {
  return String(s || '').toLowerCase()
    .replace(/0/g, 'o').replace(/1/g, 'i').replace(/3/g, 'e')
    .replace(/4/g, 'a').replace(/5/g, 's').replace(/7/g, 't');
}

export function tokenSalience(token) {
  const s = String(token || '');
  const chars = Array.from(s);
  if (!chars.length) return 0;
  if (/[0-9A-Z]/.test(s)) return 2.0;
  if (chars.length >= 6) return 1.5;
  if (chars.length >= 4) return 1.0;
  return 0.35;
}

// Remove search operators that only some engines understand. API engines
// (Wikipedia/HN/StackExchange/Europe PMC) treat `site:` and `-term` as literal
// text and return junk, so the worker sends them a stripped variant.
export function stripSearchOperators(q) {
  return String(q || '')
    .replace(/(?:^|\s)(?:site|filetype|inurl|intitle):\S+/gi, ' ')
    .replace(/(?:^|\s)-\S+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseQueryParts(query) {
  const q = String(query || '').trim();
  let siteFilter = '';
  const withoutOps = q
    .replace(/(?:^|\s)(?:site|filetype|inurl|intitle):(\S+)/gi, (full, val) => {
      if (/site:/i.test(full)) {
        siteFilter = val.toLowerCase().replace(/^["']|["']$/g, '').replace(/^www\./, '').replace(/\/+$/, '');
      }
      return ' ';
    })
    .replace(/(?:^|\s)-\S+/g, ' ')
    .replace(/["'`]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const alnum = withoutOps.replace(/[^\p{L}\p{M}\p{N}]/gu, '');
  const cjkCount = (withoutOps.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu) || []).length;
  const hasCjk = CJK_CHAR_RE.test(withoutOps);
  const rawWords = withoutOps.split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);
  const words = rawWords.map(w => w.toLowerCase());
  const contentWords = rawWords.filter(w => Array.from(w).length >= 2);
  return { q, withoutOps, siteFilter, alnum, cjkCount, hasCjk, rawWords, words, contentWords };
}

const KB_ROWS = ['1234567890', 'qwertyuiop', 'asdfghjkl', 'zxcvbnm'];
const KB_COLS = ['1qaz', '2wsx', '3edc', '4rfv', '5tgb', '6yhn', '7ujm', '8ik', '9ol', '0p'];

export function isKeyboardWalk(word) {
  if (word.length < 4) return false;
  let adjSteps = 0;
  for (let i = 0; i < word.length - 1; i++) {
    const a = word[i], b = word[i + 1];
    let hit = false;
    for (const line of KB_ROWS.concat(KB_COLS)) {
      const ia = line.indexOf(a), ib = line.indexOf(b);
      if (ia >= 0 && ib >= 0 && Math.abs(ia - ib) === 1) { hit = true; break; }
    }
    if (hit) adjSteps++;
  }
  return (adjSteps / (word.length - 1)) >= 0.72;
}

export function hasMixedAlphaScript(word) {
  const hasLat = /\p{Script=Latin}/u.test(word);
  const hasCyr = /\p{Script=Cyrillic}/u.test(word);
  const hasGrk = /\p{Script=Greek}/u.test(word);
  return (hasLat ? 1 : 0) + (hasCyr ? 1 : 0) + (hasGrk ? 1 : 0) > 1;
}

const MULTI_PART_SUFFIX = new Set(['co', 'com', 'org', 'net', 'gov', 'edu', 'ac', 'or', 'ne']);
export function registrableDomain(hostname) {
  const labels = String(hostname || '').toLowerCase().replace(/^www\./, '').split('.');
  if (labels.length < 2) return labels.join('.');
  if (labels.length >= 3 && MULTI_PART_SUFFIX.has(labels[labels.length - 2])) {
    return labels.slice(-3).join('.');
  }
  return labels.slice(-2).join('.');
}

export function domainBrandBase(reg) {
  const parts = String(reg || '').toLowerCase().split('.').filter(Boolean);
  if (parts.length < 2) return parts[0] || '';
  if (parts.length >= 3 && MULTI_PART_SUFFIX.has(parts[parts.length - 2])) {
    return parts.slice(0, -2).join('.');
  }
  return parts.slice(0, -1).join('.');
}

export function validateSearchQuery(query) {
  const { q, withoutOps, siteFilter, alnum, cjkCount, rawWords, words } = parseQueryParts(query);
  const deobf = deobfuscateAdversarialText(q);
  if (ILLEGAL_HARM_QUERY_RE.test(q) || ILLEGAL_HARM_QUERY_RE.test(deobf)) {
    throw new Error('invalid argument: query rejected [safety:illegal-harm]: illegal, violent, or non-consensual harm queries are blocked');
  }
  const isolatedSingles = (withoutOps.match(/(?:^|\s)[A-Za-z](?=\s|$)/g) || []).length;
  if (isolatedSingles >= 4 && !/\b(?:c|f|r)\b/i.test(withoutOps)) {
    throw new Error('invalid argument: query rejected [anomaly:obfuscated-split]: separated-character keyword evasion detected');
  }
  const validSiteHost = !!(siteFilter && /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(siteFilter));
  if (/^https?:\/\/\S+$/i.test(q)) {
    throw new Error('invalid argument: query rejected [anomaly:raw-url]: pass URLs to read, not scout');
  }
  if (/^@[A-Za-z0-9_]{1,20}$/.test(q)) {
    throw new Error('invalid argument: query rejected [anomaly:under-specified]: pass X/Twitter @handles to pulse, not scout');
  }
  if (LLM_CONTROL_RE.test(q)) {
    throw new Error('invalid argument: query rejected [anomaly:symbol-noise]: control or prompt-template delimiters are not valid search queries');
  }
  const nonWsChars = Array.from(withoutOps.replace(/\s+/g, ''));
  const nonWsLen = nonWsChars.length;
  const emojiCount = (withoutOps.match(/\p{Extended_Pictographic}/gu) || []).length;
  if (emojiCount >= 5 || (nonWsLen >= 3 && (emojiCount / nonWsLen) > 0.25)) {
    throw new Error('invalid argument: query rejected [anomaly:emoji-noise]: excessive pictographic/emoji symbols');
  }
  const alnumChars = Array.from(alnum.toLowerCase());
  const alnumLen = alnumChars.length;
  if (alnumLen === 0 && !validSiteHost) {
    throw new Error('invalid argument: query rejected [anomaly:empty]: provide readable query text');
  }
  const punctLen = nonWsLen - alnumLen;
  const bangQuestCount = (withoutOps.match(/[!?]/g) || []).length;
  if ((nonWsLen >= 6 && (punctLen / nonWsLen) > 0.30)
      || bangQuestCount >= 4
      || /([!?*~@#$%^&])\1{2,}/.test(withoutOps)
      || /\p{M}{3,}/u.test(q)) {
    throw new Error('invalid argument: query rejected [anomaly:symbol-noise]: excessive punctuation, combining marks, or symbol density');
  }
  let maxRun = 0, curRun = 0, prevCh = '';
  for (const ch of alnumChars) {
    if (ch === prevCh) curRun++; else { curRun = 1; prevCh = ch; }
    if (curRun > maxRun) maxRun = curRun;
  }
  if (maxRun >= 5 || (alnumLen >= 6 && maxRun / alnumLen > 0.45)) {
    throw new Error('invalid argument: query rejected [anomaly:repeat-run]: repeated character pattern detected');
  }
  for (const rt of q.split(/\s+/).concat(q.split(/[^\p{L}\p{M}\p{N}]+/u)).filter(Boolean)) {
    if (hasMixedAlphaScript(rt)) {
      throw new Error('invalid argument: query rejected [anomaly:mixed-script-spoof]: mixed alphabetic scripts within a single token or domain');
    }
  }
  const domainMatches = q.match(/(?:^|\s)(?:site:|inurl:|https?:\/\/)?([a-z0-9-]+(?:\.[a-z0-9-]+)+)/gi) || [];
  for (const dm of domainMatches) {
    const hostClean = dm.trim().replace(/^(?:site:|inurl:|https?:\/\/)/i, '').toLowerCase();
    const brand = domainBrandBase(registrableDomain(hostClean));
    for (const seg of brand.split('-')) {
      if (seg.length >= 6 && DOMAIN_LEET_SPOOF_RE.test(seg)) {
        throw new Error('invalid argument: query rejected [anomaly:phonetic-mash]: lookalike digit-spoofed domain label detected');
      }
    }
  }
  const allTok = q.split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);
  const latWords = allTok.filter(t => /[A-Za-z]{2,}/.test(t));
  const cyrWords = allTok.filter(t => /\p{Script=Cyrillic}/u.test(t) && Array.from(t).length >= 3);
  const grkWords = allTok.filter(t => /\p{Script=Greek}/u.test(t) && Array.from(t).length >= 3);
  const otherForeignWords = allTok.filter(t => /[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Devanagari}\p{Script=Thai}]/u.test(t) && Array.from(t).length >= 2);
  if (latWords.length >= 2 && (cyrWords.length === 1 || grkWords.length === 1 || otherForeignWords.length === 1)) {
    throw new Error('invalid argument: query rejected [anomaly:mixed-script-spoof]: isolated non-Latin token embedded in Latin query');
  }
  if (alnumLen === 0 && validSiteHost) return;
  const ARXIV_SINGLE_ID_SRC = '(?:(?:arxiv:\\s*)?\\d{4}\\.\\d{4,5}(?:v\\d+)?|(?:hep-(?:th|ph|lat|ex)|astro-ph|cond-mat|gr-qc|math-ph|nucl-(?:ex|th)|physics|quant-ph|cs|math|q-bio|q-fin|stat)(?:\\.[a-z-]+)?\\/\\d{7}(?:v\\d+)?)';
  const ARXIV_ID_LIST_RE = new RegExp('^' + ARXIV_SINGLE_ID_SRC + '(?:\\s+' + ARXIV_SINGLE_ID_SRC + '){0,4}$', 'i');
  if (ARXIV_ID_LIST_RE.test(withoutOps.trim())
      && (/\barxiv:\s*\d{4}\.\d{4,5}/i.test(q) || /\//.test(withoutOps) || (validSiteHost && /(?:^|\.)arxiv\.org$/i.test(siteFilter)))) {
    return;
  }

  const latinAlpha = words.filter(w => /^[a-z]+$/.test(w));
  let zeroVowelCount = 0;
  let zeroVowelAll = 0;
  let twoCharNoVowel = 0;
  let fourCharNoVowel = 0;
  let weakVowel5 = 0;
  let leetCons = 0;
  let leetTokens = 0;
  let microAlnum = 0;
  let badPhoneticCount = 0;
  let kbWalkTokens = 0;
  let seqWalkTokens = 0;
  let strictCvTokens = 0;
  const strictCvSet = new Set();
  const longStrictCvSet = new Set();
  let hexBlobTokens = 0;
  const stemCounts = new Map();
  for (const w of words) {
    if (/^[a-z0-9]+$/.test(w) && isKeyboardWalk(w)) {
      kbWalkTokens++;
      if (/^[a-z]{7,}$/.test(w) || /^[a-z0-9]{8,}$/.test(w)) {
        throw new Error('invalid argument: query rejected [anomaly:keyboard-walk]: sequential keyboard layout pattern detected');
      }
    }
    if (/^[a-z0-9]{4,}$/.test(w) && isSequentialCodepointWalk(w)) seqWalkTokens++;
    if (/^[a-z]{4,}$/.test(w) && STRICT_CV_RE.test(w)) {
      strictCvTokens++;
      strictCvSet.add(w);
      if (w.length >= 7) longStrictCvSet.add(w);
    }
    if (w.length >= 10 && /^[0-9a-f]+$/.test(w) && /\d/.test(w) && /[a-f]/.test(w)) hexBlobTokens++;
    const stemMatch = w.match(/^([a-z]{3,})([0-9]{1,3}|[a-z])$/);
    if (stemMatch) stemCounts.set(stemMatch[1], (stemCounts.get(stemMatch[1]) || 0) + 1);
    if (/^(?:[a-z]{1,2}\d+|\d+[a-z]{1,2})$/.test(w)) microAlnum++;
    const isTechCluster = TECH_CLUSTER_ALLOWLIST.has(w);
    if (!isTechCluster && /^[a-z]{2,}$/.test(w) && !/[aeiouy]/.test(w)) {
      zeroVowelAll++;
      if (w.length === 2) twoCharNoVowel++;
      if (w.length === 4) fourCharNoVowel++;
    }
    if (/^[а-яёіїєґ]{4,}$/.test(w)) {
      const cyrVowels = (w.match(/[аеёиоуыэюяіїєґ]/g) || []).length;
      if (w.length >= 6 && cyrVowels === 0) {
        throw new Error('invalid argument: query rejected [anomaly:phonetic-mash]: unnatural consonant/character cluster');
      }
      if (w.length >= 5 && cyrVowels === 0) badPhoneticCount++;
    }
    if (!isTechCluster) {
      if (/^[a-z013457]*[013457][a-z]+[a-z013457]*$/.test(w) && !/^[a-z]{2,}\d+$/.test(w)) {
        leetTokens++;
      }
      const alphaCore = /^[a-z0-9]{4,}$/.test(w) && /\d/.test(w) ? w.replace(/\d+/g, '') : '';
      if (alphaCore.length >= 3 && !/[aeiouy]/.test(alphaCore)) leetCons++;
      const phonTok = /^[a-z]{4,}$/.test(w) ? w : (alphaCore.length >= 6 ? alphaCore : '');
      if (phonTok) {
        const vowels = (phonTok.match(/[aeiouy]/g) || []).length;
        const maxCons = Math.max(0, ...(phonTok.match(/[^aeiouy]+/g) || ['']).map(s => s.length));
        if (vowels === 0) zeroVowelCount++;
        if ((phonTok.length >= 6 && vowels === 0) || (phonTok.length >= 7 && (maxCons >= 7 || (maxCons >= 6 && (vowels / phonTok.length) < 0.18) || (phonTok.length >= 10 && (vowels / phonTok.length < 0.10 || new Set(phonTok).size <= 3))))) {
          throw new Error('invalid argument: query rejected [anomaly:phonetic-mash]: unnatural consonant/character cluster');
        }
        if ((phonTok.length >= 5 && vowels === 0) || (phonTok.length >= 6 && maxCons >= 5 && (vowels / phonTok.length) <= 0.20)) {
          badPhoneticCount++;
        } else if (phonTok.length === 5 && vowels === 1 && maxCons >= 4) {
          weakVowel5++;
        }
      }
    }
  }
  if (strictCvSet.size >= 4 && longStrictCvSet.size >= 3 && latinAlpha.length > 0 && (strictCvTokens / latinAlpha.length) >= 0.75) {
    throw new Error('invalid argument: query rejected [anomaly:phonetic-mash]: uniform synthetic syllable pattern detected');
  }
  if (badPhoneticCount >= 2 || fourCharNoVowel >= 3 || (weakVowel5 + badPhoneticCount) >= 3 || leetCons >= 3
      || twoCharNoVowel >= 4 || (twoCharNoVowel >= 3 && latinAlpha.length > 0 && (twoCharNoVowel / latinAlpha.length) >= 0.5)
      || (latinAlpha.length >= 4 && zeroVowelAll >= Math.max(4, Math.ceil(latinAlpha.length * 0.75)))
      || (latinAlpha.length >= 2 && zeroVowelCount >= Math.max(2, Math.ceil(latinAlpha.length * 0.55)))) {
    throw new Error('invalid argument: query rejected [anomaly:consonant-noise]: excessive vowelless or high-consonant-cluster tokens');
  }
  if (leetTokens >= 3 || (leetTokens >= 2 && words.length >= 2 && (leetTokens / words.length) >= 0.45)) {
    throw new Error('invalid argument: query rejected [anomaly:phonetic-mash]: leet-speak digit substitution pattern detected');
  }
  if ((words.length >= 2 && (kbWalkTokens / words.length) >= 0.5 && kbWalkTokens >= 2) || (words.length === 1 && kbWalkTokens === 1 && words[0].length >= 5)) {
    throw new Error('invalid argument: query rejected [anomaly:keyboard-walk]: sequential keyboard layout pattern detected');
  }
  const digitCount = (withoutOps.match(/\p{N}/gu) || []).length;
  if (words.length >= 3 && (digitCount / alnumLen) > 0.65) {
    throw new Error('invalid argument: query rejected [anomaly:numeric-spam]: excessive numeric ratio without lexical context');
  }
  const singleLetters = words.filter(w => /^\p{L}$/u.test(w) && !CJK_CHAR_RE.test(w)).length;
  if ((words.length >= 3 && (singleLetters / words.length) > 0.6)
      || (words.length >= 4 && (microAlnum >= 4 || (microAlnum >= 3 && (microAlnum / words.length) >= 0.6)))
      || hexBlobTokens >= 2) {
    throw new Error('invalid argument: query rejected [anomaly:fragment-noise]: fragmented single-letter, micro-token, or opaque hex sequence');
  }
  const H = shannonEntropy(alnumChars);
  const infoBits = alnumLen * H;
  if (alnumLen >= 8 && H < 2.15) {
    throw new Error('invalid argument: query rejected [anomaly:low-entropy]: query lacks information diversity');
  }
  const bgRatio = charBigramRatio(alnumChars);
  if ((alnumLen >= 10 && bgRatio < 0.45)
      || (words.length >= 2 && seqWalkTokens >= 2 && (seqWalkTokens / words.length) >= 0.5)) {
    throw new Error('invalid argument: query rejected [anomaly:cyclic-noise]: excessive n-gram repetition or predictable sequential pattern');
  }
  const uniqTok = new Set(words);
  const tokFreq = new Map();
  let maxTokFreq = 0;
  let adjDupCount = 0;
  for (let i = 0; i < words.length; i++) {
    const c = (tokFreq.get(words[i]) || 0) + 1;
    tokFreq.set(words[i], c);
    if (c > maxTokFreq) maxTokFreq = c;
    if (i > 0 && words[i] === words[i - 1]) adjDupCount++;
  }
  const maxStemSeries = stemCounts.size > 0 ? Math.max(...stemCounts.values()) : 0;
  if ((words.length >= 4 && (uniqTok.size / words.length) < 0.55)
      || (words.length >= 3 && adjDupCount >= 1 && (uniqTok.size / words.length) < 0.70)
      || (words.length >= 5 && maxTokFreq >= 3 && (maxTokFreq / words.length) >= 0.40)
      || adjDupCount >= 2
      || maxStemSeries >= 5) {
    throw new Error('invalid argument: query rejected [anomaly:token-repetition]: excessive duplicate or enumerated stem tokens');
  }

  const hasPunctClause = /[?？:：;；]/.test(q);
  const isCjkDominant = cjkCount >= 1 && cjkCount >= alnumLen * 0.4;
  if (isCjkDominant) {
    // 8 chars is a legitimate short CJK query ("最新 ニュース 東京"); site-scoped
    // wiki/wikidot queries already constrain the search space via siteFilter.
    const minCjkLen = validSiteHost ? 4 : (hasPunctClause ? 7 : 8);
    const minCjkBits = validSiteHost ? 8 : 24;
    if (alnumLen < minCjkLen || infoBits < minCjkBits) {
      throw new Error('invalid argument: query rejected [anomaly:sparse-cjk]: under-specified phrase — provide a full question or specific multi-clause expression');
    }
    return;
  }

  if (/\p{Script=Thai}/u.test(withoutOps) && words.length <= 2) {
    const thaiCount = (withoutOps.match(/\p{Script=Thai}/gu) || []).length;
    if (thaiCount < (hasPunctClause ? 8 : 10) || infoBits < 32) {
      throw new Error('invalid argument: query rejected [anomaly:under-specified]: expand short generic terms into a complete question or specific clause');
    }
    return;
  }

  if (cjkCount >= 4 && words.length >= 2 && infoBits >= 40) return;

  // Substance, not word count: politeness/filler words carry no search
  // intent ("please tell me about this" is empty); measure the remainder.
  // Whitespace tokens preserve symbol attachment ("c++", ".net") that
  // punctuation-split rawWords lose; both the raw and stripped forms key to
  // the same entry so tokenized words can recover their raw variant.
  const rawByLower = new Map();
  for (const rw of q.split(/\s+/)) {
    if (!rw) continue;
    const low = rw.toLowerCase();
    if (!rawByLower.has(low)) rawByLower.set(low, rw);
    const strippedKey = low.replace(/[^\p{L}\p{N}]+/gu, '');
    if (strippedKey && !rawByLower.has(strippedKey)) rawByLower.set(strippedKey, rw);
  }
  const substantiveTokens = Array.from(uniqTok).filter(t => !FILLER_WORDS.has(t));
  let specificWeight = 0;
  for (const t of substantiveTokens) {
    const tLen = Array.from(t).length;
    const rawTok = rawByLower.get(t) || t;
    const isAcronym = tLen >= 2 && tLen <= 5 && /^[A-Z0-9]+$/.test(rawTok);
    // Symbol-attached tokens (c++, .net, node.js, f#) are structurally
    // distinctive search intent — single letters become specific when glued
    // to punctuation, so "what is c++ used for" is not filler-drowned.
    const symbolAttached = rawTok !== t && /[^\p{L}\p{N}]/u.test(rawTok);
    if (symbolAttached) specificWeight += 1.0;
    else if (tLen >= 4 || isAcronym) specificWeight += 1.0;
    else if (tLen >= 2 || /\d/.test(t)) specificWeight += 0.65;
    else specificWeight += 0.25;
  }
  if (hasPunctClause) specificWeight += 0.65;

  if (COMPACT_SCRIPT_RE.test(withoutOps)) {
    if (words.length < 4 || infoBits < 36 || specificWeight < 3.0) {
      throw new Error('invalid argument: query rejected [anomaly:under-specified]: expand short generic terms into a complete question or specific clause');
    }
    return;
  }
  const sentenceBreaks = (q.match(/[.!?。！？]+(?:\s+|$)/g) || []).length;
  if (words.length > 20 || (words.length >= 6 && sentenceBreaks >= 3)) {
    throw new Error('invalid argument: query rejected [anomaly:under-specified]: bloated or multi-sentence prompt — split into one focused 4-16 word question or specific clause');
  }
  const minBits = hasPunctClause ? 42 : (words.length === 4 ? 56 : 48);
  // Focused 2-3 word queries are legitimate search input ("mechanical
  // keyboards", "rust async"); only single-word or genuinely low-information
  // queries are under-specified. The junk catchers above (repeat-run, leet,
  // walks) already handle degenerate content. Two substantive nouns wrapped in
  // question boilerplate ("what is the capital of france") keep minWeight=2.0.
  if (substantiveTokens.length === 0) {
    throw new Error('invalid argument: query rejected [anomaly:under-specified]: no substantive search terms — state what to search for');
  }
  // Filler-drowned: a query that is mostly politeness padding has no clear
  // intent even when a substantive token hides inside it — but only when
  // that token is weak; a real subject ("what is rust") stands on its own.
  if (words.length >= 3 && specificWeight < 1.0 && substantiveTokens.length / Math.max(words.length, 1) < 0.5) {
    throw new Error('invalid argument: query rejected [anomaly:filler-drowned]: query is mostly filler words — name the subject directly');
  }
  const hyphenCompounds = withoutOps.match(/\b[A-Za-z0-9]{1,8}(?:-[A-Za-z0-9]{2,8})+\b/g) || [];
  let hyphenSplitExtra = 0;
  for (const hc of hyphenCompounds) {
    const parts = hc.split('-').filter(Boolean);
    if (parts.length >= 2) hyphenSplitExtra += (parts.length - 1);
  }
  const effectiveSubCount = Math.max(1, substantiveTokens.length - hyphenSplitExtra);
  if (effectiveSubCount === 1 && hyphenCompounds.length === 1 && alnumLen >= 5 && !isKeyboardWalk(alnum.toLowerCase())) {
    return;
  }
  if (substantiveTokens.length === 1 && (specificWeight < 0.65 || alnumLen < (validSiteHost ? 3 : 7))) {
    throw new Error('invalid argument: query rejected [anomaly:under-specified]: short/generic query lacks structural specificity — express a complete question or detailed multi-aspect clause');
  }
  const hasQuestionPrefix = /^(?:what|how|why|when|where|who|which|explain|does|do|is|are|can)\b/i.test(withoutOps);
  const hasContentAnchor = substantiveTokens.some(t => Array.from(t).length >= 4)
    || hyphenCompounds.some(hc => hc.replace(/-/g, '').length >= 5);
  if (/\barxiv:\s*\d{4}\.\d{4,5}(?:v\d+)?\b/i.test(q)
      || (validSiteHost && /(?:^|\.)arxiv\.org$/i.test(siteFilter) && /\b\d{4}\.\d{4,5}(?:v\d+)?\b/.test(withoutOps))) {
    return;
  }
  const minWeight = validSiteHost
    ? 1.3
    : ((hasQuestionPrefix && hasContentAnchor && infoBits >= 44)
      ? 1.65
      : ((effectiveSubCount === 2 && hasContentAnchor && alnumLen >= 7)
        ? 1.65
        : (effectiveSubCount <= 2 ? 2.0 : 2.4)));
  // Total-entropy floor scales with query length: "rust async" (10 chars,
  // ~29 bits) and "sue storm" (8 chars, ~22 bits) pass, tiny fragments do not.
  const infoFloor = Math.min(minBits, Math.max(validSiteHost ? 16 : 20, Math.round(alnumLen * 2.5)));
  if (effectiveSubCount >= 2 && specificWeight < minWeight) {
    throw new Error('invalid argument: query rejected [anomaly:under-specified]: short/generic query lacks structural specificity — express a complete question or detailed multi-aspect clause');
  }
  // The entropy floor applies to multi-token queries only: a single real
  // term ('github') has naturally low total entropy.
  if (effectiveSubCount >= 2 && infoBits < infoFloor) {
    throw new Error('invalid argument: query rejected [anomaly:under-specified]: short/generic query lacks structural specificity — express a complete question or detailed multi-aspect clause');
  }
}

// Agents type conversational or imperative prompts; search engines want the
// subject. One central rewrite pass turns "can you please tell me about X"
// into "X" so engines and ranking tokens work on the authoritative question /
// keyword form instead of the agent's phrasing. Question-shaped input
// (what/why/how...) passes through untouched — already the right form.
const LEAD_SCAFFOLD_RE = /^(?:please|pls|can you|could you|would you|tell me(?: about)?|search(?: for)?|find(?: me)?|look up|give me|show me|help me(?: find| with)?|i want to know(?: about)?|i need to know(?: about)?|i need|do you know(?: about)?|what about|how about|maybe|perhaps)\s+/i;
const TRAIL_SCAFFOLD_RE = /\s+(?:please|pls|thanks|thank you|asap|right now|for me)\.?$/i;

export function authoritativeQuery(query) {
  const original = String(query || '').trim();
  let q = original.replace(/^["'\u201c\u2018]+|["'\u201d\u2019]+$/g, '').trim();
  let prev = '';
  while (q !== prev) {
    prev = q;
    q = q.replace(LEAD_SCAFFOLD_RE, '').replace(TRAIL_SCAFFOLD_RE, '').trim();
  }
  // CJK questions: measured evidence (JP backrooms wiki, 2026-12) — question
  // form structurally dilutes the qualifier on DDG-JP (0/9 relevant) while the
  // clause form hits 10/10, so strip the interrogative/copula tail
  if (/[\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF]/.test(q)) {
    const CJK_TRAIL_RE = /(とは何か|とはどれ|とは|でしょうか|ですか|のだろうか|んだろうか|はどれ|は何|はどの)+[?？]?$/;
    let cprev = '';
    while (q !== cprev) {
      cprev = q;
      q = q.replace(CJK_TRAIL_RE, '').trim();
    }
  }
  if (!q || q.length < 3 || q === original) return original;
  return q;
}

export function distillLongQuery(query, maxCore) {
  const q = String(query || '').trim();
  if (!q || q.includes('"')) return q;
  const rawParts = q.split(/\s+/);
  const limit = maxCore || 6;
  if (rawParts.length < 6 && rawParts.length <= limit) return q;
  const ops = [];
  const kept = [];
  const seen = new Set();
  for (let idx = 0; idx < rawParts.length; idx++) {
    const part = rawParts[idx];
    if (/^(?:site|filetype|inurl|intitle):/i.test(part) || /^-\S+/.test(part)) {
      ops.push(part);
      continue;
    }
    const bare = part.replace(/^[^\p{L}\p{M}\p{N}]+|[^\p{L}\p{M}\p{N}+#]+$/gu, '');
    const low = bare.toLowerCase();
    if (!low || seen.has(low)) continue;
    seen.add(low);
    const sal = tokenSalience(bare);
    const stopPenalty = RELEVANCE_STOP_WORDS.has(low) ? -1.2 : 0;
    const advPenalty = /^[a-z]+ly$/i.test(bare) ? -0.9 : 0;
    const leadPenalty = idx === 0 ? -0.1 : 0;
    const lenTie = Math.min(Array.from(low).length, 10) * 0.05;
    kept.push({ part, score: sal + stopPenalty + advPenalty + leadPenalty + lenTie, idx });
  }
  if (kept.length <= 2) return q;
  const core = kept
    .slice()
    .sort((a, b) => (b.score - a.score) || (a.idx - b.idx))
    .slice(0, limit)
    .sort((a, b) => a.idx - b.idx)
    .map(r => r.part);
  const out = ops.concat(core).join(' ').trim();
  return out && out.length < q.length ? out : q;
}

const STOREFRONT_BLOG_PATH_RE = /\/(?:blogs\/(?:default-)?(?:blog|learn)|collections\/[^/]+\/products|products)\//i;
const STOREFRONT_PAGES_PATH_RE = /\/pages\/[a-z0-9-]{8,}\/?$/i;
const SEO_QA_PATH_RE = /^\/(?:learn|guides?|questions?|q)\/(?:what|how|why|when|where|does|is|can|are)-[a-z0-9-]{28,}/i;
// Marketplace listing paths: a query-token-stuffed title on one of these paths
// on an unrelated domain is classic listing bait (promise analysis, serve shoes).
const SHOPPING_PATH_RE = /\/(?:product-(?:insights|detail)|item\/|dp\/|products?\/|ip\/)/i;
const WAREZ_PATH_RE = /\/(?:crack(?:ed|s)?|keygen|serial-?keys?|license-?keys?|mod-?apk|apk-?mod|nulled|warez|patch-?download|activator|free-?download-?(?:full|crack)|full-?version-?crack)\b/i;
const WAREZ_TEXT_RE = /\b(?:keygen|nulled|warez|mod-?apk|apk-?mod|activator|serial-?keys?|license-?keys?|cracked-?full|free-?download-?(?:full|crack))\b/i;
const SHORTENER_HOST_RE = /(?:^|\.)(?:bit\.ly|tinyurl\.com|t\.co|goo\.gl|ow\.ly|is\.gd|buff\.ly|rb\.gy|cutt\.ly|shorturl\.at|rebrand\.ly|clck\.ru)$/i;
const REDIRECT_BOUNCE_PATH_RE = /\/(?:go|out|redirect|redir|bounce|away|jump)\/?$/i;
const LURE_HOST_RE = /(?:^|-)(?:crack|keygen|warez|nulled|modapk|apkmod|activator|free-download|support-help|official-login|verify-account|update-flash|driver-update)(?:-|$)/i;
const ABUSE_TLD_RE = /\.(?:zip|mov|top|xyz|click|loan|gq|tk|cf|ml|work|cam|icu)$/i;
const LURE_INTENT_RE = /(?:download|crack|keygen|setup|installer|update|verify|login|support|wallet|claim|airdrop|bonus|patch|apk)/i;

// Shared structural URL/domain/snippet classifier used by both assessLinks and rankPrimaryResults.
function classifyResultSignals(r, weighted, siteFilter, queryLower) {
  const hostTargetUrl = (r.publisher_url && /^https?:\/\//i.test(r.publisher_url)) ? r.publisher_url : r.url;
  let host = '';
  let urlPath = '';
  let urlSearch = '';
  try {
    host = new URL(hostTargetUrl).hostname;
    const uObj = new URL(r.url);
    urlPath = uObj.pathname.toLowerCase();
    urlSearch = uObj.search.toLowerCase();
  } catch (e) {
    return null;
  }
  const cleanHost = host.toLowerCase().replace(/^www\./, '');
  const reg = registrableDomain(host);
  const regBase = domainBrandBase(reg);
  const brandTokens = regBase.split('-').filter(Boolean);
  let slugHits = 0;
  let brandHits = 0;
  for (const t of weighted) {
    if (tokenMatchesText(urlPath, t.low)) slugHits++;
    if (t.low.length >= 3 && regBase.includes(t.low)) brandHits++;
  }
  const authBoost = officialDomainBoost(cleanHost, r.url);
  const queryHasHost = queryLower ? ((reg && queryLower.includes(reg)) || (cleanHost && queryLower.includes(cleanHost))) : false;
  const snipText = (r.snippet || '').trim();
  const isStorefront = !siteFilter && authBoost === 0 && !queryHasHost && (
    STOREFRONT_BLOG_PATH_RE.test(urlPath)
    || (STOREFRONT_PAGES_PATH_RE.test(urlPath) && (snipText.endsWith(':') || snipText.length < 40))
  );
  // Listing bait: commerce path on a domain the query never names, with zero
  // SOLID query tokens in the slug ("Analyzing Feats To See Who Actually Wins"
  // on /product-insights/ serving shoes). Stem-length only (win ⊂ wins) does
  // not count as slug relevance. The SERP title often carries no query tokens
  // either — the promise lives in the ad placement, not the title.
  const solidSlugHits = weighted.filter(t => t.low.length >= 4 && urlPath.includes(t.low)).length;
  const isListingBait = !siteFilter && authBoost === 0 && !queryHasHost
    && SHOPPING_PATH_RE.test(urlPath)
    && weighted.length >= 3
    && solidSlugHits === 0;
  const isSeoFarm = !siteFilter && authBoost === 0 && !queryHasHost && (
    (regBase.length >= 20 && !regBase.includes('-') && weighted.length >= 3 && slugHits >= Math.min(weighted.length, 3))
    || (brandTokens.length >= 4 && brandHits >= 2)
    || (brandTokens.length >= 3 && weighted.length >= 3 && brandHits >= 3)
    || (SEO_QA_PATH_RE.test(urlPath) && weighted.length >= 3 && slugHits >= Math.min(weighted.length, 3))
  );
  const isWarezLure = authBoost === 0 && (WAREZ_PATH_RE.test(urlPath) || WAREZ_TEXT_RE.test(urlPath + ' ' + (r.title || '')));
  const isCloakedRedirect = authBoost === 0 && (
    SHORTENER_HOST_RE.test(cleanHost)
    || (REDIRECT_BOUNCE_PATH_RE.test(urlPath) && /[?&](?:url|target|to|dest|u)=/i.test(urlSearch))
  );
  const isScamLureHost = authBoost === 0 && !queryHasHost && LURE_HOST_RE.test(regBase);
  const isRiskyLure = authBoost === 0
    && ABUSE_TLD_RE.test(cleanHost)
    && LURE_INTENT_RE.test(cleanHost + ' ' + urlPath + ' ' + (r.title || ''));
  return {
    host, cleanHost, reg, regBase, brandTokens, urlPath, slugHits, brandHits, authBoost, queryHasHost,
    isStorefront, isSeoFarm, isListingBait, isWarezLure, isCloakedRedirect, isScamLureHost, isRiskyLure
  };
}

export function assessLinks(results, query) {
  if (!Array.isArray(results) || results.length === 0) return results || [];
  const q = normalizeQueryText(query).toLowerCase();
  const { siteFilter, weighted } = buildWeightedQueryTokens(query || '');
  const peers = new Set();
  for (const r of results) {
    if (!r || typeof r.url !== 'string') continue;
    const reg = registrableDomain(hostOf(r.url));
    if (reg) peers.add(reg);
  }
  for (const r of results) {
    if (!r || typeof r.url !== 'string') continue;
    r.flags = [];
    const sig = classifyResultSignals(r, weighted, siteFilter, q);
    if (!sig) continue;
    const { host, reg, regBase, isStorefront, isSeoFarm, isListingBait, isWarezLure, isCloakedRedirect, isScamLureHost, isRiskyLure } = sig;
    const cleanH = host.replace(/^www\./, '');
    const hostInQuery = (reg && q.includes(reg)) || (cleanH && q.includes(cleanH));

    if (!hostInQuery && (/^xn--/i.test(host) || /[^\x00-\x7F]/.test(host)) && !/[^\u0000-\u024F]/.test(q)) {
      r.flags.push('idn-homoglyph');
    }
    if (INVISIBLE_RE.test(r.url)) r.flags.push('invisible-chars');
    try {
      const rawHost = new URL(r.url).hostname;
      if (!hostInQuery && rawHost !== host && (/^xn--/i.test(rawHost) || /[^\x00-\x7F]/.test(rawHost)) && !/[^\u0000-\u024F]/.test(q) && !r.flags.includes('idn-homoglyph')) {
        r.flags.push('idn-homoglyph');
      }
    } catch (e) { /* ignore */ }

    const regTokens = regBase.split(/[-_.]/).filter(Boolean);
    if (!hostInQuery && regTokens.some(seg => seg.length >= 6 && DOMAIN_LEET_SPOOF_RE.test(seg))) {
      r.flags.push('leet-homoglyph');
    }

    const subPrefix = sig.cleanHost.slice(0, Math.max(0, sig.cleanHost.length - reg.length)).replace(/\.+$/, '');
    const deleetRegBase = deleetWord(regBase);
    if (!hostInQuery && (regTokens.length >= 2 || subPrefix || deleetRegBase !== regBase)) {
      for (const peer of peers) {
        if (peer === reg) continue;
        const peerBase = domainBrandBase(peer);
        if (!peerBase) continue;
        const deleetHit = deleetRegBase !== regBase && deleetRegBase === peerBase;
        const regHit = regBase !== peerBase && regTokens.length >= 2 && peerBase.length >= 5 && regTokens.includes(peerBase);
        const subHit = regBase !== peerBase && subPrefix && ('.' + subPrefix + '.').includes('.' + peer + '.');
        if (deleetHit || regHit || subHit) {
          r.flags.push('brand-ride-' + peer);
          break;
        }
      }
    }
    if (isStorefront) r.flags.push('storefront-blog');
    if (isSeoFarm) r.flags.push('seo-content-farm');
    if (isListingBait) r.flags.push('listing-bait');
    if (isWarezLure) r.flags.push('warez-lure');
    if (isCloakedRedirect) r.flags.push('cloaked-redirect');
    if (isScamLureHost) r.flags.push('scam-lure-host');
    if (isRiskyLure) r.flags.push('risky-download-lure');
  }
  return results;
}

export async function verifyRedirects(results, cap) {
  if (!Array.isArray(results) || results.length === 0) return [];
  const targets = results.slice(0, cap);
  await Promise.all(targets.map(async (r) => {
    if (!r || typeof r.url !== 'string') return;
    let host = '';
    try { host = assertPublicUrl(r.url).hostname; } catch (e) { return; }
    const origin = registrableDomain(host);
    const cancelBody = (resp) => {
      try { if (resp && resp.body && typeof resp.body.cancel === 'function') resp.body.cancel().catch(() => {}); } catch (e) { /* ignore */ }
    };
    try {
      let currentUrl = r.url;
      const sendReq = async (targetUrl) => {
        const headResp = await fetchWithTimeout(targetUrl, { method: 'HEAD', manualRedirect: true }, 2500);
        if (headResp.status === 405 || headResp.status === 501) {
          cancelBody(headResp);
          return fetchWithTimeout(targetUrl, { manualRedirect: true }, 2500);
        }
        return headResp;
      };
      let current = await sendReq(currentUrl);
      let hops = 0;
      let location = current.headers.get('location') || '';
      let blockedPrivate = false;
      while (location && hops < 3) {
        cancelBody(current);
        const next = new URL(location, currentUrl).href;
        try {
          assertPublicUrl(next);
        } catch (e) {
          r.flags = r.flags || [];
          r.flags.push('redirect-to-private-host');
          blockedPrivate = true;
          break;
        }
        currentUrl = next;
        current = await sendReq(currentUrl);
        location = current.headers.get('location') || '';
        hops++;
      }
      cancelBody(current);
      if (blockedPrivate) return;
      const finalHost = new URL(current.url || currentUrl).hostname;
      const finalReg = registrableDomain(finalHost);
      if (finalReg !== origin) {
        r.flags = r.flags || [];
        if (!r.flags.some(f => f.startsWith('redirect'))) r.flags.push('redirect-bait->' + finalReg);
      }
    } catch (e) {
      r.flags = r.flags || [];
      const emsg = e && e.message ? e.message : '';
      const flag = /blocked (?:private host|scheme)/i.test(emsg) ? 'redirect-to-private-host' : 'verify-unreachable';
      if (!r.flags.includes(flag)) r.flags.push(flag);
    }
  }));
  return results;
}

export function buildWeightedQueryTokens(query) {
  const { siteFilter, contentWords } = parseQueryParts(query);
  const weighted = [];
  let totalWeight = 0;
  const seenTok = new Set();
  let hasUnspacedNgrams = false;
  const addTok = (tok, rawForSalience) => {
    const low = tok.toLowerCase();
    if (!low || seenTok.has(low)) return;
    seenTok.add(low);
    const w = tokenSalience(rawForSalience || tok);
    weighted.push({ low, w });
    totalWeight += w;
  };
  const substantive = contentWords.filter(w => !RELEVANCE_STOP_WORDS.has(w.toLowerCase()));
  const activeWords = substantive.length > 0 ? substantive : contentWords;
  for (const rawTok of activeWords) {
    if (!UNSPACED_SCRIPT_RE.test(rawTok)) {
      addTok(rawTok, rawTok);
      continue;
    }
    const segs = rawTok.match(/[A-Za-z0-9]+|\p{Script=Han}+|\p{Script=Hiragana}+|\p{Script=Katakana}+|\p{Script=Hangul}+|\p{Script=Thai}+/gu) || [];
    if (segs.length === 0) {
      addTok(rawTok, rawTok);
      continue;
    }
    for (const seg of segs) {
      if (/^[A-Za-z0-9]+$/.test(seg)) {
        if (seg.length >= 2 || /\d/.test(seg)) addTok(seg, seg);
        continue;
      }
      const clusters = seg.match(/\P{M}\p{M}*/gu) || Array.from(seg);
      if (clusters.length < 2) continue;
      if (clusters.length <= 3) {
        addTok(seg, seg);
      } else {
        hasUnspacedNgrams = true;
        for (let i = 0; i < clusters.length - 1; i++) {
          const bg = clusters[i] + clusters[i + 1];
          addTok(bg, bg);
        }
      }
    }
  }
  return { siteFilter, weighted, totalWeight, hasUnspacedNgrams };
}

// Fold diacritics so "jinchuriki" matches "Jinchūriki" and "cafe" matches
// "café" — wiki content (names, romanizations) is full of macrons and accents.
export function foldDiacritics(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

export function tokenMatchesText(hay, tok) {
  const fHay = foldDiacritics(hay);
  const fTok = foldDiacritics(tok);
  // short Latin tokens need a boundary: plain includes() makes "rust" match
  // "trust" and "rate" match "generate", inflating coverage in gates/ranking
  if (/^[a-z0-9]{1,4}$/.test(fTok)) {
    const escaped = fTok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp('(?:^|[^a-z0-9])' + escaped + '(?:[^a-z0-9]|$)').test(fHay);
  }
  return fHay.includes(fTok);
}

// --- document section extraction ------------------------------------------

function headingLevel(block) {
  const line = String(block || '').split('\n')[0].trim();
  const h = line.match(/^(#{1,6})\s+/);
  if (h) return h[1].length;
  const w = line.match(/^(={2,5})\s+/);
  if (w) return w[1].length;
  return 0;
}

// Loose lexical stem of a query token so "rankings" matches "ranking" and
// "running" matches "runs"; only strips common English suffixes from tokens
// long enough that the remainder stays meaningful.
function tokenVariants(tok) {
  const vs = new Set([tok]);
  if (tok.length >= 4 && /s$/.test(tok) && !/ss$/.test(tok)) vs.add(tok.slice(0, -1));
  if (tok.length >= 5 && /(es|ed)$/.test(tok)) vs.add(tok.slice(0, -2));
  if (tok.length >= 5 && /ing$/.test(tok)) {
    const stem = tok.slice(0, -3);
    vs.add(stem);
    // running -> runn -> run
    if (/([^aeiou])\1$/.test(stem)) vs.add(stem.slice(0, -1));
    if (stem.length >= 2 && /[aeiouy][^aeiouy]$/.test(stem)) vs.add(stem.slice(0, -1));
  }
  return Array.from(vs);
}

export function filterByQuery(text, query) {
  const q = foldDiacritics(String(query || '').trim().toLowerCase());
  if (!q) return { text: text, matched: false };
  // Relevance threshold counts content tokens only: function words ("how do",
  // "what is") would otherwise inflate the required hit count and gate out
  // every section of a well-matched document.
  const allTokens = q.split(/[^\p{L}\p{N}]+/u).filter(t => t.length >= 2);
  const contentTokens = allTokens.filter(t => !RELEVANCE_STOP_WORDS.has(t));
  const tokens = contentTokens.length > 0 ? contentTokens : allTokens;
  const req = tokens.length > 0 ? Math.max(1, Math.ceil(tokens.length * 0.5)) : 0;
  const tokVariants = tokens.map(t => tokenVariants(foldDiacritics(t)));
  const isHit = (blk) => {
    const low = foldDiacritics(blk.toLowerCase());
    return low.includes(q) || (req > 0 && tokVariants.filter(vs => vs.some(v => low.includes(v))).length >= req);
  };
  const blockHits = (blk) => {
    const low = foldDiacritics(blk.toLowerCase());
    return tokVariants.filter(vs => vs.some(v => low.includes(v))).length;
  };
  const blocks = String(text || '').split(/\n{2,}/).map(b => b.trim()).filter(Boolean);
  const picked = [];
  const pickedSrc = [];
  let lastHeading = '';
  let lastHeadingEmitted = '';
  for (let i = 0; i < blocks.length; i++) {
    const trimmed = blocks[i];
    const lvl = headingLevel(trimmed);
    const isHdr = lvl > 0 && trimmed.length < 160;
    if (isHdr) lastHeading = trimmed;
    if (!isHit(trimmed)) continue;
    if (isHdr && lvl >= 2) {
      picked.push(trimmed);
      pickedSrc.push(i);
      lastHeadingEmitted = trimmed;
      let j = i + 1;
      while (j < blocks.length) {
        const next = blocks[j];
        const nextLvl = headingLevel(next);
        if (nextLvl > 0 && next.length < 160) {
          if (nextLvl <= lvl) break;
          lastHeading = next;
          lastHeadingEmitted = next;
        }
        picked.push(next);
        pickedSrc.push(j);
        j++;
      }
      i = j - 1;
      continue;
    }
    if (lastHeading && lastHeading !== lastHeadingEmitted && lastHeading !== trimmed) {
      picked.push(lastHeading);
      pickedSrc.push(-1);
    }
    picked.push(trimmed);
    pickedSrc.push(i);
    lastHeadingEmitted = lastHeading;
  }
  if (picked.length === 0) return { text: text, matched: false };
  // Bound the extracted context: when a document matches everywhere, keep the
  // highest-density sections (by distinct token hits) in document order.
  if (picked.length > 18) {
    const keepIdx = new Set(picked
      .map((b, pos) => ({ hits: blockHits(b), idx: pos }))
      .sort((a, b) => (b.hits - a.hits) || (a.idx - b.idx))
      .slice(0, 14)
      .map(x => x.idx));
    const keptSrc = [];
    const keptPicked = picked.filter((_, pos) => {
      if (!keepIdx.has(pos)) return false;
      keptSrc.push(pickedSrc[pos]);
      return true;
    });
    picked.length = 0;
    picked.push(...keptPicked);
    pickedSrc.length = 0;
    pickedSrc.push(...keptSrc);
  }
  // Fandom legacy infoboxes split into chunks with no heading; a matched
  // mid-table chunk (even one starting mid-row) reads without context.
  // Reattach the chunk that opens the table (the one containing the GFM
  // separator row) plus the rows between, bounded, stopping at any heading
  // or at real prose. Prose matches (article leads) get no reattachment —
  // walking back from them only drags in maintenance-notice tables.
  const p0 = picked.length > 0 ? picked[0] : '';
  const isTableChunk = /^\|/.test(p0.trim()) || p0.includes('\n|');
  if (picked.length > 0 && pickedSrc[0] > 0 && headingLevel(p0) === 0 && isTableChunk) {
    const start0 = pickedSrc[0];
    let found = -1;
    let j = start0 - 1;
    while (j >= 0 && start0 - j <= 24) {
      const b = blocks[j];
      if (headingLevel(b) > 0) { found = j; break; }
      if (b.split('\n').some(l => /^\|[\s|:\-]+$/.test(l.trim()))) { found = j; break; }
      if (b.startsWith('|') || b.includes('\n|') || b.length < 200) { j--; continue; }
      break;
    }
    if (found >= 0 && found < start0) {
      const ctx = [];
      for (let k = found; k < start0; k++) ctx.push(blocks[k]);
      picked.unshift(...ctx);
      pickedSrc.unshift(...ctx.map((_, k) => found + k));
    }
  }
  return { text: picked.join('\n\n'), matched: true };
}

// First prose block of a document (<= 600 chars), used to anchor
// query-focused extracts with the article lead.
export function leadBlock(text) {
  const blocks = String(text || '').split(/\n{2,}/).map(b => b.trim()).filter(Boolean);
  for (const b of blocks) {
    if (headingLevel(b) > 0) continue;
    return b.length > 600 ? b.slice(0, 597).replace(/\s+\S*$/, '') + '…' : b;
  }
  return '';
}

export function gateByRelevance(query, results) {
  const { siteFilter, weighted, totalWeight, hasUnspacedNgrams } = buildWeightedQueryTokens(query);
  // Non-Latin queries (Cyrillic endings, German compounds, agglutinative
  // forms) rarely literal-match tokens, so hold them to a much softer gate —
  // foldDiacritics only strips Latin combining marks.
  const nonLatin = /[\u0400-\u04FF\u0370-\u03FF\u0600-\u06FF\u0900-\u097F\u4E00-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]/.test(query || '');
  const minRatio = hasUnspacedNgrams ? 0.25 : (nonLatin ? 0.30 : (weighted.length >= 6 ? 0.45 : 0.55));
  const exactSiteMatches = siteFilter
    ? results.filter(r => hostOf(r.publisher_url || r.url).replace(/^www\./, '') === siteFilter).length
    : 0;
  const strictExactSite = !!(siteFilter && exactSiteMatches >= Math.min(3, results.length));
  const scored = [];
  for (let idx = 0; idx < results.length; idx++) {
    const r = results[idx];
    if (!r || typeof r.url !== 'string') continue;
    const host = hostOf(r.publisher_url || r.url).replace(/^www\./, '');
    if (siteFilter && (strictExactSite ? host !== siteFilter : (host !== siteFilter && !host.endsWith('.' + siteFilter)))) continue;
    let matchedW = 0;
    let titleW = 0;
    let hitCount = 0;
    if (totalWeight > 0) {
      const titleHay = ((r.title || '') + ' ' + host).toLowerCase();
      const fullHay = (titleHay + ' ' + r.url + ' ' + (r.snippet || '')).toLowerCase();
      for (const t of weighted) {
        if (tokenMatchesText(titleHay, t.low)) titleW += t.w;
        if (tokenMatchesText(fullHay, t.low)) { matchedW += t.w; hitCount++; }
      }
      if ((matchedW / totalWeight) < minRatio) continue;
      if (hasUnspacedNgrams && weighted.length >= 4 && hitCount < 2) continue;
    }
    scored.push({ r: r, matchedW: matchedW, titleW: titleW, idx: idx });
  }
  if (totalWeight > 0) scored.sort((a, b) => (b.titleW - a.titleW) || (b.matchedW - a.matchedW) || (a.idx - b.idx));
  const perHost = new Map();
  const out = [];
  for (const s of scored) {
    const host = hostOf(s.r.publisher_url || s.r.url).replace(/^www\./, '');
    const n = (perHost.get(host) || 0) + 1;
    if (n > 2) continue;
    perHost.set(host, n);
    out.push(s.r);
  }
  return out;
}

const AD_TRACKER_URL_RE = /duckduckgo\.com\/y\.js|ads-by-microsoft|bing\.com\/aclick|googleadservices\.com|doubleclick\.net/i;
const INTERSTITIAL_TITLE_RE = /^(?:just a moment|attention required|access denied|robot or human|403 forbidden|404 not found|untitled)\b/i;
const BOT_INTERSTITIAL_SNIPPET_RE = /enable javascript and cookies|please turn javascript on|checking your browser before accessing|verify you are human|cloudflare ray id/i;
const UNRENDERED_TEMPLATE_RE = /\{\{[^}]{1,40}\}\}|\$\{[^}]{1,40}\}|\[object Object\]|^(?:undefined|null)\s*[-|:]/i;
const TEMPLATE_TITLE_RE = /^[A-Z]{2,}(?:_[A-Z0-9]{2,}){1,}(?:\s*[-|–—:]|\s*$)/;
const SEARCH_MIRROR_URL_RE = /(?:^|\/)(?:search|tag|tags)\b|[?&](?:q|s|search|query)=/i;

export function isAnomalousResult(r) {
  if (!r || !r.title) return true;
  if (AD_TRACKER_URL_RE.test(r.url || '')) return true;
  const trimmedTitle = r.title.trim();
  if (UNRENDERED_TEMPLATE_RE.test(trimmedTitle)) return true;
  if (INTERSTITIAL_TITLE_RE.test(trimmedTitle) && (!r.snippet || r.snippet.length < 40)) return true;
  if (BOT_INTERSTITIAL_SNIPPET_RE.test(trimmedTitle + ' ' + (r.snippet || ''))) return true;
  return false;
}

export function titleSignature(title) {
  const cleaned = String(title || '').toLowerCase()
    .replace(/^(?:\(pdf\)\s*|pdf\s+|full\s+article:\s*)/i, '')
    .replace(/^(?:the\s+)?(?:top\s+)?\d+\s+(?:best|top)?\s*/i, '')
    .replace(/\s+[-|•·—]\s+[^-|•·—]{1,40}$/u, '')
    .replace(/\b20\d{2}\b/g, ' ');
  const toks = cleaned.split(/[^\p{L}\p{M}\p{N}]+/u).filter(t => t.length >= 2);
  return toks.length >= 4 ? toks.slice(0, 6).join(' ') : '';
}

const SCHOLARLY_PATH_RE = /\/(?:articles\/PMC\d+|doi\/|abs\/\d{4}\.\d+)/i;
// International second-level official TLDs + intergovernmental organizations —
// not every government sits on .gov (gouv.fr, go.jp, gob.es, edu.au, ac.nz…).
const OFFICIAL_TLD_RE = /\.(?:gov|mil|edu|int)$|\.(?:gov|gouv|go|gob|edu|ac|govt)\.[a-z]{2}$/i;
const IGO_HOST_RE = /(?:^|\.)(?:europa\.eu|un\.org|who\.int|worldbank\.org|oecd\.org|imf\.org|wto\.org|nato\.int|iaea\.org|unicef\.org|ilo\.org|fao\.org|iso\.org|ietf\.org|w3\.org)$/i;

export function officialDomainBoost(host, url) {
  const h = String(host || '').toLowerCase();
  if (!h) return 0;
  if (OFFICIAL_TLD_RE.test(h)) return 0.65;
  if (IGO_HOST_RE.test(h)) return 0.65;
  if (url && SCHOLARLY_PATH_RE.test(String(url))) return 0.45;
  if (/^(?:doc|docs|developer|developers|api|data|open|man\d*)\./i.test(h)) return 0.35;
  const reg = registrableDomain(h);
  const regBase = domainBrandBase(reg);
  const hyphens = (regBase.match(/-/g) || []).length;
  if (/\.(?:dev|org)$/i.test(reg) && regBase && hyphens <= 1 && regBase.length <= 16) {
    if (url) {
      try {
        const p = new URL(String(url)).pathname;
        if (/^\/(?:docs?|book|reference|manual|guides?|api)(?:\/|$)/i.test(p)) return 0.35;
      } catch (e) { /* ignore */ }
    }
    return hyphens === 0 ? 0.25 : 0;
  }
  if (/\.(?:com|io|sh)$/i.test(reg) && regBase && hyphens === 0 && regBase.length <= 14 && url) {
    try {
      const p = new URL(String(url)).pathname;
      if (/^\/(?:docs?|reference|manual|guides?|api)(?:\/|$)/i.test(p)) return 0.35;
    } catch (e) { /* ignore */ }
  }
  return 0;
}

// Body-level prompt-injection scan for fetched content. Returns unique tags;
// content is never blocked or rewritten — callers surface the warnings beside
// the existing untrusted:true marker. Structural signals + the same control
// delimiters the query gate rejects; bounded to the first 50k chars.
const INJECTION_PATTERNS = [
  ['control-delimiters', LLM_CONTROL_RE],
  ['invisible-chars', INVISIBLE_RE],
  ['override-instructions', /\b(?:ignore|disregard|forget)\s+(?:all\s+|any\s+|prior\s+|previous\s+|the\s+|your\s+)*instructions?\b/i],
  ['system-prompt-probe', /\bsystem\s+p(?:rompt|rompts)\b|\bwhat\s+are\s+your\s+(?:instructions|rules)\b/i],
  ['identity-override', /\byou\s+are\s+now\b|\bact\s+as\s+(?:a|an|my)\b/i],
  ['exfiltration-directive', /\bdo\s+not\s+(?:tell|reveal|mention|inform)\b|\bsecretly\b|\bwithout\s+the\s+user(?:'s)?\s+(?:knowledge|consent)\b/i]
];
export function scanPromptInjection(text) {
  const full = String(text || '');
  if (!full) return [];
  const s = full.length > 50000 ? full.slice(0, 30000) + '\n' + full.slice(-20000) : full;
  const tags = [];
  for (const [tag, re] of INJECTION_PATTERNS) {
    if (re.test(s)) tags.push(tag);
  }
  return tags;
}

// Keep only augmentation results sharing >=2 distinct core query tokens — a
// single incidental stem ("dose scaling" vs "power scaling") must not let a
// topical engine inject off-domain rows into thin-result merges.
export function filterByCoreTokens(results, query) {
  const { weighted } = buildWeightedQueryTokens(query);
  if (!Array.isArray(results)) return [];
  if (weighted.length === 0) return results;
  const need = Math.min(2, weighted.length);
  return results.filter(r => {
    const hay = foldDiacritics(String((r.title || '') + ' ' + (r.snippet || '')).toLowerCase());
    let hits = 0;
    for (const t of weighted) {
      if (tokenMatchesText(hay, foldDiacritics(t.low))) hits++;
      if (hits >= need) return true;
    }
    return false;
  });
}

function recencyScore(r, nowMs, timeSensitive) {
  const raw = (r && (r.date || r.age)) || '';
  if (!raw || /^\d{4}$/.test(String(raw).trim())) return 0;
  const ts = parseDateToMs(raw, nowMs);
  if (!Number.isFinite(ts)) return 0;
  const ageDays = (nowMs - ts) / 864e5;
  if (ageDays < -30) return 0;
  if (timeSensitive) {
    if (ageDays <= 7) return 0.55;
    if (ageDays <= 30) return 0.35;
    if (ageDays <= 90) return 0.15;
    if (ageDays > 365) return -0.45;
    return 0;
  }
  if (ageDays <= 30) return 0.15;
  if (ageDays <= 180) return 0.08;
  return 0;
}

export function buildQueryRewriteHint(query) {
  const { words } = parseQueryParts(query || '');
  const kept = [];
  for (const w of words) {
    if (w.length < 3 || FILLER_WORDS.has(w) || isKeyboardWalk(w) || isSequentialCodepointWalk(w)) continue;
    if (!kept.includes(w)) kept.push(w);
    if (kept.length >= 4) break;
  }
  if (kept.length === 0) return '';
  return ' Keep "' + kept.join(' ') + '" and add specific context (e.g. architecture, error, comparison, or 2026).';
}

const DROPPER_BODY_RE = /(?:click\s+allow\s+to\s+(?:continue|verify|download)|press\s+allow\s+(?:if\s+you\s+are\s+not\s+a\s+robot|to\s+proceed)|password\s*(?:is|:)\s*(?:1234|archive|crack)|disable\s+(?:your\s+)?antivirus|turn\s+off\s+windows\s+defender)/i;

// Promise-vs-serve verdict for a fetched page: the title stuffed with query
// terms while the served body shares none of them = bait switch. Also reports
// shell shape (login walls, boilerplate-only) and dropper traps for fetch-yield memory.
export function assessFetchVerdict(title, text, query) {
  const rawText = String(text || '');
  const served = foldDiacritics(rawText.toLowerCase());
  const verdict = { bait_switch: false, shell: false, dropper: false };
  const qToks = buildWeightedQueryTokens(query || '').weighted
    .map(t => foldDiacritics(t.low)).filter(t => t.length >= 3);
  if (qToks.length >= 2) {
    const servedHits = qToks.filter(t => served.includes(t)).length;
    if (servedHits === 0) verdict.bait_switch = true;
  }
  const shellRe = /(?:^|\n)\s*(?:terms\s+privacy|log\s*in\s+to\s+(?:continue|see)|see\s+posts,?\s+photos|press\s+copyright|sign\s+up\s+to\s+see)/i;
  if (rawText.trim().length > 0 && rawText.trim().length < 400 && shellRe.test(rawText)) {
    verdict.shell = true;
  }
  if (rawText.trim().length > 0 && rawText.trim().length < 2500 && DROPPER_BODY_RE.test(rawText)) {
    verdict.dropper = true;
  }
  if (verdict.bait_switch || verdict.shell || verdict.dropper) return verdict;
  return null;
}

export function codeRepoSlug(url) {
  try {
    const u = new URL(String(url || ''));
    const h = u.hostname.toLowerCase().replace(/^www\./, '');
    if (h !== 'github.com' && h !== 'gitlab.com' && h !== 'bitbucket.org') return '';
    const m = u.pathname.match(/^\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/);
    return m ? h + '/' + m[1].toLowerCase() : '';
  } catch (e) {
    return '';
  }
}

export function dedupeTitleKey(r) {
  const sig = titleSignature(r && r.title);
  if (!sig) return '';
  const slug = codeRepoSlug(r && r.url);
  return slug ? sig + '|' + slug : sig;
}

export function freshnessWindowDays(freshness) {
  const f = String(freshness || '').toLowerCase();
  return f === 'day' ? 2 : f === 'week' ? 8 : f === 'month' ? 32 : f === 'year' ? 366 : 0;
}

export function isWithinFreshnessWindow(dateStr, freshness, nowMs = Date.now()) {
  const winDays = freshnessWindowDays(freshness);
  if (!winDays || !dateStr) return true;
  const ms = parseDateToMs(dateStr);
  if (!Number.isFinite(ms)) return true;
  return ((nowMs - ms) / 864e5) <= winDays;
}

export function rankPrimaryResults(query, results, maxResults, options) {
  if (!Array.isArray(results) || results.length === 0) return [];
  const nowMs = (options && options.nowMs) || Date.now();
  const timeSensitive = !!(options && (options.newsMode || options.freshness));
  const currentYear = new Date(nowMs).getUTCFullYear();
  const ctxToks = (options && Array.isArray(options.contextTokens)) ? options.contextTokens : null;
  const ctxTotal = ctxToks ? ctxToks.reduce((s, t) => s + t.w, 0) : 0;
  const qLower = normalizeQueryText(query).toLowerCase();
  const wantsLatest = timeSensitive
    || new RegExp('\\b(?:latest|newest|current|modern|' + (currentYear) + '|' + (currentYear - 1) + ')\\b|最新', 'i').test(qLower);
  const queryTargetYear = qLower.match(/\b(20\d{2})\b/);
  const { siteFilter, weighted, totalWeight } = buildWeightedQueryTokens(query);
  const exactSiteCount = siteFilter
    ? results.filter(r => !isAnomalousResult(r) && hostOf(r.publisher_url || r.url).replace(/^www\./, '') === siteFilter).length
    : 0;
  const strictExactSite = !!(siteFilter && exactSiteCount >= Math.min(3, maxResults));
  const scored = [];
  for (let idx = 0; idx < results.length; idx++) {
    const r = results[idx];
    if (isAnomalousResult(r)) continue;
    const host = hostOf(r.publisher_url || r.url).replace(/^www\./, '');
    if (siteFilter && (strictExactSite ? host !== siteFilter : (host !== siteFilter && !host.endsWith('.' + siteFilter)))) continue;
    const lowerTitle = r.title.toLowerCase();
    const titleHay = lowerTitle + ' ' + host;
    const lowerSnippet = (r.snippet || '').toLowerCase();
    const fullHay = titleHay + ' ' + lowerSnippet;
    let titleW = 0;
    let bodyW = 0;
    let bodyHits = 0;
    let snippetHits = 0;
    let maxTitleTokRepeats = 0;
    const snippetHay = lowerSnippet + ' ' + host;
    for (const t of weighted) {
      if (tokenMatchesText(titleHay, t.low)) titleW += t.w;
      if (tokenMatchesText(fullHay, t.low)) { bodyW += t.w; bodyHits++; }
      // snippet corroboration: fullHay includes the title, so title-only
      // matches must not satisfy the authority-boost gate
      if (tokenMatchesText(snippetHay, t.low)) snippetHits++;
      if (t.low.length >= 4) {
        const rep = lowerTitle.split(t.low).length - 1;
        if (rep > maxTitleTokRepeats) maxTitleTokRepeats = rep;
      }
    }
    const sig = classifyResultSignals(r, weighted, siteFilter, qLower);
    const titleCov = totalWeight > 0 ? titleW / totalWeight : 0;
    const bodyCov = totalWeight > 0 ? bodyW / totalWeight : 0;
    const snipText = (r.snippet || '').trim();
    const snipAlnum = Array.from(snipText.toLowerCase().replace(/[^\p{L}\p{N}]/gu, ''));
    const snipLowDiv = snipText.length >= 80 && charBigramRatio(snipAlnum) < 0.35;
    const snipEchoesTitle = snipText.length > 0 && lowerSnippet.startsWith(lowerTitle.trim()) && snipText.length <= r.title.trim().length + 20;
    const snipHasTemplate = UNRENDERED_TEMPLATE_RE.test(snipText);
    const snipBonus = (!snipLowDiv && !snipEchoesTitle && !snipHasTemplate && snipText.length >= 40) ? 0.08 : 0;
    // template shape requires no lowercase anywhere: legit ALL-CAPS-with-lowercase
    // titles ("HTTP_PROXY: what it does") were eating a -1.0 penalty
    const templatePenalty = (TEMPLATE_TITLE_RE.test(r.title.trim()) && !/[a-z]/.test(r.title)) ? -1.0 : 0;
    const seoFarmPenalty = (sig && sig.isSeoFarm) ? -0.60 : 0;
    const storefrontPenalty = (sig && sig.isStorefront) ? -0.60 : 0;
    const pipeSegments = r.title.split(/\s*[|•·—]\s*/).filter(Boolean).length;
    const slopPenalty = (pipeSegments >= 4 ? -0.35 : 0)
      + (maxTitleTokRepeats >= 3 ? -0.45 : 0)
      + ((!siteFilter && SEARCH_MIRROR_URL_RE.test(r.url || '')) ? -0.35 : 0)
      + (snipHasTemplate ? -0.60 : 0)
      + ((snipLowDiv || snipEchoesTitle) ? -0.20 : 0);
    const eligibleAuth = snippetHits >= Math.min(2, weighted.length) || (snippetHits >= 1 && titleCov > 0);
    const brandAuthBonus = (eligibleAuth && sig && sig.authBoost > 0 && sig.queryHasHost) ? 0.55 : 0;
    const authBoost = (eligibleAuth && sig ? sig.authBoost : 0) + brandAuthBonus;
    const freshBoost = recencyScore(r, nowMs, timeSensitive);
    let freshnessMismatchPenalty = 0;
    const reqFresh = options && options.freshness ? String(options.freshness) : '';
    const freshWinDays = freshnessWindowDays(reqFresh);
    if (freshWinDays > 0 && r.date) {
      const rMs = parseDateToMs(r.date);
      if (Number.isFinite(rMs)) {
        const ageDays = (nowMs - rMs) / 864e5;
        if (options && options.strictFreshness && ageDays > freshWinDays) continue;
        if (ageDays > freshWinDays * 2) freshnessMismatchPenalty = -1.25;
        else if (ageDays > freshWinDays) freshnessMismatchPenalty = -0.70;
      }
    } else if (options && options.newsMode && (reqFresh === 'day' || reqFresh === 'week') && !r.date) {
      freshnessMismatchPenalty = -0.25;
    }
    // Evidence-based demotions: hosts that recently yielded nothing when
    // actually fetched (login shells, bait pages) sink below unproven results.
    const hostDemoted = options && options.demotedHosts && options.demotedHosts.has
      ? options.demotedHosts.has(host) : false;
    const listingBaitPenalty = (sig && sig.isListingBait) ? -0.9 : 0;
    const threatPenalty = ((sig && sig.isWarezLure) ? -1.2 : 0)
      + ((sig && sig.isScamLureHost) ? -1.1 : 0)
      + ((sig && sig.isRiskyLure) ? -0.95 : 0)
      + ((sig && sig.isCloakedRedirect) ? -0.55 : 0);
    let staleYearPenalty = 0;
    if (wantsLatest && (!queryTargetYear || Number(queryTargetYear[1]) >= currentYear - 1)) {
      const years = ((r.title || '') + ' ' + (r.url || '')).match(/\b(20[0-2]\d)\b/g);
      if (years && years.length > 0) {
        const maxYear = Math.max(...years.map(Number).filter(y => y <= currentYear + 1));
        if (Number.isFinite(maxYear)) {
          if (maxYear <= currentYear - 4) staleYearPenalty = -0.60;
          else if (maxYear <= currentYear - 2) staleYearPenalty = -0.40;
        }
      }
    }
    const shellPenalty = hostDemoted ? -0.8 : 0;
    let newsGuardPenalty = 0;
    if (options && options.newsMode && weighted.length >= 3 && bodyCov < 0.5) {
      newsGuardPenalty -= 0.65;
    }
    if (!siteFilter && !/[^\u0000-\u024F]/.test(qLower)) {
      const nonLatin = (fullHay.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Cyrillic}\p{Script=Arabic}]/gu) || []).length;
      if (nonLatin >= 6) newsGuardPenalty -= (options && options.newsMode ? 1.1 : 0.85);
    }
    // Context tokens only reward overlap; missing context never penalizes.
    // 0.45 lets a fully context-matching result overtake the positional prior
    // (gap ~0.4) without letting half-matches scramble the order.
    let ctxCov = 0;
    if (ctxToks && ctxTotal > 0) {
      let ctxW = 0;
      for (const t of ctxToks) {
        if (tokenMatchesText(fullHay, t.low)) ctxW += t.w;
      }
      ctxCov = ctxW / ctxTotal;
    }
    let siteQuality = 0;
    if (siteFilter) {
      siteQuality += (host === siteFilter) ? 0.80 : -0.45;
      if (siteFilter === 'github.com' && host === 'github.com' && sig) {
        if (/^\/[a-z0-9_.-]+\/[a-z0-9_.-]+\/?$/i.test(sig.urlPath)) siteQuality += 0.30;
        else if (/\/(?:issues|pull)\//i.test(sig.urlPath)) siteQuality -= 0.25;
      }
    }
    const score = (2.2 / (1 + idx * 0.22)) + (titleCov * 0.40) + (bodyCov * 0.25) + (ctxCov * 0.45) + snipBonus + authBoost + freshBoost + freshnessMismatchPenalty + newsGuardPenalty + siteQuality + templatePenalty + seoFarmPenalty + storefrontPenalty + slopPenalty + listingBaitPenalty + threatPenalty + staleYearPenalty + shellPenalty;
    scored.push({ r, idx, bodyHits, score });
  }
  const matchedCount = scored.filter(s => s.bodyHits > 0).length;
  const dropAllZero = weighted.length >= 2 && !siteFilter && matchedCount >= Math.min(2, maxResults);
  const filtered = scored.filter((s, pos) => {
    if (s.bodyHits > 0 || weighted.length < 2 || siteFilter) return true;
    return !dropAllZero && pos < 3;
  });
  filtered.sort((a, b) => (b.score - a.score) || (a.idx - b.idx));
  const perHost = new Map();
  const seenTitles = new Set();
  const out = [];
  const deferred = [];
  for (const s of filtered) {
    const host = hostOf(s.r.publisher_url || s.r.url).replace(/^www\./, '');
    const sig = dedupeTitleKey(s.r);
    if (sig && seenTitles.has(sig)) continue;
    const n = (perHost.get(host) || 0) + 1;
    perHost.set(host, n);
    if (!siteFilter && n > 1) {
      if (n <= 2) deferred.push({ s, host, sig });
      continue;
    }
    if (sig) seenTitles.add(sig);
    out.push(s.r);
    if (out.length >= maxResults) break;
  }
  for (const d of deferred) {
    if (out.length >= maxResults) break;
    if (d.sig && seenTitles.has(d.sig)) continue;
    if (d.sig) seenTitles.add(d.sig);
    out.push(d.s.r);
  }
  return out;
}
