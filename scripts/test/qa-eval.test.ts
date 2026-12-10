import { describe, expect, it, vi } from 'vitest';
import type { QaResponse } from '../../packages/contracts/src/index';
import { parseVerdict, runQaEvaluation, scoreEvidence, type QaItem } from '../qa-eval';

const positive: QaItem = {
  id: 'qa-001', question: '测试问答', category: 'positive', shouldRefuse: false,
  goldDocIds: ['gold'], goldAnswerPoints: ['软化点 60℃'], needInfoSlots: [],
};
const negative: QaItem = {
  ...positive, id: 'qa-020', category: 'no_coverage', shouldRefuse: true,
  expectedRefusalReason: 'insufficient_evidence', goldDocIds: [], goldAnswerPoints: [],
};
const answer: QaResponse = {
  schemaVersion: '1', question: positive.question, answer: '软化点６０℃ [1] [1]', status: 'ok', refused: false, needInfo: [],
  citations: [
    { n: 1, sourceDocId: 'gold', snippet: '软化点 60℃', docType: 'standard', chunkId: 'gold:1', score: 1 },
    { n: 2, sourceDocId: 'other', snippet: '沥青', docType: 'standard', chunkId: 'other:1', score: 0.5 },
  ],
  trace: { llmUsed: true, retrievalMs: 5, generateMs: 9 },
};

describe('T26 QA 评测', () => {
  it('按规范化字面要点评估并只计算答案实际使用的去重编号', () => {
    expect(scoreEvidence(positive, answer)).toEqual({ literalPoints: { hit: 1, total: 1 }, citations: { hit: 1, total: 1 } });
    expect(scoreEvidence(positive, { ...answer, answer: '软化点 60℃ [2][99]' })?.citations).toEqual({ hit: 0, total: 2 });
  });

  it('误拒的正样本要点为零，负样本不计入引用分母', () => {
    expect(scoreEvidence(positive, { ...answer, refused: true })?.literalPoints).toEqual({ hit: 0, total: 1 });
    expect(scoreEvidence(negative, answer)).toBeNull();
  });

  it('裁判遗漏要点或断言时报错', () => {
    expect(() => parseVerdict({ points: [], claims: [] }, positive, answer)).toThrow();
  });

  it('裁判不能用缺失或未使用的引用把事实断言标为受支撑', () => {
    const claims = [[], [2], [99], [1]].map(refs => ({ text: '事实', refs, supported: true }));
    expect(parseVerdict({ points: [true], claims }, positive, answer).claims.map(c => c.supported)).toEqual([false, false, false, true]);
  });

  it('无 LLM 时沿用 T20 跳过规则，裁判指标写 null', async () => {
    const judge = vi.fn();
    const requestQa = vi.fn(async () => ({ ...answer, status: 'degraded' as const, trace: { llmUsed: false } }));
    const result = await runQaEvaluation({ items: [positive, negative], requestQa, judge, llmConfigured: false });
    expect(requestQa).toHaveBeenCalledTimes(2);
    expect(judge).not.toHaveBeenCalled();
    expect(result.llm).toBeNull();
    expect(result.overall.refusal.skippedDueToNoLlm).toBe(1);
    expect(result.overall.metrics).toMatchObject({ answerAccuracy: null, hallucinationRate: null, citationAccuracy: 1 });
  });

  it('真实裁判按应答题与事实断言计算各自分母', async () => {
    const judge = async () => ({ points: [true], claims: [{ text: '软化点', refs: [1], supported: true }] });
    const result = await runQaEvaluation({ items: [positive], requestQa: async () => answer, judge, llmConfigured: true });
    expect(result.overall.metrics).toMatchObject({ answerAccuracy: 1, hallucinationRate: 0 });
  });

  it('裁判故障保留真实引用指标，裁判分数记 null', async () => {
    const result = await runQaEvaluation({ items: [positive], requestQa: async () => answer,
      judge: async () => { throw new Error('裁判 HTTP 402'); }, llmConfigured: true });
    expect(result.overall.counts.judgeErrors).toBe(1);
    expect(result.overall.metrics).toMatchObject({ answerAccuracy: null, hallucinationRate: null, citationAccuracy: 1 });
  });
});
