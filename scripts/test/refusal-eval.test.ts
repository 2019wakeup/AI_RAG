import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { QaResponse } from '../../packages/contracts/src/index';
import {
  createHttpQaRequester, DEFAULT_QA_PATH, DEFAULT_SPLITS_PATH, formatRefusalReport,
  loadQaGolden, loadQaSplits, parseCliArgs, probeHealth, REPO_ROOT, runRefusalEval, summarizeRefusalCases,
} from '../refusal-eval';
import type { QaGoldenItem, RefusalEvalReport } from '../refusal-eval';

const qaRes = (over: Partial<QaResponse> = {}): QaResponse => ({
  schemaVersion: '1', question: 'q', answer: '依据[1]', citations: [], refused: false, needInfo: [], status: 'degraded',
  trace: { retrievalMs: 12, generateMs: 3, hitCount: 4, citationCount: 1, llmUsed: false }, ...over,
});
const item = (id: string, category: QaGoldenItem['category'], shouldRefuse: boolean, reason: QaGoldenItem['expectedRefusalReason'] = null): QaGoldenItem => ({
  id, question: `问题-${id}`, category, shouldRefuse, expectedRefusalReason: reason, needInfoSlots: category === 'need_info' ? ['气候分区', '交通荷载等级'] : [],
});
const wrapReport = (res: Awaited<ReturnType<typeof runRefusalEval>>): RefusalEvalReport => ({
  gitCommit: '0'.repeat(40), generatedAt: '2026-12-05T00:00:00.000Z', command: 'pnpm exec tsx scripts/refusal-eval.ts --out=json',
  baseUrl: 'http://127.0.0.1:3011', split: 'all', minNegativeSamples: 3, qaGoldenPath: 'data/golden/qa.json', splitsPath: 'data/golden/splits.json',
  qaGoldenHash: 'a', splitsHash: 'b', indexManifestHash: null, index: { backend: 'lancedb', count: 8890, ok: true },
  llm: res.llmActive ? { configured: true, usedCount: res.llmUsedCount } : null,
  criteria: { out_of_domain: 'evaluated', no_hit: 'evaluated', need_info: 'evaluated', llm_insufficient: res.llmActive ? 'evaluated' : 'n/a', low_relevance: 'n/a', coverage: 'n/a' },
  overall: res.summary, cases: res.cases,
});

describe('T20·混淆矩阵与三指标计算', () => {
  it('4 格计数（应拒/误拒/漏拒/正常）与 3 指标精确计算（含 LLM 启用态）', async () => {
    const items = [
      item('p1', 'positive', false), item('p2', 'positive', false),
      item('o1', 'out_of_domain', true, 'out_of_domain'), item('o2', 'out_of_domain', true, 'out_of_domain'), item('o3', 'out_of_domain', true, 'out_of_domain'),
      item('n1', 'no_coverage', true, 'insufficient_evidence'), item('n2', 'no_coverage', true, 'insufficient_evidence'), item('n3', 'no_coverage', true, 'insufficient_evidence'),
      item('i1', 'need_info', false), item('i2', 'need_info', false), item('i3', 'need_info', false),
    ];
    const llmRef = qaRes({ refused: true, refusalReason: 'insufficient_evidence', answer: '', trace: { retrievalMs: 10, generateMs: 15, hitCount: 4, citationCount: 3, llmUsed: true } });
    const oodRef = qaRes({ refused: true, refusalReason: 'out_of_domain', answer: '' });
    const replies: Record<string, QaResponse> = {
      '问题-p1': qaRes({ status: 'ok', trace: { retrievalMs: 10, generateMs: 20, hitCount: 5, citationCount: 3, llmUsed: true } }),
      '问题-p2': oodRef, '问题-o1': oodRef, '问题-o2': oodRef, '问题-o3': qaRes({ refused: false }),
      '问题-n1': llmRef, '问题-n2': llmRef, '问题-n3': llmRef,
      '问题-i1': qaRes({ needInfo: ['请补充气候分区'] }), '问题-i2': qaRes({ needInfo: ['请补充交通荷载等级'] }), '问题-i3': qaRes({ needInfo: [] }),
    };
    const res = await runRefusalEval({ items, requestQa: async (q) => replies[q], llmConfigured: true });
    expect(res.llmActive).toBe(true);
    expect(res.summary.confusion).toEqual({ tp: 5, fp: 1, fn: 1, tn: 4 });
    expect(res.summary.metrics.refusalAccuracy).toBeCloseTo(5 / 6, 4);
    expect(res.summary.metrics.falseRefusalRate).toBeCloseTo(1 / 5, 4);
    expect(res.summary.metrics.needInfoSuccessRate).toBeCloseTo(2 / 3, 4);
    expect(res.summary.negativeCoverage.no_coverage.status).toBe('ok');
  });
  it('负样本不足 3 条或为空时打印「样本不足」且空分母记 null（不记 0）', async () => {
    const res = await runRefusalEval({ items: [item('p1', 'positive', false), item('o1', 'out_of_domain', true, 'out_of_domain'), item('i1', 'need_info', false)], requestQa: async () => qaRes(), llmConfigured: false });
    expect([res.summary.negativeCoverage.out_of_domain.status, res.summary.negativeCoverage.need_info.status]).toEqual(['insufficient_samples', 'insufficient_samples']);
    expect(res.summary.negativeCoverage.no_coverage.rate).toBeNull();
    expect(formatRefusalReport(wrapReport(res))).toContain('样本不足');
    const empty = await runRefusalEval({ items: [item('p1', 'positive', false)], requestQa: async () => qaRes(), llmConfigured: false });
    expect([empty.summary.metrics.refusalAccuracy, empty.summary.metrics.needInfoSuccessRate]).toEqual([null, null]);
    expect(formatRefusalReport(wrapReport(empty))).toContain('追问成功率=样本不足');
  });
});

