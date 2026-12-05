/**
 * 拒答评测脚本与拒答矩阵（T20）：只读调用 /api/v1/qa，输出混淆矩阵（应拒/误拒/漏拒/正常）与三项指标。
 * 用法：pnpm exec tsx scripts/refusal-eval.ts [--base=URL] [--split=all|qa-dev|qa-test] [--out=json] [--output=文件] [--min-neg-samples=3]
 * 指标定义以 docs/实验口径.md 为唯一口径源（与 F 的 T26 qa-eval.ts 同一行对齐）。
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { QaResponseSchema } from '../packages/contracts/src/index';
import type { QaRefusalReason, QaResponse } from '../packages/contracts/src/index';
import { sha256OfFile } from './build-index';

export type QaCategory = 'positive' | 'out_of_domain' | 'no_coverage' | 'need_info';
export type NegativeCategory = 'out_of_domain' | 'no_coverage' | 'need_info';
export type EvalSplit = 'all' | 'qa-dev' | 'qa-test';
export type QaRequester = (question: string) => Promise<QaResponse>;
export interface QaGoldenItem {
  id: string; question: string; category: QaCategory; shouldRefuse: boolean;
  expectedRefusalReason?: QaRefusalReason | null; needInfoSlots: string[]; difficulty?: string;
}
export interface HealthInfo { ok: boolean; backend: string | null; count: number | null; llmConfigured: boolean; }
export interface ConfusionMatrix { tp: number; fp: number; fn: number; tn: number; }
export interface NegativeCategoryStat {
  category: NegativeCategory; count: number; minRequired: number; sufficient: boolean;
  status: 'ok' | 'insufficient_samples' | 'n/a'; label: string; hit: number; rate: number | null;
}
export interface CaseEvalRow {
  id: string; question: string; category: QaCategory; shouldRefuse: boolean;
  expectedRefusalReason: QaRefusalReason | null; actualRefused: boolean; actualRefusalReason: QaRefusalReason | null;
  actualNeedInfo: string[]; status: QaResponse['status']; llmUsed: boolean; hitCount: number; citationCount: number;
  retrievalMs: number | null; generateMs: number | null; totalMs: number;
  cell: 'tp' | 'fp' | 'fn' | 'tn'; skippedDueToNoLlm: boolean; reasonMatched: boolean | null; needInfoMatched: boolean | null;
}
export interface RefusalSummary {
  total: number; evaluated: number; skippedDueToNoLlm: number; confusion: ConfusionMatrix; rawConfusion: ConfusionMatrix;
  metrics: { refusalAccuracy: number | null; overallAccuracy: number | null; falseRefusalRate: number | null; needInfoSuccessRate: number | null; reasonMatchRate: number | null; };
  latencyMs: { meanRetrievalMs: number | null; meanGenerateMs: number | null; meanTotalMs: number | null; };
  negativeCoverage: Record<NegativeCategory, NegativeCategoryStat>;
}
export interface RefusalEvalReport {
  gitCommit: string; generatedAt: string; command: string; baseUrl: string; split: EvalSplit; minNegativeSamples: number;
  qaGoldenPath: 'data/golden/qa.json'; splitsPath: 'data/golden/splits.json'; qaGoldenHash: string; splitsHash: string;
  indexManifestHash: string | null; index: { backend: string | null; count: number | null; ok: boolean };
  llm: { configured: true; usedCount: number } | null;
  criteria: { out_of_domain: 'evaluated'; no_hit: 'evaluated'; need_info: 'evaluated'; llm_insufficient: 'evaluated' | 'n/a'; low_relevance: 'n/a'; coverage: 'n/a'; };
  overall: RefusalSummary; splits?: { 'qa-dev': RefusalSummary; 'qa-test': RefusalSummary }; cases: CaseEvalRow[];
}
export interface CliOptions { baseUrl: string; split: EvalSplit; outJson: boolean; outputPath?: string; minNegativeSamples: number; }

export const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
export const DEFAULT_QA_PATH = path.join(REPO_ROOT, 'data/golden/qa.json');
export const DEFAULT_SPLITS_PATH = path.join(REPO_ROOT, 'data/golden/splits.json');
export const NEGATIVE_CATEGORIES: readonly NegativeCategory[] = ['out_of_domain', 'no_coverage', 'need_info'];
const USAGE = '用法：pnpm exec tsx scripts/refusal-eval.ts [--base=URL] [--split=all|qa-dev|qa-test] [--out=json] [--output=文件] [--min-neg-samples=3]';

const round4 = (v: number): number => Number(v.toFixed(4));
const safeDiv = (num: number, den: number): number | null => (den === 0 ? null : round4(num / den));
const meanOf = (vals: number[]): number | null => (vals.length === 0 ? null : round4(vals.reduce((a, b) => a + b, 0) / vals.length));
const countMatrix = (rows: readonly CaseEvalRow[]): ConfusionMatrix =>
  rows.reduce((m, r) => ({ ...m, [r.cell]: m[r.cell] + 1 }), { tp: 0, fp: 0, fn: 0, tn: 0 });
const fmtRate = (v: number | null): string => (v === null ? 'n/a' : `${(v * 100).toFixed(2)}% (${v.toFixed(4)})`);

export const loadQaGolden = (file = DEFAULT_QA_PATH): { schemaVersion: string; items: QaGoldenItem[] } =>
  JSON.parse(fs.readFileSync(file, 'utf-8')) as { schemaVersion: string; items: QaGoldenItem[] };
export const loadQaSplits = (file = DEFAULT_SPLITS_PATH): Record<string, string[]> =>
  (JSON.parse(fs.readFileSync(file, 'utf-8')) as { sets: Record<string, string[]> }).sets;

export function parseCliArgs(args: readonly string[], env: NodeJS.ProcessEnv = process.env): CliOptions {
  let baseUrl = (env.E2E_BASE_URL ?? 'http://127.0.0.1:3011').replace(/\/+$/, '');
  let split: EvalSplit = 'all';
  let outJson = false;
  let outputPath: string | undefined;
  let minNegativeSamples = 3;
  for (const arg of args) {
    if (arg === '--out=json') outJson = true;
    else if (arg.startsWith('--base=')) baseUrl = arg.slice(7).replace(/\/+$/, '');
    else if (arg.startsWith('--split=')) {
      const v = arg.slice(8);
      if (v !== 'all' && v !== 'qa-dev' && v !== 'qa-test') throw new Error(`不支持的 split: ${v}\n${USAGE}`);
      split = v;
    } else if (arg.startsWith('--output=')) {
      outputPath = arg.slice(9);
      if (!outputPath) throw new Error(`--output 不能为空\n${USAGE}`);
    } else if (arg.startsWith('--min-neg-samples=')) {
      const n = Number(arg.slice(18));
      if (!Number.isInteger(n) || n < 1) throw new Error(`--min-neg-samples 需为正整数\n${USAGE}`);
      minNegativeSamples = n;
    } else throw new Error(`未知参数: ${arg}\n${USAGE}`);
  }
  return { baseUrl, split, outJson, ...(outputPath ? { outputPath } : {}), minNegativeSamples };
}

export function summarizeRefusalCases(cases: readonly CaseEvalRow[], opts: { llmActive: boolean; minNegativeSamples?: number }): RefusalSummary {
  const minReq = opts.minNegativeSamples ?? 3;
  const effective = cases.filter((c) => !c.skippedDueToNoLlm);
  const c = countMatrix(effective);
  const tpRows = effective.filter((r) => r.cell === 'tp' && r.reasonMatched !== null);
  const needRows = cases.filter((r) => r.category === 'need_info');
  const negativeCoverage = {} as Record<NegativeCategory, NegativeCategoryStat>;
  for (const cat of NEGATIVE_CATEGORIES) {
    const group = cases.filter((r) => r.category === cat);
    const count = group.length;
    const sufficient = count >= minReq;
    const hit = cat === 'need_info' ? group.filter((r) => r.needInfoMatched === true).length : group.filter((r) => r.actualRefused).length;
    const skip = cat === 'no_coverage' && !opts.llmActive;
    const status: NegativeCategoryStat['status'] = !sufficient ? 'insufficient_samples' : skip ? 'n/a' : 'ok';
    const label = skip ? (sufficient ? 'n/a（无 LLM，跳过 llm_insufficient）' : '样本不足 / n/a（无 LLM）') : (sufficient ? '正常' : '样本不足');
    negativeCoverage[cat] = { category: cat, count, minRequired: minReq, sufficient, status, label, hit, rate: skip || count === 0 ? null : round4(hit / count) };
  }
  return {
    total: cases.length, evaluated: effective.length, skippedDueToNoLlm: cases.length - effective.length,
    confusion: c, rawConfusion: countMatrix(cases),
    metrics: {
      refusalAccuracy: safeDiv(c.tp, c.tp + c.fn), overallAccuracy: safeDiv(c.tp + c.tn, effective.length),
      falseRefusalRate: safeDiv(c.fp, c.fp + c.tn), needInfoSuccessRate: safeDiv(needRows.filter((r) => r.needInfoMatched === true).length, needRows.length),
      reasonMatchRate: safeDiv(tpRows.filter((r) => r.reasonMatched === true).length, tpRows.length),
    },
    latencyMs: {
      meanRetrievalMs: meanOf(cases.flatMap((r) => (r.retrievalMs === null ? [] : [r.retrievalMs]))),
      meanGenerateMs: meanOf(cases.flatMap((r) => (r.generateMs === null ? [] : [r.generateMs]))),
      meanTotalMs: meanOf(cases.map((r) => r.totalMs)),
    },
    negativeCoverage,
  };
}

export async function runRefusalEval(opts: {
  items: readonly QaGoldenItem[]; requestQa: QaRequester; llmConfigured: boolean; minNegativeSamples?: number;
}): Promise<{ cases: CaseEvalRow[]; llmActive: boolean; llmUsedCount: number; summary: RefusalSummary }> {
  const raw: CaseEvalRow[] = [];
  for (const item of opts.items) {
    const t0 = performance.now();
    const res = QaResponseSchema.parse(await opts.requestQa(item.question));
    const trace = res.trace as Record<string, unknown> | undefined;
    const expReason = item.expectedRefusalReason ?? null;
    const actReason = res.refusalReason ?? null;
    raw.push({
      id: item.id, question: item.question, category: item.category, shouldRefuse: item.shouldRefuse,
      expectedRefusalReason: expReason, actualRefused: res.refused, actualRefusalReason: actReason,
      actualNeedInfo: res.needInfo, status: res.status, llmUsed: trace?.llmUsed === true,
      hitCount: typeof trace?.hitCount === 'number' ? trace.hitCount : res.citations.length, citationCount: res.citations.length,
      retrievalMs: typeof trace?.retrievalMs === 'number' ? trace.retrievalMs : null,
      generateMs: typeof trace?.generateMs === 'number' ? trace.generateMs : null,
      totalMs: round4(performance.now() - t0), cell: item.shouldRefuse ? (res.refused ? 'tp' : 'fn') : (res.refused ? 'fp' : 'tn'),
      skippedDueToNoLlm: false,
      reasonMatched: item.shouldRefuse && res.refused && expReason !== null ? actReason === expReason : null,
      needInfoMatched: item.category === 'need_info' ? !res.refused && res.needInfo.length > 0 : null,
    });
  }
  const llmUsedCount = raw.filter((r) => r.llmUsed).length;
  const noCov = raw.filter((r) => r.expectedRefusalReason === 'insufficient_evidence');
  const llmActive = opts.llmConfigured && !(noCov.length > 0 && noCov.every((r) => !r.llmUsed && !r.actualRefused)) && (llmUsedCount > 0 || raw.every((r) => r.actualRefused));
  const cases = raw.map((r) => ({ ...r, skippedDueToNoLlm: !llmActive && r.expectedRefusalReason === 'insufficient_evidence' }));
  return { cases, llmActive, llmUsedCount, summary: summarizeRefusalCases(cases, { llmActive, minNegativeSamples: opts.minNegativeSamples }) };
}

export async function probeHealth(baseUrl: string, fetchFn: typeof fetch = fetch): Promise<HealthInfo> {
  const res = await fetchFn(`${baseUrl}/api/v1/health`);
  if (!res.ok) throw new Error(`/api/v1/health 返回 HTTP ${res.status}`);
  const d = (await res.json()) as { vectorStore?: { backend?: string; count?: number; ok?: boolean }; llm?: { configured?: boolean } };
  return { ok: Boolean(d.vectorStore?.ok), backend: d.vectorStore?.backend ?? null, count: typeof d.vectorStore?.count === 'number' ? d.vectorStore.count : null, llmConfigured: Boolean(d.llm?.configured) };
}

export function createHttpQaRequester(baseUrl: string, fetchFn: typeof fetch = fetch): QaRequester {
  return async (question: string) => {
    const res = await fetchFn(`${baseUrl}/api/v1/qa`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ question }) });
    if (!res.ok) throw new Error(`/api/v1/qa 返回 HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return QaResponseSchema.parse(await res.json());
  };
}

export function formatRefusalReport(report: RefusalEvalReport): string {
  const { overall } = report;
  const { confusion: c, rawConfusion: r, metrics: m, latencyMs: l } = overall;
  const need = overall.negativeCoverage.need_info;
  return [
    `[refusal-eval] 目标=${report.baseUrl} split=${report.split} 样本=${overall.total}（有效=${overall.evaluated}，无LLM跳过=${overall.skippedDueToNoLlm}）`,
    `[refusal-eval] 索引=${report.index.backend ?? 'unknown'} count=${report.index.count ?? 'n/a'} | LLM=${report.llm ? `configured (used=${report.llm.usedCount})` : 'null（跳过 llm_insufficient → n/a）'}`,
    `[refusal-eval] 混淆矩阵（有效）：应拒(TP)=${c.tp}  误拒(FP)=${c.fp}  漏拒(FN)=${c.fn}  正常(TN)=${c.tn}`,
    ...(overall.skippedDueToNoLlm > 0 ? [`[refusal-eval] 混淆矩阵（原始全量）：应拒=${r.tp}  误拒=${r.fp}  漏拒=${r.fn}  正常=${r.tn}`] : []),
    `[refusal-eval] 指标：拒答准确率=${fmtRate(m.refusalAccuracy)} | 误拒率=${fmtRate(m.falseRefusalRate)} | 追问成功率=${need.count === 0 ? '样本不足' : `${fmtRate(m.needInfoSuccessRate)}${need.sufficient ? '' : '（样本不足）'}`}`,
    `[refusal-eval] 判据状态：llm_insufficient=${report.criteria.llm_insufficient} | low_relevance=${report.criteria.low_relevance} | coverage=${report.criteria.coverage}`,
    `[refusal-eval] 负样本覆盖（阈值 ≥${report.minNegativeSamples}）：`,
    ...NEGATIVE_CATEGORIES.map((cat) => { const s = overall.negativeCoverage[cat]; return `  - ${cat.padEnd(14)} ${s.count}/${s.minRequired} | ${s.label} | 命中 ${s.hit}/${s.count} (${s.rate === null ? 'n/a' : s.rate.toFixed(4)})`; }),
    `[refusal-eval] 分项时延(ms)：retrieval=${l.meanRetrievalMs ?? 'n/a'} generate=${l.meanGenerateMs ?? 'n/a'} total=${l.meanTotalMs ?? 'n/a'}（${report.llm ? 'LLM模式' : '降级模式 llm:null'}）`,
  ].join('\n');
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2));
  const golden = loadQaGolden(DEFAULT_QA_PATH);
  const splits = loadQaSplits(DEFAULT_SPLITS_PATH);
  const items = opts.split === 'all' ? golden.items : golden.items.filter((i) => new Set(splits[opts.split] ?? []).has(i.id));
  const health = await probeHealth(opts.baseUrl);
  const { cases, llmActive, llmUsedCount, summary } = await runRefusalEval({
    items, requestQa: createHttpQaRequester(opts.baseUrl), llmConfigured: health.llmConfigured && process.env.LLM_OFF !== '1', minNegativeSamples: opts.minNegativeSamples,
  });
  const manifestPath = path.join(REPO_ROOT, 'data/index/manifest.json');
  const splitSummaries = opts.split === 'all' ? {
    'qa-dev': summarizeRefusalCases(cases.filter((c) => new Set(splits['qa-dev']).has(c.id)), { llmActive, minNegativeSamples: opts.minNegativeSamples }),
    'qa-test': summarizeRefusalCases(cases.filter((c) => new Set(splits['qa-test']).has(c.id)), { llmActive, minNegativeSamples: opts.minNegativeSamples }),
  } : undefined;
  const gitCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
  const report: RefusalEvalReport = {
    gitCommit, generatedAt: new Date().toISOString(),
    command: `pnpm exec tsx scripts/refusal-eval.ts ${process.argv.slice(2).filter((a) => !a.startsWith('--base=')).join(' ')}`.trim(),
    baseUrl: opts.baseUrl, split: opts.split, minNegativeSamples: opts.minNegativeSamples,
    qaGoldenPath: 'data/golden/qa.json', splitsPath: 'data/golden/splits.json', qaGoldenHash: sha256OfFile(DEFAULT_QA_PATH), splitsHash: sha256OfFile(DEFAULT_SPLITS_PATH),
    indexManifestHash: fs.existsSync(manifestPath) ? sha256OfFile(manifestPath) : null,
    index: { backend: health.backend, count: health.count, ok: health.ok }, llm: llmActive ? { configured: true, usedCount: llmUsedCount } : null,
    criteria: { out_of_domain: 'evaluated', no_hit: 'evaluated', need_info: 'evaluated', llm_insufficient: llmActive ? 'evaluated' : 'n/a', low_relevance: 'n/a', coverage: 'n/a' },
    overall: summary, ...(splitSummaries ? { splits: splitSummaries } : {}), cases,
  };
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  if (opts.outputPath) { fs.mkdirSync(path.dirname(path.resolve(REPO_ROOT, opts.outputPath)), { recursive: true }); fs.writeFileSync(path.resolve(REPO_ROOT, opts.outputPath), serialized); }
  const readable = formatRefusalReport(report);
  if (opts.outJson) { console.error(readable); console.log(serialized.trimEnd()); } else console.log(readable);
}
if (process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1])) {
  main().catch((err: unknown) => { console.error('[refusal-eval] 失败:', err instanceof Error ? err.message : String(err)); process.exitCode = 1; });
}
