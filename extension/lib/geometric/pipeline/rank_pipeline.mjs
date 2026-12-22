// End-to-end JS geometric reranking pipeline composing all independent folders.

import { domainAlignmentScores } from '../domain/domain_simplex.mjs';
import { geometricHybridScore, idfLexicalCoverages } from '../fusion/geo_fusion.mjs';
import { knnConsensusRank } from '../graph/knn_rank.mjs';
import { applyIsotropy, dot, fitIsotropyStats } from '../isotropy/isotropy.mjs';
import { poincareSimilarity } from '../manifold/poincare.mjs';
import { predictNgramLogreg } from '../ngram_head/ngram_logreg.mjs';
import { cleanAndAttenuate } from '../noise/noise_gate.mjs';

export function rerankCandidatesGeometric({
  query,
  qVec,
  docs,
  docVecs,
  noiseProtos = [],
  noiseBasis = null,
  domainProtos = [],
  qSpecificity = 0.6,
  ngramModel = null
}) {
  if (!Array.isArray(docs) || docs.length === 0 || !Array.isArray(docVecs) || docVecs.length !== docs.length) {
    return { scores: [], order: [] };
  }
  const texts = docs.map(d => String(d.text || ((d.title || '') + '. ' + (d.snippet || ''))));
  const hosts = docs.map(d => String(d.host || ''));
  const auths = docs.map(d => (Number.isFinite(d.authority) ? d.authority : 0.5));

  const noise = noiseProtos.length > 0
    ? cleanAndAttenuate(qVec, docVecs, noiseProtos, { basis: noiseBasis })
    : { multipliers: new Array(docs.length).fill(1) };
  const dom = domainProtos.length > 0
    ? domainAlignmentScores(qVec, docVecs, domainProtos)
    : { alignments: new Array(docs.length).fill(1) };

  if (ngramModel) {
    const ngAll = predictNgramLogreg(ngramModel, [String(query || '')].concat(texts));
    const qNg = ngAll[0] || {};
    const qSpam = Math.max(qNg.seo_spam || 0, qNg.boilerplate_nav || 0, qNg.prompt_injection || 0);
    const qBio = qNg.biomedical || 0;
    for (let i = 0; i < docs.length; i++) {
      const dNg = ngAll[i + 1] || {};
      const dSpam = Math.max(dNg.seo_spam || 0, dNg.boilerplate_nav || 0, dNg.prompt_injection || 0);
      const exSpam = Math.max(0, dSpam - Math.max(0.35, qSpam + 0.15));
      const exBio = Math.max(0, (dNg.biomedical || 0) - Math.max(0.35, qBio + 0.15));
      if (exSpam > 0) noise.multipliers[i] *= Math.exp(-2.2 * exSpam);
      if (exBio > 0) dom.alignments[i] *= Math.exp(-1.8 * exBio);
    }
  }

  const isoStats = fitIsotropyStats(docVecs, { numPcs: 2, minSamplesForPc: 4, queryVec: qVec });
  const qIso = applyIsotropy(qVec, isoStats);
  const dIso = docVecs.map(v => applyIsotropy(v, isoStats));
  const isoSims = dIso.map((dv, i) => {
    const rawIso = Math.max(-1, Math.min(1, dot(dv, qIso)));
    return rawIso > 0 ? rawIso * noise.multipliers[i] : rawIso;
  });

  const lexCovs = idfLexicalCoverages(query, texts);
  const fused = docs.map((d, i) => {
    const dSpec = Number.isFinite(d.specificity) ? d.specificity : 0.5;
    const pSim = poincareSimilarity(qIso, dIso[i], qSpecificity, dSpec);
    return geometricHybridScore({
      semScore: Math.max(0, isoSims[i]),
      lexScore: lexCovs[i] * noise.multipliers[i],
      domainScore: dom.alignments[i],
      hierarchyScore: pSim,
      authorityScore: auths[i]
    }) * noise.multipliers[i];
  });

  const scores = knnConsensusRank(dIso, fused, { hosts, k: Math.min(4, docs.length), minEdgeSim: 0.18 });
  const order = scores.map((_, i) => i).sort((a, b) => scores[b] - scores[a]);
  return { scores, order };
}
