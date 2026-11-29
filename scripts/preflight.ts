#!/usr/bin/env tsx
/**
 * 演示预检（T05）：一条命令探清「能不能演示」。
 *
 * 四项探测（顺序执行，任一硬失败即给出可执行建议）：
 *   1. 端口探测    —— 后端端口是否在监听（默认 127.0.0.1:3011）
 *   2. /health     —— 服务存活 + 向量库块数（空库会显式提示 `pnpm build:index`）
 *   3. LLM 探活    —— 区分「未配置」「LLM_OFF=1」「401 鉴权失败」「402 余额不足」「网络不可达」
 *   4. 降级建议    —— LLM 不可用时，给出 `LLM_OFF=1` 的演示口径（检索/引用/拒答不受影响）
 *
 * 退出码约定（与任务卡 T05 验收③一致）：
 *   - 后端可达且向量库非空 → **exit 0**，即便 LLM 余额不足（此时打印「余额不足」，演示走降级）
 *   - 后端不可达 / 向量库为空 → exit 1（这两种情况现场演示一定挂，必须先修）
 *
 * 用法：
 *   pnpm exec tsx scripts/preflight.ts                # 探测默认 3011
 *   PORT=3011 pnpm exec tsx scripts/preflight.ts      # 指定端口
 *   HOST=127.0.0.1 PORT=3011 pnpm exec tsx scripts/preflight.ts
 */
import { createConnection } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type LlmState =
  | 'ok'
  | 'not_configured'
  | 'disabled' /* LLM_OFF=1 */
  | 'insufficient_balance' /* 402 */
  | 'unauthorized' /* 401/403 */
  | 'unreachable' /* 网络/超时 */
  | 'error'; /* 其它非 2xx */

export interface PortProbe {
  host: string;
  port: number;
  reachable: boolean;
  error?: string;
}

export interface HealthProbe {
  ok: boolean;
  status?: number;
  backend?: string;
  count?: number;
  error?: string;
}

export interface LlmProbe {
  state: LlmState;
  status?: number;
  detail?: string;
}

export interface PreflightInput {
  env?: NodeJS.ProcessEnv;
  portProbe?: PortProbe;
  health?: HealthProbe;
  llm?: LlmProbe;
}

export interface PreflightReport {
  port: PortProbe;
  health: HealthProbe;
  llm: LlmProbe;
  advice: string[];
  exitCode: number;
}

/** LLM HTTP 状态码 → 状态分类（纯函数，单测覆盖） */
export function classifyLlmStatus(status: number): LlmState {
  if (status >= 200 && status < 300) return 'ok';
  if (status === 402) return 'insufficient_balance';
  if (status === 401 || status === 403) return 'unauthorized';
  return 'error';
}

/**
 * 退出码策略（纯函数）：
 * 后端可达 & 向量库非空 → 0（LLM 不可用不算硬失败）
 * 其余 → 1（现场一定演示不了）
 */
export function decideExitCode(report: Pick<PreflightReport, 'port' | 'health'>): number {
  if (!report.port.reachable) return 1;
  if (!report.health.ok) return 1;
  return 0;
}

/** 四项探测的「一句话结论」汇总（纯函数，单测覆盖「余额不足」文案） */
export function formatReport(report: PreflightReport): string {
  const L: string[] = [];
  const mark = (b: boolean, ok = '✅', bad = '❌') => (b ? ok : bad);

  // 1) 端口
  L.push(
    `【预检 1/4】端口探测     ${report.port.host}:${report.port.port}  ` +
      (report.port.reachable
        ? `${mark(true)} 已监听`
        : `${mark(false)} 未监听${report.port.error ? `（${report.port.error}）` : ''}`),
  );

  // 2) /health
  if (report.health.ok) {
    L.push(
      `【预检 2/4】/health      ${mark(true)} 服务在线，向量库 backend=${report.health.backend ?? '?'} count=${report.health.count ?? 0}`,
    );
  } else {
    const reason = report.health.error
      ? report.health.error
      : report.health.status
        ? `HTTP ${report.health.status}`
        : '不可达';
    const empty = report.health.count === 0;
    L.push(
      `【预检 2/4】/health      ${mark(false)} ${reason}` + (empty ? '（空库：先执行 pnpm build:index）' : ''),
    );
  }

  // 3) LLM
  const llmText: Record<LlmState, string> = {
    ok: `✅ 可用${report.llm.status ? `（HTTP ${report.llm.status}）` : ''}`,
    not_configured: '⚠️ 未配置 DEEPSEEK_API_KEY',
    disabled: '⚠️ LLM_OFF=1（抽取式降级模式）',
    insufficient_balance: `⚠️ **余额不足**（HTTP 402）`,
    unauthorized: `❌ 鉴权失败（HTTP ${report.llm.status}）`,
    unreachable: '⚠️ 不可达（网络/超时）',
    error: `⚠️ 异常（${report.llm.detail ?? `HTTP ${report.llm.status}`}）`,
  };
  L.push(`【预检 3/4】LLM 探活     ${llmText[report.llm.state]}`);

  // 4) 降级建议
  const llmUsable = report.llm.state === 'ok';
  L.push(
    `【预检 4/4】降级建议     ` +
      (llmUsable
        ? '✅ 可直接演示（LLM 可用）'
        : '以 `LLM_OFF=1` 启动演示：检索 / 引用原文 / 拒答 / 追问全部可用，仅生成文案为抽取式'),
  );

  L.push(
    report.exitCode === 0
      ? '\n预检结论：**可演示**（exit 0）' + (llmUsable ? '' : '；LLM 不可用属预期降级，不影响硬要求')
      : '\n预检结论：**不可演示**（exit 1）——请先按上面的提示修复后端/索引',
  );
  for (const a of report.advice) L.push(`  · ${a}`);
  return L.join('\n');
}