describe('T20·无 LLM 降级与 402 跳过 llm_insufficient', () => {
  it('无 LLM key（llmConfigured=false）时跳过 no_coverage 的 llm_insufficient 判据并标 n/a', async () => {
    const items = [
      item('p1', 'positive', false),
      item('o1', 'out_of_domain', true, 'out_of_domain'), item('o2', 'out_of_domain', true, 'out_of_domain'), item('o3', 'out_of_domain', true, 'out_of_domain'),
      item('n1', 'no_coverage', true, 'insufficient_evidence'), item('n2', 'no_coverage', true, 'insufficient_evidence'), item('n3', 'no_coverage', true, 'insufficient_evidence'),
    ];
    const res = await runRefusalEval({ items, llmConfigured: false, requestQa: async (q) => (q.includes('-o') ? qaRes({ refused: true, refusalReason: 'out_of_domain', answer: '' }) : qaRes()) });
    expect([res.llmActive, res.summary.skippedDueToNoLlm]).toEqual([false, 3]);
    expect(res.summary.confusion).toEqual({ tp: 3, fp: 0, fn: 0, tn: 1 });
    expect(res.summary.rawConfusion).toEqual({ tp: 3, fp: 0, fn: 3, tn: 1 });
    expect(res.summary.negativeCoverage.no_coverage).toMatchObject({ status: 'n/a', rate: null });
    const report = wrapReport(res);
    expect([report.llm, report.criteria.llm_insufficient]).toEqual([null, 'n/a']);
    expect(formatRefusalReport(report)).toContain('llm_insufficient=n/a');
  });
  it('运行时 402 降级（llmConfigured=true 但 llmUsed=false）同样自动标 n/a', async () => {
    const res = await runRefusalEval({ items: [item('n1', 'no_coverage', true, 'insufficient_evidence')], llmConfigured: true, requestQa: async () => qaRes({ refused: false, status: 'degraded', trace: { llmUsed: false, hitCount: 5 } }) });
    expect([res.llmActive, res.summary.skippedDueToNoLlm]).toEqual([false, 1]);
  });
});

