// Pure-JS BM25 + MMR extractive distillation fallback when the ONNX bridge is offline.
// Preserves original document order and Markdown/citation stripping from rerank_server.py.
const MD_HEADING_RE = /^\s{0,3}#{1,6}\s+/;
const MD_RULE_OR_TABLE_RE = /^\s*(?:[-*_]{3,}|\|.*)$/;
const CITATION_LINE_RE = /^\s*(?:\*{0,2}\[\s*\^|\[\*{0,2}\^|\[\[?\s*(?:\d+|note\s+\d+)\s*\]?\])/i;
const TOC_LINK_LINE_RE = /^\s*(?:[-*•]\s+)?(?:\[\[?[^\]]+\]\]?\((?:[^()\s]|\([^()\s]*\))*\)\s*)+$/;
const CITE_ANCHOR_RE = /\[\[?\s*(?:\d+|note\s+\d+|\^)\s*\]?\]\((?:[^()\s]|\([^()\s]*\))*\)|\*\*?\[\s*\^\s*\]\([^)]+\)\*\*?/gi;
const MD_IMG_RE = /!\[([^\]]*)\]\((?:[^()\s]|\([^()\s]*\))*\)/g;
const MD_LINK_RE = /\[([^\]]+)\]\((?:[^()\s]|\([^()\s]*\))*\)/g;
const BARE_URL_RE = /https?:\/\/\S+/g;
const MAX_SENTENCES = 160;
const MMR_LAMBDA = 0.75;

function cleanSentence(s) {
  let out = String(s || '')
    .replace(MD_IMG_RE, '')
    .replace(CITE_ANCHOR_RE, '');
  out = out.replace(MD_LINK_RE, '$1').replace(MD_LINK_RE, '$1');
  out = out.replace(BARE_URL_RE, '').replace(/\s+/g, ' ').trim();
  return out;
}

const CJK_SENT_RE = /[\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/;
function meetsSentenceLen(s) {
  return s.length >= (CJK_SENT_RE.test(s) ? 10 : 25);
}

function splitSentences(text) {
  const kept = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (
      MD_HEADING_RE.test(line)
      || MD_RULE_OR_TABLE_RE.test(line)
      || CITATION_LINE_RE.test(line)
      || TOC_LINK_LINE_RE.test(line)
    ) continue;
    const cleaned = cleanSentence(line);
    if (meetsSentenceLen(cleaned)) kept.push(cleaned);
  }
  const prose = kept.join('\n');
  let parts = prose.split(/(?<=[.!?])\s+|(?<=[。！？])\s*|\n+/);
  let sentences = parts.map(p => p.trim()).filter(meetsSentenceLen);
  if (sentences.length === 0) {
    sentences = String(text || '')
      .split(/(?<=[.!?])\s+|(?<=[。！？])\s*|\n+/)
      .map(cleanSentence)
      .filter(meetsSentenceLen);
  }
  if (sentences.length > MAX_SENTENCES) {
    const sampled = [];
    for (let k = 0; k < MAX_SENTENCES; k++) {
      const idx = Math.floor((k * (sentences.length - 1)) / (MAX_SENTENCES - 1));
      sampled.push(sentences[idx]);
    }
    return sampled;
  }
  return sentences;
}

function tokenizeMixed(text) {
  const tokens = [];
  const raw = String(text || '').toLowerCase().match(/[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Arabic}\p{N}]{2,}|[\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF\u0E00-\u0E7F]+/gu) || [];
  for (const tok of raw) {
    if (/^[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Arabic}\p{N}]+$/u.test(tok)) {
      tokens.push(tok);
      continue;
    }
    if (tok.length <= 2) {
      tokens.push(tok);
      continue;
    }
    for (let i = 0; i + 2 <= tok.length; i++) tokens.push(tok.slice(i, i + 2));
  }
  return tokens;
}

function jaccard(aSet, bSet) {
  if (aSet.size === 0 || bSet.size === 0) return 0;
  let inter = 0;
  for (const t of aSet) if (bSet.has(t)) inter++;
  return inter / (aSet.size + bSet.size - inter);
}

export function distillFallback(query, text, budgetChars) {
  if (typeof text !== 'string' || !text.trim()) return '';
  const sentences = splitSentences(text);
  if (sentences.length === 0) return '';

  const sentToks = sentences.map(tokenizeMixed);
  const sentSets = sentToks.map(t => new Set(t));
  const df = new Map();
  let avgLen = 0;
  for (let i = 0; i < sentences.length; i++) {
    avgLen += sentToks[i].length;
    for (const t of sentSets[i]) df.set(t, (df.get(t) || 0) + 1);
  }
  avgLen = Math.max(1, avgLen / sentences.length);

  const qToks = tokenizeMixed(query);
  // Queryless mode scores against top document terms as a lexical centroid.
  let targetTerms = qToks;
  if (targetTerms.length === 0) {
    targetTerms = Array.from(df.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12)
      .map(e => e[0]);
  }
  const qSet = new Set(targetTerms);
  const N = sentences.length;
  const k1 = 1.2;
  const b = 0.75;
  const rawScores = new Float64Array(N);
  let maxScore = 1e-9;

  for (let i = 0; i < N; i++) {
    const toks = sentToks[i];
    if (toks.length === 0) continue;
    const tf = new Map();
    for (const t of toks) if (qSet.has(t)) tf.set(t, (tf.get(t) || 0) + 1);
    let score = 0;
    for (const [t, f] of tf.entries()) {
      const idf = Math.log(1 + (N - (df.get(t) || 0) + 0.5) / ((df.get(t) || 0) + 0.5));
      score += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + b * (toks.length / avgLen))));
    }
    rawScores[i] = score;
    if (score > maxScore) maxScore = score;
  }

  const scores = new Float64Array(N);
  for (let i = 0; i < N; i++) scores[i] = rawScores[i] / maxScore;

  const cores = sentences.map(s => s.toLowerCase().replace(/\s+/g, '').slice(0, 80));
  const selected = new Uint8Array(N);
  const maxSim = new Float64Array(N);
  const pickedIdx = [];
  const pickedNorms = [];
  let pickedLen = 0;
  const parsedBudget = Number(budgetChars);
  const budget = Math.max(400, Math.floor((Number.isFinite(parsedBudget) && parsedBudget > 0) ? parsedBudget : 4000));

  while (pickedLen < budget * 0.9) {
    let bestI = -1;
    let bestVal = -1e9;
    for (let i = 0; i < N; i++) {
      if (selected[i]) continue;
      if (pickedLen + sentences[i].length + 1 > budget) continue;
      const core = cores[i];
      if ((core && pickedNorms.some(p => p.includes(core))) || (pickedIdx.length > 0 && maxSim[i] >= 0.72)) {
        selected[i] = 1;
        continue;
      }
      const val = pickedIdx.length === 0
        ? scores[i]
        : (MMR_LAMBDA * scores[i] - (1 - MMR_LAMBDA) * maxSim[i]);
      if (val > bestVal) {
        bestVal = val;
        bestI = i;
      }
    }
    if (bestI < 0) break;
    selected[bestI] = 1;
    pickedIdx.push(bestI);
    pickedLen += sentences[bestI].length + 1;
    pickedNorms.push(sentences[bestI].toLowerCase().replace(/\s+/g, ''));
    for (let i = 0; i < N; i++) {
      if (!selected[i]) {
        const sim = jaccard(sentSets[i], sentSets[bestI]);
        if (sim > maxSim[i]) maxSim[i] = sim;
      }
    }
  }

  pickedIdx.sort((a, b) => a - b);
  return pickedIdx.map(i => sentences[i]).join('\n');
}
