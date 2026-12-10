/**
 * chunk 质量报告脚本（T22）：只读切块 6 类语料，输出块长分布、contentHash 重复、OCR 噪声抽样、
 * 语料 × 金标覆盖矩阵、质量问题诊断与 T23 优质区间反向核验。
 * 用法：pnpm exec tsx scripts/chunk-quality-report.ts [--out=路径|json] [--output=路径] [--corpus=目录] [--sample-size=15] [--check]
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CorpusChunk } from '../packages/contracts/src/index';
import { buildIndex } from '../packages/retrieval/src/build';
import type { EmbedderLike } from '../packages/retrieval/src/build';
import type { VectorStore } from '../packages/retrieval/src/types';

export const DOC_TYPES = ['knowledge', 'standard', 'literature', 'literature-full', 'table', 'enterprise'] as const;
export type DocType = (typeof DOC_TYPES)[number];
export const ORIGINAL_DOC_TYPES: readonly DocType[] = ['standard', 'literature-full', 'table'];
export const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
export const DEFAULT_CORPUS_DIR = path.join(REPO_ROOT, 'data/corpus');
export const DEFAULT_RETRIEVAL_GOLDEN = path.join(REPO_ROOT, 'data/golden/golden.json');
export const DEFAULT_QA_GOLDEN = path.join(REPO_ROOT, 'data/golden/qa.json');
const USAGE = '用法：pnpm exec tsx scripts/chunk-quality-report.ts [--out=路径|json] [--output=路径] [--corpus=目录] [--sample-size=15] [--check]';
export interface DocTypeQualityRow { docType: DocType; docCount: number; count: number; min: number; p50: number; p95: number; max: number; mean: number; lt30Count: number; lt30Rate: number; lt50Count: number; lt100Count: number; uniqueHashes: number; duplicateChunks: number; duplicateRate: number; duplicateGroups: number; ocrNoiseCount: number; ocrNoiseRate: number; }
export interface DuplicateGroup { hashPrefix: string; count: number; docTypes: DocType[]; chunkIds: string[]; preview: string; }
export interface OcrNoiseSample { chunkId: string; docId: string; docType: DocType; length: number; score: number; flags: string[]; preview: string; }
export interface GoldenCoverageRow { docType: DocType; corpusDocs: number; corpusChunks: number; retrievalGoldenDocs: number; retrievalGoldenQueries: number; retrievalDocCoverage: number; qaGoldenDocs: number; qaGoldenQueries: number; qaDocCoverage: number; }
export interface QaOptimalCheckRow { id: string; goldDocIds: string[]; docTypes: DocType[]; totalChunks: number; optimalChunks: number; optimalRate: number; medianChars: number; qualified: boolean; }
export interface QualityIssue { id: string; severity: 'high' | 'medium' | 'low'; title: string; metric: string; affectedCount: number; affectedRate: number; sampleChunkIds: string[]; recommendation: string; }
export interface ChunkQualityReport {
  schemaVersion: '1'; gitCommit: string; generatedAt: string; command: string; corpusPath: string; quantileMethod: 'nearest-rank (ceil(p * n) - 1)';
  summary: { totalDocs: number; totalChunks: number; uniqueHashes: number; duplicateChunks: number; duplicateRate: number; lt30Count: number; lt30Rate: number; litFullPreFilterLt30Dropped: number; truncatedTablesCount: number; truncatedTablesRate: number; maxRawTableChars: number; };
  byDocType: DocTypeQualityRow[]; duplicates: { totalDuplicateChunks: number; groupCount: number; groups: DuplicateGroup[]; };
  ocrNoise: { coreNoiseChunks: number; coreNoiseRate: number; ruleCounts: Record<string, number>; structuralCounts: { midWordCut: number; referenceBoilerplate: number; short30to49: number; tableTruncated1200: number }; samples: OcrNoiseSample[]; };
  goldenCoverage: { retrievalQueries: number; qaPositiveQueries: number; byDocType: GoldenCoverageRow[]; };
  optimalInterval: { criteria: { docTypes: readonly DocType[]; minChars: number; maxChars: number; uniqueHash: true; coreOcrScore: 0; excludeStructuralNoise: true }; corpusOptimalChunks: number; corpusOptimalRate: number; originalOptimalRate: number; t23PositiveChecked: number; t23QualifiedCount: number; t23QualifiedIds: string[]; t23Samples: QaOptimalCheckRow[]; };
  issues: QualityIssue[];
}
export interface CliOptions { outPath?: string; outJson: boolean; corpusDir: string; sampleSize: number; check: boolean; }
const round4 = (v: number): number => Number(v.toFixed(4));
const safeDiv = (num: number, den: number): number => (den === 0 ? 0 : round4(num / den));
const toPreview = (s: string, max = 120): string => s.replace(/\s+/g, ' ').trim().slice(0, max);
export const percentile = (sorted: readonly number[], p: number): number => (sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))]);

const CORE_OCR_RULES: ReadonlyArray<{ id: string; weight: number; test: (text: string) => boolean }> = [
  { id: 'replacement_char', weight: 5, test: (t) => t.includes('\uFFFD') },
  { id: 'control_char', weight: 4, test: (t) => /[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(t) },
  { id: 'docvortex_tag', weight: 3, test: (t) => /docvortex-/i.test(t) },
  { id: 'spaced_letters', weight: 3, test: (t) => /\b(?:[A-Za-z]\s){4,}[A-Za-z]\b/.test(t) },
  { id: 'broken_latex', weight: 2, test: (t) => /\$\s*\$|\\[a-zA-Z]+\{[^}\n]{0,80}$/.test(t) },
  { id: 'broken_hyphen', weight: 2, test: (t) => /[A-Za-z]{2,}-\s+[a-z]{2,}/.test(t) },
  { id: 'empty_table_cells', weight: 2, test: (t) => (t.match(/<td>\s*<\/td>/g)?.length ?? 0) >= 5 },
];
const MID_WORD_CUT_RE = /^##\s+[^\n]+\n[a-z]{2,}\b/;
const REF_BOILERPLATE_RE = /^##\s*(?:References|Bibliography|Acknowledgements?|Funding|Author Contributions|Data Availability|Declaration of Competing Interest)\b/i;

export function detectChunkNoise(chunk: Pick<CorpusChunk, 'docType' | 'text'>): { coreScore: number; coreFlags: string[]; midWordCut: boolean; referenceBoilerplate: boolean; } {
  const coreFlags: string[] = []; let coreScore = 0;
  for (const r of CORE_OCR_RULES) if (r.test(chunk.text)) { coreFlags.push(r.id); coreScore += r.weight; }
  return { coreScore, coreFlags, midWordCut: chunk.docType === 'literature-full' && MID_WORD_CUT_RE.test(chunk.text), referenceBoilerplate: chunk.docType === 'literature-full' && REF_BOILERPLATE_RE.test(chunk.text) };
}

export async function collectCorpusChunks(corpusDir: string): Promise<CorpusChunk[]> {
  const captured: CorpusChunk[] = [], tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chunk-quality-'));
  const store: VectorStore = { async add(chunks) { captured.push(...chunks); }, async delete() {}, async search() { return []; }, async stats() { return { count: captured.length, docTypes: {}, backend: 'memory' }; }, async rebuild() { captured.length = 0; } };
  const embedder: EmbedderLike = { dim: 1, modelName: 'chunk-quality-noop', modelVersion: '0', async embed(texts) { return texts.map(() => [0]); } };
  try { await buildIndex({ corpusDir, store, embedder, rebuild: true, manifestPath: path.join(tmpDir, 'manifest.json'), pipelineRev: 'quality' }); } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
  const order = new Map(DOC_TYPES.map((t, i) => [t, i]));
  return captured.sort((a, b) => (order.get(a.docType) ?? 99) - (order.get(b.docType) ?? 99) || a.chunkId.localeCompare(b.chunkId));
}

async function countPreFilterDroppedLt30(corpusDir: string): Promise<number> {
  const litDir = path.join(corpusDir, 'literature-full'), rulesFile = path.join(corpusDir, 'cleaning-rules.json');
  if (!fs.existsSync(litDir) || !fs.existsSync(rulesFile)) return 0;
  const minChars = Number((JSON.parse(fs.readFileSync(rulesFile, 'utf-8')) as { minChunkChars?: unknown }).minChunkChars ?? 10);
  if (!Number.isInteger(minChars) || minChars <= 10) return 0;
  const tmpCorpus = fs.mkdtempSync(path.join(os.tmpdir(), 'chunk-prefilter-'));
  try { fs.cpSync(litDir, path.join(tmpCorpus, 'literature-full'), { recursive: true }); return (await collectCorpusChunks(tmpCorpus)).filter((c) => c.text.length < minChars).length; } finally { fs.rmSync(tmpCorpus, { recursive: true, force: true }); }
}

function inspectTableTruncation(corpusDir: string): { truncated: number; maxRaw: number; truncatedIds: string[] } {
  const file = path.join(corpusDir, 'tables/tables.json');
  if (!fs.existsSync(file)) return { truncated: 0, maxRaw: 0, truncatedIds: [] };
  const rows = JSON.parse(fs.readFileSync(file, 'utf-8')) as Array<{ id?: string; markdown?: string }>;
  let truncated = 0, maxRaw = 0; const truncatedIds: string[] = [];
  for (const r of rows) { const len = r.markdown?.length ?? 0; if (len > 1200) { truncated++; if (r.id) truncatedIds.push(r.id); } if (len > maxRaw) maxRaw = len; }
  return { truncated, maxRaw, truncatedIds: truncatedIds.sort() };
}

export function analyzeChunks(opts: {
  chunks: readonly CorpusChunk[]; corpusPath: string; command: string; gitCommit: string; generatedAt: string;
  litFullPreFilterLt30Dropped?: number; truncatedTablesCount?: number; truncatedTableIds?: readonly string[]; maxRawTableChars?: number;
  retrievalGolden?: ReadonlyArray<{ id: string; expectedDocIds: string[] }>; qaGolden?: ReadonlyArray<{ id: string; category: string; goldDocIds: string[] }>; sampleSize?: number;
}): ChunkQualityReport {
  const sampleSize = opts.sampleSize ?? 15, globalHashMap = new Map<string, CorpusChunk[]>(), noiseMap = new Map<string, ReturnType<typeof detectChunkNoise>>();
  const ruleCounts: Record<string, number> = Object.fromEntries(CORE_OCR_RULES.map((r) => [r.id, 0]));
  let midWordCut = 0, referenceBoilerplate = 0, short30to49 = 0;
  for (const c of opts.chunks) {
    const arr = globalHashMap.get(c.provenance.contentHash); if (arr) arr.push(c); else globalHashMap.set(c.provenance.contentHash, [c]);
    const n = detectChunkNoise(c); noiseMap.set(c.chunkId, n);
    for (const f of n.coreFlags) ruleCounts[f] = (ruleCounts[f] ?? 0) + 1;
    if (n.midWordCut) midWordCut++; if (n.referenceBoilerplate) referenceBoilerplate++; if (c.text.length >= 30 && c.text.length < 50) short30to49++;
  }
  const byDocType: DocTypeQualityRow[] = DOC_TYPES.map((docType) => {
    const list = opts.chunks.filter((c) => c.docType === docType), lens = list.map((c) => c.text.length).sort((a, b) => a - b), hMap = new Map<string, number>(); let ocrCount = 0;
    for (const c of list) { hMap.set(c.provenance.contentHash, (hMap.get(c.provenance.contentHash) ?? 0) + 1); if ((noiseMap.get(c.chunkId)?.coreScore ?? 0) > 0) ocrCount++; }
    const lt30Count = lens.filter((x) => x < 30).length, dupChunks = list.length - hMap.size;
    return { docType, docCount: new Set(list.map((c) => c.provenance.sourceDocId)).size, count: list.length, min: lens[0] ?? 0, p50: percentile(lens, 0.5), p95: percentile(lens, 0.95), max: lens[lens.length - 1] ?? 0, mean: list.length === 0 ? 0 : round4(lens.reduce((a, b) => a + b, 0) / list.length), lt30Count, lt30Rate: safeDiv(lt30Count, list.length), lt50Count: lens.filter((x) => x < 50).length, lt100Count: lens.filter((x) => x < 100).length, uniqueHashes: hMap.size, duplicateChunks: dupChunks, duplicateRate: safeDiv(dupChunks, list.length), duplicateGroups: [...hMap.values()].filter((v) => v > 1).length, ocrNoiseCount: ocrCount, ocrNoiseRate: safeDiv(ocrCount, list.length) };
  });
  const duplicateGroups: DuplicateGroup[] = [...globalHashMap.entries()].filter(([, arr]) => arr.length > 1)
    .map(([hash, arr]) => ({ hashPrefix: hash.slice(0, 12), count: arr.length, docTypes: [...new Set(arr.map((x) => x.docType))].sort() as DocType[], chunkIds: arr.map((x) => x.chunkId).sort(), preview: toPreview(arr[0].text) }))
    .sort((a, b) => b.count - a.count || a.hashPrefix.localeCompare(b.hashPrefix));
  const coreNoiseSamples: OcrNoiseSample[] = opts.chunks.flatMap((c) => {
    const n = noiseMap.get(c.chunkId)!;
    return n.coreScore > 0 ? [{ chunkId: c.chunkId, docId: c.provenance.sourceDocId, docType: c.docType, length: c.text.length, score: n.coreScore, flags: n.coreFlags, preview: toPreview(c.text) }] : [];
  }).sort((a, b) => b.score - a.score || a.chunkId.localeCompare(b.chunkId));
  const pickedSamples: OcrNoiseSample[] = [], docCap = new Map<string, number>();
  for (const s of coreNoiseSamples) { if (pickedSamples.length >= sampleSize) break; const seen = docCap.get(s.docId) ?? 0; if (seen < 2) { pickedSamples.push(s); docCap.set(s.docId, seen + 1); } }
  for (const s of coreNoiseSamples) { if (pickedSamples.length >= sampleSize) break; if (!pickedSamples.includes(s)) pickedSamples.push(s); }

  const docToType = new Map<string, DocType>(), chunksByDoc = new Map<string, CorpusChunk[]>();
  for (const c of opts.chunks) { docToType.set(c.provenance.sourceDocId, c.docType); const arr = chunksByDoc.get(c.provenance.sourceDocId); if (arr) arr.push(c); else chunksByDoc.set(c.provenance.sourceDocId, [c]); }
  const retGolden = opts.retrievalGolden ?? [], qaPos = (opts.qaGolden ?? []).filter((q) => q.category === 'positive');
  const goldenRows: GoldenCoverageRow[] = byDocType.map((row) => {
    const rDocs = new Set<string>(), qDocs = new Set<string>(); let rQueries = 0, qQueries = 0;
    for (const g of retGolden) { const m = g.expectedDocIds.filter((id) => docToType.get(id) === row.docType); if (m.length > 0) { rQueries++; m.forEach((id) => rDocs.add(id)); } }
    for (const q of qaPos) { const m = q.goldDocIds.filter((id) => docToType.get(id) === row.docType); if (m.length > 0) { qQueries++; m.forEach((id) => qDocs.add(id)); } }
    return { docType: row.docType, corpusDocs: row.docCount, corpusChunks: row.count, retrievalGoldenDocs: rDocs.size, retrievalGoldenQueries: rQueries, retrievalDocCoverage: safeDiv(rDocs.size, row.docCount), qaGoldenDocs: qDocs.size, qaGoldenQueries: qQueries, qaDocCoverage: safeDiv(qDocs.size, row.docCount) };
  });
  const isOptimal = (c: CorpusChunk): boolean => {
    const n = noiseMap.get(c.chunkId)!;
    return ORIGINAL_DOC_TYPES.includes(c.docType) && c.text.length >= 150 && c.text.length <= 1200 && (globalHashMap.get(c.provenance.contentHash)?.length ?? 0) === 1 && n.coreScore === 0 && !n.midWordCut && !n.referenceBoilerplate;
  };
  const corpusOptimalChunks = opts.chunks.filter(isOptimal).length, originalChunks = opts.chunks.filter((c) => ORIGINAL_DOC_TYPES.includes(c.docType)).length;
  const t23Samples: QaOptimalCheckRow[] = qaPos.map((q) => {
    const docChunks = q.goldDocIds.flatMap((id) => chunksByDoc.get(id) ?? []), optCount = docChunks.filter(isOptimal).length;
    const lens = docChunks.map((c) => c.text.length).sort((a, b) => a - b), rate = safeDiv(optCount, docChunks.length);
    return { id: q.id, goldDocIds: q.goldDocIds, docTypes: [...new Set(docChunks.map((c) => c.docType))].sort() as DocType[], totalChunks: docChunks.length, optimalChunks: optCount, optimalRate: rate, medianChars: percentile(lens, 0.5), qualified: optCount > 0 && rate >= 0.8 };
  });
  const totalChunks = opts.chunks.length, totalDocs = byDocType.reduce((a, r) => a + r.docCount, 0), dupTotal = totalChunks - globalHashMap.size, lt30Total = byDocType.reduce((a, r) => a + r.lt30Count, 0);
  const tableRow = byDocType.find((r) => r.docType === 'table')!, litFullRow = byDocType.find((r) => r.docType === 'literature-full')!, truncTables = opts.truncatedTablesCount ?? 0;
  const issues: QualityIssue[] = [];
  if (midWordCut > 0) issues.push({ id: 'Q1-hard-cut-mid-word', severity: 'high', title: 'literature-full 600 字无重叠硬切导致断词起头', metric: 'midWordCut / literature-full', affectedCount: midWordCut, affectedRate: safeDiv(midWordCut, litFullRow.count), sampleChunkIds: opts.chunks.filter((c) => noiseMap.get(c.chunkId)?.midWordCut).slice(0, 5).map((c) => c.chunkId), recommendation: '在 packages/retrieval/src/build.ts 的 packParagraphs 超长分段处改为按句号/空格边界回退切分并增加 50–80 字 overlap（需按冻结窗由 A 重建索引）。' });
  if (referenceBoilerplate > 0) issues.push({ id: 'Q2-reference-boilerplate', severity: 'high', title: '参考文献与声明章节占比高，稀释正文信号', metric: 'referenceBoilerplate / literature-full', affectedCount: referenceBoilerplate, affectedRate: safeDiv(referenceBoilerplate, litFullRow.count), sampleChunkIds: opts.chunks.filter((c) => noiseMap.get(c.chunkId)?.referenceBoilerplate).slice(0, 5).map((c) => c.chunkId), recommendation: '全文切块前过滤 References / Acknowledgements / Declaration of Competing Interest 等非证据尾注章节，减少 ~21% 无效索引块并稳定 BM25 IDF。' });
  if (coreNoiseSamples.length > 0) issues.push({ id: 'Q3-ocr-parser-noise', severity: 'high', title: 'MinerU OCR 拆字乱码、控制符与解析器脚注残留', metric: 'coreNoiseChunks / totalChunks', affectedCount: coreNoiseSamples.length, affectedRate: safeDiv(coreNoiseSamples.length, totalChunks), sampleChunkIds: pickedSamples.slice(0, 5).map((s) => s.chunkId), recommendation: '清洗控制符/替换符、剥离 docvortex-page-footnote HTML 脚注标签、合并 PDF 断行连字符，并对公式块按 $$ 边界保持完整。' });
  if (truncTables > 0) issues.push({ id: 'Q4-table-truncation-1200', severity: 'medium', title: '定量表格 1,200 字硬截断导致大表数据缺失与标签未闭合', metric: 'truncatedTables / table', affectedCount: truncTables, affectedRate: safeDiv(truncTables, tableRow.count), sampleChunkIds: (opts.truncatedTableIds ?? []).slice(0, 5), recommendation: '超过 1,200 字的大表改为按行组拆分为多块（每块保留表头与表题），避免截断尾行与 HTML <tr>/<td> 未闭合。' });
  if (dupTotal > 0) issues.push({ id: 'Q5-duplicate-content-hash', severity: 'medium', title: '跨文档 contentHash 重复（期刊免责模板与重复入库表格）', metric: 'duplicateChunks / totalChunks', affectedCount: dupTotal, affectedRate: safeDiv(dupTotal, totalChunks), sampleChunkIds: duplicateGroups.slice(0, 5).flatMap((g) => g.chunkIds.slice(0, 2)), recommendation: '对 tables.json 按 contentHash/表题去重（剔除重复收录的同论文表格如 table-001 与 table-069），并在入库前剔除 MDPI/Elsevier 固定声明模板。' });
  if (issues.length < 3 && short30to49 > 0) issues.push({ id: 'Q6-short-30-49-chunks', severity: 'low', title: '30–49 字极短块信息密度偏低', metric: 'short30to49 / totalChunks', affectedCount: short30to49, affectedRate: safeDiv(short30to49, totalChunks), sampleChunkIds: opts.chunks.filter((c) => c.text.length >= 30 && c.text.length < 50).slice(0, 5).map((c) => c.chunkId), recommendation: '合并 <50 字残句至相邻段落或提高 minChunkChars 阈值，并对 enterprise 极简条目补齐材料规格描述。' });

  return {
    schemaVersion: '1', gitCommit: opts.gitCommit, generatedAt: opts.generatedAt, command: opts.command, corpusPath: opts.corpusPath, quantileMethod: 'nearest-rank (ceil(p * n) - 1)',
    summary: { totalDocs, totalChunks, uniqueHashes: globalHashMap.size, duplicateChunks: dupTotal, duplicateRate: safeDiv(dupTotal, totalChunks), lt30Count: lt30Total, lt30Rate: safeDiv(lt30Total, totalChunks), litFullPreFilterLt30Dropped: opts.litFullPreFilterLt30Dropped ?? 0, truncatedTablesCount: truncTables, truncatedTablesRate: safeDiv(truncTables, tableRow.count), maxRawTableChars: opts.maxRawTableChars ?? 0 },
    byDocType, duplicates: { totalDuplicateChunks: dupTotal, groupCount: duplicateGroups.length, groups: duplicateGroups },
    ocrNoise: { coreNoiseChunks: coreNoiseSamples.length, coreNoiseRate: safeDiv(coreNoiseSamples.length, totalChunks), ruleCounts, structuralCounts: { midWordCut, referenceBoilerplate, short30to49, tableTruncated1200: truncTables }, samples: pickedSamples },
    goldenCoverage: { retrievalQueries: retGolden.length, qaPositiveQueries: qaPos.length, byDocType: goldenRows },
    optimalInterval: { criteria: { docTypes: ORIGINAL_DOC_TYPES, minChars: 150, maxChars: 1200, uniqueHash: true, coreOcrScore: 0, excludeStructuralNoise: true }, corpusOptimalChunks, corpusOptimalRate: safeDiv(corpusOptimalChunks, totalChunks), originalOptimalRate: safeDiv(corpusOptimalChunks, originalChunks), t23PositiveChecked: t23Samples.length, t23QualifiedCount: t23Samples.filter((s) => s.qualified).length, t23QualifiedIds: t23Samples.filter((s) => s.qualified).map((s) => s.id), t23Samples },
    issues,
  };
}

export async function generateChunkQualityReport(opts: { corpusDir?: string; retrievalGoldenPath?: string; qaGoldenPath?: string; sampleSize?: number; command?: string; gitCommit?: string; generatedAt?: string; } = {}): Promise<ChunkQualityReport> {
  const corpusDir = opts.corpusDir ?? DEFAULT_CORPUS_DIR, [chunks, droppedLt30] = await Promise.all([collectCorpusChunks(corpusDir), countPreFilterDroppedLt30(corpusDir)]);
  const retPath = opts.retrievalGoldenPath ?? DEFAULT_RETRIEVAL_GOLDEN, qaPath = opts.qaGoldenPath ?? DEFAULT_QA_GOLDEN;
  const retrievalGolden = fs.existsSync(retPath) ? (JSON.parse(fs.readFileSync(retPath, 'utf-8')) as Array<{ id: string; expectedDocIds: string[] }>) : [];
  const qaGolden = fs.existsSync(qaPath) ? ((JSON.parse(fs.readFileSync(qaPath, 'utf-8')) as { items: Array<{ id: string; category: string; goldDocIds: string[] }> }).items ?? []) : [];
  const tbl = inspectTableTruncation(corpusDir), relCorpus = path.relative(REPO_ROOT, corpusDir).replace(/\\/g, '/');
  const corpusPath = relCorpus.startsWith('..') ? path.basename(corpusDir) : relCorpus || 'data/corpus';
  const gitCommit = opts.gitCommit ?? (() => { try { return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim(); } catch { return 'unknown'; } })();
  return analyzeChunks({ chunks, corpusPath, gitCommit, generatedAt: opts.generatedAt ?? new Date().toISOString(), command: opts.command ?? 'pnpm exec tsx scripts/chunk-quality-report.ts --out=docs/experiments/chunk-quality.json', litFullPreFilterLt30Dropped: droppedLt30, truncatedTablesCount: tbl.truncated, truncatedTableIds: tbl.truncatedIds, maxRawTableChars: tbl.maxRaw, retrievalGolden, qaGolden, sampleSize: opts.sampleSize });
}

export const stripTimestamp = (report: ChunkQualityReport): Omit<ChunkQualityReport, 'generatedAt'> => { const { generatedAt: _g, ...stable } = report; return stable; };

export function parseCliArgs(args: readonly string[]): CliOptions {
  let outPath: string | undefined, outJson = false, corpusDir = DEFAULT_CORPUS_DIR, sampleSize = 15, check = false;
  for (const arg of args) {
    if (arg === '--out=json') outJson = true;
    else if (arg.startsWith('--out=')) { outPath = arg.slice(6); if (!outPath) throw new Error(`--out 不能为空\n${USAGE}`); }
    else if (arg.startsWith('--output=')) { outPath = arg.slice(9); if (!outPath) throw new Error(`--output 不能为空\n${USAGE}`); }
    else if (arg.startsWith('--corpus=')) corpusDir = path.resolve(REPO_ROOT, arg.slice(9));
    else if (arg.startsWith('--sample-size=')) { sampleSize = Number(arg.slice(14)); if (!Number.isInteger(sampleSize) || sampleSize < 1) throw new Error(`--sample-size 需为正整数\n${USAGE}`); }
    else if (arg === '--check') check = true;
    else throw new Error(`未知参数: ${arg}\n${USAGE}`);
  }
  return { ...(outPath ? { outPath } : {}), outJson, corpusDir, sampleSize, check };
}

export function formatSummary(r: ChunkQualityReport): string {
  return [
    `[chunk-quality] 总计=${r.summary.totalChunks} 块 / ${r.summary.totalDocs} 文档 | 唯一Hash=${r.summary.uniqueHashes} | 重复=${r.summary.duplicateChunks} (${(r.summary.duplicateRate * 100).toFixed(2)}%)`,
    `[chunk-quality] <30字=${r.summary.lt30Count} (${(r.summary.lt30Rate * 100).toFixed(2)}%，T15 已过滤 ${r.summary.litFullPreFilterLt30Dropped} 碎块) | 核心OCR噪声=${r.ocrNoise.coreNoiseChunks} (${(r.ocrNoise.coreNoiseRate * 100).toFixed(2)}%) | 表格1200截断=${r.summary.truncatedTablesCount}`,
    ...r.byDocType.map((d) => `  - ${d.docType.padEnd(16)} count=${String(d.count).padStart(4)} p50=${String(d.p50).padStart(4)} p95=${String(d.p95).padStart(4)} <30=${d.lt30Count}(${(d.lt30Rate * 100).toFixed(2)}%) dup=${d.duplicateChunks}`),
    `[chunk-quality] 优质区间=${r.optimalInterval.corpusOptimalChunks}/${r.summary.totalChunks} | T23正样本达标=${r.optimalInterval.t23QualifiedCount}/${r.optimalInterval.t23PositiveChecked} | 识别问题=${r.issues.length} 条`,
  ].join('\n');
}

export async function runCli(args: readonly string[]): Promise<ChunkQualityReport> {
  const opts = parseCliArgs(args), rawArgs = args.filter((a) => !a.startsWith('--corpus=') && a !== '--check');
  const report = await generateChunkQualityReport({ corpusDir: opts.corpusDir, sampleSize: opts.sampleSize, command: `pnpm exec tsx scripts/chunk-quality-report.ts${rawArgs.length ? ` ${rawArgs.join(' ')}` : ''}` });
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  if (opts.outPath) {
    const absOut = path.resolve(REPO_ROOT, opts.outPath);
    if (opts.check) {
      const prev = JSON.parse(fs.readFileSync(absOut, 'utf-8')) as ChunkQualityReport;
      const norm = (x: ChunkQualityReport) => ({ ...stripTimestamp(x), gitCommit: '' });
      if (JSON.stringify(norm(prev)) !== JSON.stringify(norm(report))) throw new Error(`稳定性检查失败：除 generatedAt 外与 ${opts.outPath} 不一致`);
      console.log(`[chunk-quality] --check 通过：与 ${opts.outPath} 除 generatedAt 外数据逐字一致`);
      return report;
    }
    fs.mkdirSync(path.dirname(absOut), { recursive: true });
    fs.writeFileSync(absOut, serialized);
  }
  const summary = formatSummary(report);
  if (opts.outJson) { console.error(summary); console.log(serialized.trimEnd()); } else console.log(summary);
  return report;
}
if (process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1])) {
  runCli(process.argv.slice(2)).catch((err: unknown) => { console.error('[chunk-quality] 失败:', err instanceof Error ? err.message : String(err)); process.exitCode = 1; });
}
