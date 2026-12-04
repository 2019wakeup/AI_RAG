import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { experimentCommit } from '../golden-eval';

export function delta(baseline: number, variant: number) {
  const change = variant - baseline;
  return { baseline, variant, change, relativeChange: baseline === 0 ? null : change / baseline };
}

export function printDeltas(rows: Record<string, ReturnType<typeof delta>>) {
  console.table(Object.entries(rows).map(([metric, row]) => ({
    metric, baseline: row.baseline, variant: row.variant,
    change: Number(row.change.toFixed(4)), relativeChange: row.relativeChange === null
      ? 'n/a' : `${(row.relativeChange * 100).toFixed(2)}%`,
  })));
}

export function writeAblation(
  destination: string | undefined,
  section: 'embedding' | 'mmr' | 'queryExpansion',
  result: object,
) {
  if (!destination) return;
  const gitCommit = experimentCommit();
  const report = existsSync(destination) ? JSON.parse(readFileSync(destination, 'utf8')) : { gitCommit };
  if (report.gitCommit !== gitCommit) throw new Error('目标报告属于另一份代码版本，请另选输出文件');
  const temporary = `${destination}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify({
      ...report, generatedAt: new Date().toISOString(), [section]: result,
    }, null, 2)}\n`);
    renameSync(temporary, destination);
  } finally {
    rmSync(temporary, { force: true });
  }
}
