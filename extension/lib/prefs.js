// Persistent runtime user preferences stored in chrome.storage.local (`se|prefs`).
// Surviving plugin updates across repo installs while keeping host security
// controls (policy.json, distrust.json, bridge.json, SSRF, HaGeZi) immutable.

export const PREFS_STORE = 'se|prefs';
export const PREFS_AUDIT_STORE = 'se|prefs_audit';
export const PREFS_AUDIT_MAX = 25;
export const VALID_PREF_FORMATS = new Set(['readable', 'auto', 'text', 'markdown']);

export const DEFAULT_PREFS = Object.freeze({
  default_max_results: 10,
  default_lang: '',
  default_format: 'readable',
  default_save_dir: '~/fetched-pages',
  default_distill: false,
  default_exclude_engines: [],
  enable_local_recall: true,
  enable_rerank: true
});

export function validateSaveDir(raw) {
  if (raw === undefined || raw === null) return '~/fetched-pages';
  if (typeof raw !== 'string') {
    throw new Error('invalid argument: save_dir must be a string');
  }
  const trimmed = raw.trim();
  if (!trimmed) return '~/fetched-pages';
  if (trimmed.length > 300) {
    throw new Error('invalid argument: save_dir exceeds 300 characters');
  }
  if (/[\x00-\x1f\x7f\\]/.test(trimmed)) {
    throw new Error('invalid argument: save_dir contains invalid control or backslash characters');
  }
  const norm = trimmed.replace(/\/+/g, '/').replace(/\/+$/, '') || '/';
  let tail = '';
  if (norm === '~' || norm.startsWith('~/')) {
    tail = norm.slice(1);
  } else if (norm === '/sdcard' || norm.startsWith('/sdcard/')) {
    tail = norm.slice('/sdcard'.length);
  } else {
    throw new Error('invalid argument: save_dir must target a non-hidden ~/ or /sdcard/ directory');
  }
  if (tail) {
    const segments = tail.slice(1).split('/');
    for (const seg of segments) {
      if (!seg || seg === '.' || seg === '..' || seg.startsWith('.')) {
        throw new Error('invalid argument: save_dir cannot contain dot, traversal, or hidden segments');
      }
      if (!/^[\p{L}\p{N}._ -]+$/u.test(seg)) {
        throw new Error('invalid argument: save_dir contains disallowed characters');
      }
    }
  }
  return norm;
}

export function normalizePrefs(raw) {
  const out = Object.assign({}, DEFAULT_PREFS, { default_exclude_engines: [] });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  if (Number.isInteger(raw.default_max_results) && raw.default_max_results >= 1 && raw.default_max_results <= 20) {
    out.default_max_results = raw.default_max_results;
  }
  if (typeof raw.default_lang === 'string') {
    out.default_lang = raw.default_lang.trim().toLowerCase().slice(0, 8);
  }
  if (typeof raw.default_format === 'string' && VALID_PREF_FORMATS.has(raw.default_format)) {
    out.default_format = raw.default_format;
  }
  if (typeof raw.default_save_dir === 'string') {
    try { out.default_save_dir = validateSaveDir(raw.default_save_dir); } catch (e) { /* keep default */ }
  }
  if (typeof raw.default_distill === 'boolean') out.default_distill = raw.default_distill;
  if (Array.isArray(raw.default_exclude_engines)) {
    out.default_exclude_engines = raw.default_exclude_engines
      .filter(x => typeof x === 'string' && x.trim())
      .map(x => x.trim().toLowerCase())
      .slice(0, 20);
  }
  if (typeof raw.enable_local_recall === 'boolean') out.enable_local_recall = raw.enable_local_recall;
  if (typeof raw.enable_rerank === 'boolean') out.enable_rerank = raw.enable_rerank;
  return out;
}

export function validatePrefsPatch(patch, allowedEngines) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('invalid argument: prefs must be an object');
  }
  const allowedKeys = new Set(Object.keys(DEFAULT_PREFS));
  const out = {};
  for (const key of Object.keys(patch)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype' || !allowedKeys.has(key)) {
      throw new Error('invalid argument: unknown preference key ' + key);
    }
    const val = patch[key];
    if (key === 'default_max_results') {
      if (!Number.isInteger(val) || val < 1 || val > 20) {
        throw new Error('invalid argument: default_max_results must be an integer between 1 and 20');
      }
      out[key] = val;
    } else if (key === 'default_lang') {
      if (typeof val !== 'string') throw new Error('invalid argument: default_lang must be a string');
      const clean = val.trim().toLowerCase();
      if (clean && !/^[a-z]{2,3}(?:-[a-z0-9]{2,4})?$/.test(clean)) {
        throw new Error('invalid argument: default_lang must be empty or a valid language tag (e.g. en, ja, zh-cn)');
      }
      out[key] = clean.slice(0, 8);
    } else if (key === 'default_format') {
      if (typeof val !== 'string' || !VALID_PREF_FORMATS.has(val)) {
        throw new Error('invalid argument: default_format must be readable, auto, text, or markdown');
      }
      out[key] = val;
    } else if (key === 'default_save_dir') {
      out[key] = validateSaveDir(val);
    } else if (key === 'default_distill' || key === 'enable_local_recall' || key === 'enable_rerank') {
      if (typeof val !== 'boolean') throw new Error('invalid argument: ' + key + ' must be a boolean');
      out[key] = val;
    } else if (key === 'default_exclude_engines') {
      if (!Array.isArray(val) || val.length > 20) {
        throw new Error('invalid argument: default_exclude_engines must be an array of up to 20 engine names');
      }
      const list = [];
      for (const item of val) {
        if (typeof item !== 'string' || !item.trim()) {
          throw new Error('invalid argument: default_exclude_engines entries must be non-empty strings');
        }
        const norm = item.trim().toLowerCase() === 'ddg-browser' ? 'ddg' : item.trim().toLowerCase();
        if (allowedEngines && !allowedEngines.has(norm)) {
          throw new Error('invalid argument: unknown engine in default_exclude_engines: ' + item);
        }
        if (!list.includes(norm)) list.push(norm);
      }
      if (allowedEngines && list.length >= allowedEngines.size) {
        throw new Error('invalid argument: default_exclude_engines would remove every engine');
      }
      out[key] = list;
    }
  }
  if (Object.keys(out).length === 0) {
    throw new Error('invalid argument: prefs must contain at least one setting to update');
  }
  return out;
}

export function diffPrefs(prev, next) {
  const changes = [];
  for (const key of Object.keys(DEFAULT_PREFS)) {
    const oldVal = prev ? prev[key] : undefined;
    const newVal = next ? next[key] : undefined;
    if (JSON.stringify(oldVal) !== JSON.stringify(newVal)) {
      changes.push({ key, old: oldVal, new: newVal });
    }
  }
  return changes;
}

export function appendAuditEntry(ring, entry, maxEntries = PREFS_AUDIT_MAX) {
  const list = Array.isArray(ring) ? ring.slice() : [];
  list.push(entry);
  while (list.length > maxEntries) list.shift();
  return list;
}