describe('T20·HTTP 客户端、CLI 参数与真实口径一致性', () => {
  it('probeHealth 与 createHttpQaRequester 只读调用 /health 与 /qa 并通过契约校验', async () => {
    const mockFetch = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith('/api/v1/health')) return new Response(JSON.stringify({ vectorStore: { backend: 'lancedb', count: 8890, ok: true }, llm: { configured: false } }), { status: 200 });
      const { question } = JSON.parse(String(init?.body)) as { question: string };
      const payload = question.includes('天气') ? qaRes({ question, refused: true, refusalReason: 'out_of_domain', answer: '' })
        : question.includes('该用什么沥青') ? qaRes({ question, needInfo: ['请补充气候分区', '请补充交通荷载等级'] }) : qaRes({ question });
      return new Response(JSON.stringify(payload), { status: 200 });
    });
    const health = await probeHealth('http://127.0.0.1:3011', mockFetch);
    expect(health).toEqual({ ok: true, backend: 'lancedb', count: 8890, llmConfigured: false });
    const res = await runRefusalEval({
      items: [
        { id: 's1', question: 'SBS 改性沥青软化点要求', category: 'positive', shouldRefuse: false, expectedRefusalReason: null, needInfoSlots: [] },
        { id: 's2', question: '今天北京天气怎么样？', category: 'out_of_domain', shouldRefuse: true, expectedRefusalReason: 'out_of_domain', needInfoSlots: [] },
        { id: 's3', question: '石墨烯改性沥青掺量？', category: 'no_coverage', shouldRefuse: true, expectedRefusalReason: 'insufficient_evidence', needInfoSlots: [] },
        { id: 's4', question: '该用什么沥青？', category: 'need_info', shouldRefuse: false, expectedRefusalReason: null, needInfoSlots: ['气候分区'] },
      ],
      requestQa: createHttpQaRequester('http://127.0.0.1:3011', mockFetch), llmConfigured: health.llmConfigured,
    });
    expect(res.summary.confusion).toEqual({ tp: 1, fp: 0, fn: 0, tn: 2 });
    expect(res.summary.skippedDueToNoLlm).toBe(1);
    expect(summarizeRefusalCases(res.cases.slice(0, 2), { llmActive: false }).confusion).toEqual({ tp: 1, fp: 0, fn: 0, tn: 1 });
  });
  it('响应体违反 QaResponseSchema 契约（refused=true 缺 refusalReason）时直接拒收', async () => {
    const bad = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ schemaVersion: '1', question: 'q', answer: '', citations: [], refused: true, needInfo: [], status: 'degraded' }), { status: 200 }));
    await expect(createHttpQaRequester('http://127.0.0.1:3011', bad)('q')).rejects.toThrow('refusalReason');
  });
  it('parseCliArgs 与非 200 HTTP 错误边界校验', async () => {
    expect(parseCliArgs(['--base=http://127.0.0.1:3011/', '--split=qa-test', '--out=json', '--output=docs/experiments/refusal-x.json', '--min-neg-samples=2'])).toEqual({
      baseUrl: 'http://127.0.0.1:3011', split: 'qa-test', outJson: true, outputPath: 'docs/experiments/refusal-x.json', minNegativeSamples: 2,
    });
    expect(() => parseCliArgs(['--split=bad'])).toThrow('不支持的 split');
    expect(() => parseCliArgs(['--unknown'])).toThrow('未知参数');
    expect(() => parseCliArgs(['--min-neg-samples=0'])).toThrow('正整数');
    const badFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response('boom', { status: 500 }));
    await expect(probeHealth('http://127.0.0.1:3011', badFetch)).rejects.toThrow('HTTP 500');
    await expect(createHttpQaRequester('http://127.0.0.1:3011', badFetch)('问题')).rejects.toThrow('HTTP 500');
  });
  it('真实 qa.json / splits.json 与 docs/实验口径.md 同行口径一致', () => {
    expect(loadQaGolden(DEFAULT_QA_PATH).items).toHaveLength(24);
    const splits = loadQaSplits(DEFAULT_SPLITS_PATH);
    expect([splits['qa-dev'].length, splits['qa-test'].length]).toEqual([16, 8]);
    const doc = fs.readFileSync(path.join(REPO_ROOT, 'docs/实验口径.md'), 'utf-8');
    for (const token of ['refusal-eval.ts', 'qa-eval.ts', 'TP / (TP + FN)', 'FP / (FP + TN)', '样本不足', 'llm_insufficient']) expect(doc).toContain(token);
  });
});