/** 端口探测：TCP 连接成功即视为在监听 */
export function probePort(host: string, port: number, timeoutMs = 1500): Promise<PortProbe> {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port });
    const done = (reachable: boolean, error?: string) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve({ host, port, reachable, ...(error ? { error } : {}) });
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false, 'timeout'));
    socket.once('error', (err: NodeJS.ErrnoException) => done(false, err.code ?? 'ECONNREFUSED'));
  });
}

export function parseHealth(body: unknown): HealthProbe {
  const b = body as
    | {
        vectorStore?: { backend?: string; count?: number; ok?: boolean };
      }
    | null
    | undefined;
  const vs = b?.vectorStore;
  if (!vs) return { ok: false, error: 'health 响应缺少 vectorStore 字段' };
  const count = typeof vs.count === 'number' ? vs.count : 0;
  return { ok: vs.ok === true && count > 0, backend: vs.backend, count };
}

export async function probeHealth(baseUrl: string, timeoutMs = 3000): Promise<HealthProbe> {
  const url = `${baseUrl.replace(/\/+$/, '')}/api/v1/health`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    const body = (await res.json().catch(() => null)) as unknown;
    const parsed = parseHealth(body);
    if (res.status !== 200) return { ...parsed, ok: false, status: res.status };
    return parsed;
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * LLM 探活：不消耗 token 的最小请求（max_tokens=1）。
 * 未配置 / LLM_OFF=1 时不发起网络请求。
 */
export async function probeLlm(env: NodeJS.ProcessEnv = process.env, timeoutMs = 8000): Promise<LlmProbe> {
  if (env.LLM_OFF === '1') return { state: 'disabled' };
  if (!env.DEEPSEEK_API_KEY) return { state: 'not_configured' };
  const base = (env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com').replace(/\/+$/, '');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.DEEPSEEK_API_KEY}` },
      body: JSON.stringify({
        model: env.DEEPSEEK_MODEL || 'deepseek-chat',
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 1,
      }),
    });
    const state = classifyLlmStatus(res.status);
    return { state, status: res.status, ...(state === 'error' ? { detail: await res.text().catch(() => '') } : {}) };
  } catch (err) {
    return { state: 'unreachable', detail: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

export async function runPreflight(
  env: NodeJS.ProcessEnv = process.env,
  overrides: { portProbe?: PortProbe; health?: HealthProbe; llm?: LlmProbe } = {},
): Promise<PreflightReport> {
  const host = env.HOST || '127.0.0.1';
  const port = Number(env.PORT || 3011);
  const baseUrl = env.API_BASE_URL || `http://${host}:${port}`;

  const portProbe = overrides.portProbe ?? (await probePort(host, port));
  const health = overrides.health ?? (portProbe.reachable ? await probeHealth(baseUrl) : { ok: false, error: '端口未监听' });
  const llm = overrides.llm ?? (await probeLlm(env));

  const advice: string[] = [];
  if (!portProbe.reachable) {
    advice.push(
      `先启动后端：PORT=${port} EMBEDDING_MODEL=multilingual-e5-small pnpm -C apps/server dev`,
    );
    advice.push('注意 EMBEDDING_MODEL 必须与建索引时一致，否则报「维度不匹配」');
  } else if (!health.ok && health.count === 0) {
    advice.push('向量库为空：EMBEDDING_MODEL=multilingual-e5-small pnpm build:index -- --rebuild --backend=lancedb');
  }
  if (llm.state === 'insufficient_balance') {
    advice.push('LLM 余额不足（402）：用 LLM_OFF=1 启动，演示改走抽取式降级，报告标 llm: null，不得用 0 分冒充');
  }
  if (llm.state === 'unauthorized') advice.push('DEEPSEEK_API_KEY 无效或过期，请更换密钥或改 LLM_OFF=1');

  const base: PreflightReport = { port: portProbe, health, llm, advice, exitCode: 0 };
  base.exitCode = decideExitCode(base);
  return base;
}

/** 是否以 CLI 方式直接运行（与 validate-corpus / build-index 同款 POSIX + Windows 守卫） */
export function isCliEntry(): boolean {
  const entry = process.argv[1] ?? '';
  return (
    import.meta.url === `file://${entry}` ||
    path.resolve(fileURLToPath(import.meta.url)) === path.resolve(entry)
  );
}

if (isCliEntry()) {
  runPreflight()
    .then((report) => {
      console.log(formatReport(report));
      process.exit(report.exitCode);
    })
    .catch((err: unknown) => {
      console.error('预检执行失败：', err);
      process.exit(1);
    });
}
