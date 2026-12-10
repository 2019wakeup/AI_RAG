import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { CorpusChunk } from '../../packages/contracts/src/index';
import { contentHashOf } from '../../packages/retrieval/src/build';
import { analyzeChunks, detectChunkNoise, DOC_TYPES, formatSummary, generateChunkQualityReport, parseCliArgs, percentile, REPO_ROOT, runCli, stripTimestamp } from '../chunk-quality-report';
import type { ChunkQualityReport, DocType } from '../chunk-quality-report';

const tmpDirs: string[] = [];
afterAll(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });
const makeChunk = (chunkId: string, docId: string, docType: DocType, text: string): CorpusChunk => ({
  schemaVersion: '1', chunkId, text, docType, tags: [],
  provenance: { sourceDocId: docId, contentHash: contentHashOf(text), embeddingModel: 'm', modelVersion: '0', dim: 1, pipelineRev: 't', embeddedAt: '2026-12-05T00:00:00.000Z' },
});

describe('T22·统计口径、OCR 噪声与 CLI 校验', () => {
  it('percentile 与 6 类统计精确计算 count/p50/p95/<30占比/hash重复数', () => {
    expect([percentile([], 0.5), percentile([10, 20, 30, 40, 50], 0.5), percentile([10, 20, 30, 40, 50], 0.95)]).toEqual([0, 30, 50]);
    const dupText = '沥青混合料动稳定度试验结果记录与分析说明'.repeat(6);
    const chunks = [
      makeChunk('k-1:0', 'k-1', 'knowledge', '短块测试只有二十个字左右长度不足三十'),
      makeChunk('s-1:0', 's-1', 'standard', '## jtg-1 车辙要求\n' + '规范正文内容要求车辙动稳定度不小于三千次每毫米。'.repeat(8)),
      makeChunk('l-1:0', 'l-1', 'literature', 'SBS modified asphalt mixture rutting review DOI 10.1000/test'.repeat(3)),
      makeChunk('f-1:0', 'f-1', 'literature-full', dupText), makeChunk('f-2:0', 'f-2', 'literature-full', dupText),
      makeChunk('f-3:0', 'f-3', 'literature-full', '## 1. Intro\nfrag word with\x01 control char and a b c d e f'),
      makeChunk('t-1-0', 't-1', 'table', 'Table 1｜来源：Paper｜' + '<td></td>'.repeat(6) + ' 45.2% '.repeat(25)),
      makeChunk('e-1:0', 'e-1', 'enterprise', '企业胶结料样例 A 级｜高温抗车辙性能提升显著。依据：脱敏样例'),
    ];
    const r = analyzeChunks({
      chunks, corpusPath: 'synthetic', command: 'test', gitCommit: '0'.repeat(40), generatedAt: '2026-12-05T00:00:00.000Z',
      truncatedTablesCount: 1, truncatedTableIds: ['t-1-0'], maxRawTableChars: 1500,
      retrievalGolden: [{ id: 'g1', expectedDocIds: ['s-1', 'k-1'] }], qaGolden: [{ id: 'qa-001', category: 'positive', goldDocIds: ['s-1'] }],
    });
    expect(r.byDocType.map((d) => d.docType)).toEqual([...DOC_TYPES]);
    expect(r.byDocType.find((d) => d.docType === 'knowledge')).toMatchObject({ count: 1, lt30Count: 1, lt30Rate: 1, duplicateChunks: 0 });
    expect(r.byDocType.find((d) => d.docType === 'literature-full')).toMatchObject({ count: 3, uniqueHashes: 2, duplicateChunks: 1, duplicateGroups: 1, ocrNoiseCount: 1 });
    expect(r.duplicates).toMatchObject({ totalDuplicateChunks: 1, groupCount: 1 });
    expect(r.goldenCoverage.byDocType.find((d) => d.docType === 'standard')).toMatchObject({ retrievalGoldenDocs: 1, qaGoldenDocs: 1, qaDocCoverage: 1 });
    expect(r.optimalInterval.t23QualifiedIds).toEqual(['qa-001']);
    expect(r.issues.length).toBeGreaterThanOrEqual(3);
    expect(formatSummary(r)).toContain('总计=8 块');
  });
  it('detectChunkNoise 准确检出 7 类核心 OCR 噪声与 2 类结构噪声，干净块零误报', () => {
    expect(detectChunkNoise({ docType: 'standard', text: '## jtg-d50-5.5.7 车辙要求\n改性沥青混合料动稳定度不小于 2800 次/mm。' }))
      .toEqual({ coreScore: 0, coreFlags: [], midWordCut: false, referenceBoilerplate: false });
    const noisy = detectChunkNoise({ docType: 'literature-full', text: '## References\nfrag \uFFFD \x01 docvortex-page-footnote a b c d e f word- wrap $ $ ' + '<td></td>'.repeat(5) });
    expect(noisy.coreFlags).toEqual(['replacement_char', 'control_char', 'docvortex_tag', 'spaced_letters', 'broken_latex', 'broken_hyphen', 'empty_table_cells']);
    expect([noisy.coreScore, noisy.midWordCut, noisy.referenceBoilerplate]).toEqual([21, true, true]);
  });
  it('parseCliArgs 支持全部参数并拦截非法值', () => {
    expect(parseCliArgs(['--out=docs/experiments/chunk-quality.json', '--sample-size=10', '--check'])).toMatchObject({ outPath: 'docs/experiments/chunk-quality.json', outJson: false, sampleSize: 10, check: true });
    expect(parseCliArgs(['--out=json', '--output=tmp.json'])).toMatchObject({ outJson: true, outPath: 'tmp.json' });
    expect(() => parseCliArgs(['--out='])).toThrow('--out 不能为空');
    expect(() => parseCliArgs(['--sample-size=0'])).toThrow('正整数');
    expect(() => parseCliArgs(['--unknown'])).toThrow('未知参数');
  });
  it('runCli --out 落盘且 --check 二次运行通过（篡改后失败）', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't22-cli-')); tmpDirs.push(dir);
    fs.mkdirSync(path.join(dir, 'standards'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'standards/std-demo.md'), '## demo-1 测试条文\n' + '沥青混合料试验规范条文正文。'.repeat(15), 'utf-8');
    const outFile = path.join(dir, 'out.json');
    try {
      const r1 = await runCli([`--corpus=${dir}`, `--out=${outFile}`]);
      const r2 = await runCli([`--corpus=${dir}`, `--out=${outFile}`, '--check']);
      expect(stripTimestamp(r1)).toEqual(stripTimestamp(r2));
      const tampered = JSON.parse(fs.readFileSync(outFile, 'utf-8')) as ChunkQualityReport;
      tampered.summary.totalChunks = 999;
      fs.writeFileSync(outFile, JSON.stringify(tampered));
      await expect(runCli([`--corpus=${dir}`, `--out=${outFile}`, '--check'])).rejects.toThrow('稳定性检查失败');
    } finally { logSpy.mockRestore(); }
  });
});
describe('T22·真实语料、落盘产物与报告交叉一致性', () => {
  it('真实 data/corpus 精确复现 8,890 块 / 365 文档，二次运行仅时间戳不同', async () => {
    const [r1, r2] = [await generateChunkQualityReport({ generatedAt: '2026-12-05T01:00:00.000Z' }), await generateChunkQualityReport({ generatedAt: '2026-12-05T02:00:00.000Z' })];
    expect(stripTimestamp(r1)).toEqual(stripTimestamp(r2));
    expect(r1.summary).toMatchObject({ totalChunks: 8890, totalDocs: 365, lt30Count: 0 });
    const fp = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'docs/experiments/index-fingerprint.json'), 'utf-8')) as { docTypes: Record<string, number> };
    for (const row of r1.byDocType) expect(row.count).toBe(fp.docTypes[row.docType]);
    expect(r1.issues.length).toBeGreaterThanOrEqual(3);
    expect(r1.optimalInterval.t23QualifiedCount).toBeGreaterThanOrEqual(5);
  });
  it('已落盘 chunk-quality.json、chunk质量报告.md 与 experiments/README.md 口径一致且无绝对路径', () => {
    const jsonRaw = fs.readFileSync(path.join(REPO_ROOT, 'docs/experiments/chunk-quality.json'), 'utf-8');
    const reportRaw = fs.readFileSync(path.join(REPO_ROOT, 'docs/data/chunk质量报告.md'), 'utf-8');
    const readmeRaw = fs.readFileSync(path.join(REPO_ROOT, 'docs/experiments/README.md'), 'utf-8');
    const parsed = JSON.parse(jsonRaw) as ChunkQualityReport;
    expect([parsed.summary.totalChunks, parsed.byDocType.length]).toEqual([8890, 6]);
    expect(parsed.issues.length).toBeGreaterThanOrEqual(3);
    expect(parsed.optimalInterval.t23QualifiedCount).toBeGreaterThanOrEqual(5);
    for (const token of ['8,890', 'p50', 'p95', 'contentHash', 'OCR', 'T23', 'chunk-quality-report.ts']) expect(reportRaw).toContain(token);
    expect(readmeRaw).toContain('chunk-quality.json');
    expect(readmeRaw).toContain('chunk-quality-report.ts');
    for (const raw of [jsonRaw, reportRaw]) expect(/[A-Za-z]:\\|\/Users\/|\/home\//.test(raw)).toBe(false);
  });
});
