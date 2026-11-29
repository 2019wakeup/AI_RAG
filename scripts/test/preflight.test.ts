import { describe, expect, it } from 'vitest';

import {
  classifyLlmStatus,
  decideExitCode,
  formatReport,
  parseHealth,
  runPreflight,
  type HealthProbe,
  type LlmProbe,
  type PortProbe,
} from '../preflight';

/** T05 预检脚本：纯函数与判定策略单测（不联网，探针结果注入）。 */

const portUp: PortProbe = { host: '127.0.0.1', port: 3011, reachable: true };
const portDown: PortProbe = { host: '127.0.0.1', port: 3011, reachable: false, error: 'ECONNREFUSED' };
const healthOk: HealthProbe = { ok: true, status: 200, backend: 'lancedb', count: 8890 };
const healthEmpty: HealthProbe = { ok: false, status: 200, backend: 'lancedb', count: 0 };

describe('classifyLlmStatus：HTTP 状态 → 状态分类', () => {
  it('2xx 视为可用', () => {
    expect(classifyLlmStatus(200)).toBe('ok');
    expect(classifyLlmStatus(204)).toBe('ok');
  });
  it('402 → insufficient_balance（余额不足，区别于其它错误）', () => {
    expect(classifyLlmStatus(402)).toBe('insufficient_balance');
  });
  it('401/403 → unauthorized', () => {
    expect(classifyLlmStatus(401)).toBe('unauthorized');
    expect(classifyLlmStatus(403)).toBe('unauthorized');
  });
  it('其它非 2xx → error', () => {
    expect(classifyLlmStatus(500)).toBe('error');
    expect(classifyLlmStatus(429)).toBe('error');
  });
});

describe('parseHealth：空库必须判为不 ok', () => {
  it('count > 0 且 ok=true → ok', () => {
    const r = parseHealth({ vectorStore: { backend: 'lancedb', count: 8890, ok: true } });
    expect(r.ok).toBe(true);
    expect(r.count).toBe(8890);
    expect(r.backend).toBe('lancedb');
  });
  it('count=0（空库）→ 不 ok，便于提示 pnpm build:index', () => {
    const r = parseHealth({ vectorStore: { backend: 'lancedb', count: 0, ok: false } });
    expect(r.ok).toBe(false);
    expect(r.count).toBe(0);
  });
  it('缺 vectorStore 字段 → 不 ok 且带错误说明', () => {
    const r = parseHealth({ llm: { configured: false } });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('vectorStore');
  });
});

describe('decideExitCode：LLM 不可用不算硬失败，后端/索引问题才算', () => {
  it('端口未监听 → exit 1', () => {
    expect(decideExitCode({ port: portDown, health: { ok: false } })).toBe(1);
  });
  it('空库 → exit 1', () => {
    expect(decideExitCode({ port: portUp, health: healthEmpty })).toBe(1);
  });
  it('后端在线且库非空 → exit 0', () => {
    expect(decideExitCode({ port: portUp, health: healthOk })).toBe(0);
  });
});

describe('formatReport：四项探测与关键文案', () => {
  const llmInsufficient: LlmProbe = { state: 'insufficient_balance', status: 402 };

  it('LLM 402 时打印「余额不足」并给出 LLM_OFF=1 降级建议，结论仍是可演示', () => {
    const report = runPreflightLike(portUp, healthOk, llmInsufficient);
    const text = formatReport(report);
    expect(text).toContain('余额不足');
    expect(text).toContain('LLM_OFF=1');
    expect(text).toContain('【预检 1/4】');
    expect(text).toContain('【预检 2/4】');
    expect(text).toContain('【预检 3/4】');
    expect(text).toContain('【预检 4/4】');
    expect(text).toContain('可演示');
    expect(text).not.toContain('不可演示');
    expect(report.exitCode).toBe(0);
  });

  it('LLM 未配置时提示未配置，且不影响可演示结论', () => {
    const report = runPreflightLike(portUp, healthOk, { state: 'not_configured' });
    const text = formatReport(report);
    expect(text).toContain('未配置 DEEPSEEK_API_KEY');
    expect(report.exitCode).toBe(0);
  });

  it('后端不可达 → 结论为不可演示（exit 1）并给出启动命令', async () => {
    const report = await runPreflight(
      { PORT: '3011', HOST: '127.0.0.1' } as NodeJS.ProcessEnv,
      { portProbe: portDown, health: { ok: false, error: '端口未监听' }, llm: { state: 'disabled' } },
    );
    const text = formatReport(report);
    expect(text).toContain('不可演示');
    expect(report.exitCode).toBe(1);
    expect(report.advice.join(' ')).toContain('pnpm -C apps/server dev');
  });

  it('空库 → 不可演示，并建议 build:index（并强调 EMBEDDING_MODEL 一致性）', async () => {
    const report = await runPreflight(
      { PORT: '3011', HOST: '127.0.0.1' } as NodeJS.ProcessEnv,
      { portProbe: portUp, health: healthEmpty, llm: { state: 'disabled' } },
    );
    expect(report.exitCode).toBe(1);
    expect(formatReport(report)).toContain('空库');
    expect(report.advice.join(' ')).toContain('build:index');
  });
});

describe('runPreflight：注入探针时不发网络请求', () => {
  it('后端在线 + LLM 402 → exit 0，且建议里含 402 处置口径', async () => {
    const report = await runPreflight(
      { PORT: '3011' } as NodeJS.ProcessEnv,
      { portProbe: portUp, health: healthOk, llm: { state: 'insufficient_balance', status: 402 } },
    );
    expect(report.exitCode).toBe(0);
    expect(report.advice.join(' ')).toContain('LLM_OFF=1');
    expect(report.advice.join(' ')).toContain('llm: null');
  });

  it('LLM_OFF=1 时不发起 LLM 请求（状态直接为 disabled）', async () => {
    const report = await runPreflight(
      { PORT: '3011', LLM_OFF: '1' } as NodeJS.ProcessEnv,
      { portProbe: portUp, health: healthOk },
    );
    expect(report.llm.state).toBe('disabled');
    expect(report.exitCode).toBe(0);
  });
});

/** 便于测试 formatReport 内部构造：与 runPreflight 同款退出码策略。 */
function runPreflightLike(port: PortProbe, health: HealthProbe, llm: LlmProbe) {
  const base = { port, health, llm, advice: [] as string[], exitCode: 0 };
  base.exitCode = decideExitCode(base);
  if (llm.state === 'insufficient_balance') {
    base.advice.push('LLM 余额不足（402）：用 LLM_OFF=1 启动，演示改走抽取式降级');
  }
  return base;
}
