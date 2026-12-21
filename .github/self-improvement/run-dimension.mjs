#!/usr/bin/env node
/**
 * autojump validation runner.
 *
 * Installed into the target repository and executed once per matrix dimension.
 * The dimension set is chosen per change by the AI plan stage and arrives via
 * environment variables (JUMP_DIMENSION_COMMAND etc., with pre-rename
 * MERGELENS_* names still honoured); the config file's
 * `dimensions` array and legacy fixed keys are the fallback. Zero dependencies.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// Dimension normalization — one contract, two consumers (the workflow's
// pick job and this runner). The runner must be a single self-contained
// file: target repositories only receive .github/self-improvement/, so
// importing src/lib from here breaks every deployed copy (learned the hard
// way: sparse-checkout has no src/, external repos have none at all).
// Keep this block byte-identical to src/lib/self-improvement-dimensions.js;
// tests/self-improvement-dimensions.test.js executes both copies against
// the same cases and fails when they drift.
const LEGACY_DIMENSION_KEYS = ['effect', 'performance', 'stability', 'usability'];

/** A finite positive number (strings accepted — env vars arrive as text).
 * `undefined`/`null`/empty mean "field not set" and return null — NOT 0,
 * which would otherwise sneak through failureRate's [0,1] range check.
 */
function positiveNumber(value) {
  if (value === undefined || value === null) return null;
  const parsed = typeof value === 'number' ? value : Number(String(value).trim());
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/** A failure-rate threshold: number in [0, 1]. */
function failureRate(value) {
  if (value === undefined || value === null) return null;
  const parsed = typeof value === 'number' ? value : Number(String(value).trim());
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : null;
}

function normalizeTimeout(value) {
  const parsed = positiveNumber(value);
  return parsed === null ? null : Math.min(120, Math.max(1, Math.round(parsed)));
}

function normalizeDimensionList(raw, { maxDimensions = 12 } = {}) {
  const issues = [];
  if (raw === null || raw === undefined) return { dimensions: [], issues };
  if (!Array.isArray(raw)) {
    return { dimensions: [], issues: ['dimensions 不是数组，已忽略'] };
  }
  const seen = new Set();
  const dimensions = [];
  for (const [index, entry] of raw.entries()) {
    if (dimensions.length >= maxDimensions) {
      issues.push(`维度数量超过 ${maxDimensions}，多余的已忽略`);
      break;
    }
    const key = typeof entry?.key === 'string' ? entry.key.trim().toLowerCase() : '';
    if (!entry || typeof entry !== 'object' || !key) {
      issues.push(`第 ${index + 1} 个维度缺少 key，已忽略`);
      continue;
    }
    if (seen.has(key)) {
      issues.push(`维度 ${key} 重复，已忽略后一条`);
      continue;
    }
    seen.add(key);
    const budgetMs = positiveNumber(entry.budget_ms);
    const maxFailureRate = failureRate(entry.max_failure_rate);
    const timeoutMinutes = normalizeTimeout(entry.timeout_minutes);
    if (entry.budget_ms !== undefined && entry.budget_ms !== null && budgetMs === null) {
      issues.push(`维度 ${key} 的 budget_ms 非法（${JSON.stringify(entry.budget_ms)}），已忽略`);
    }
    if (entry.max_failure_rate !== undefined && entry.max_failure_rate !== null && maxFailureRate === null) {
      issues.push(`维度 ${key} 的 max_failure_rate 非法（${JSON.stringify(entry.max_failure_rate)}），已忽略`);
    }
    if (entry.timeout_minutes !== undefined && entry.timeout_minutes !== null && timeoutMinutes === null) {
      issues.push(`维度 ${key} 的 timeout_minutes 非法（${JSON.stringify(entry.timeout_minutes)}），已忽略`);
    }
    const dimension = {
      key,
      label: typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim() : key,
    };
    if (typeof entry.command === 'string' && entry.command.trim()) dimension.command = entry.command.trim();
    if (budgetMs !== null) dimension.budget_ms = budgetMs;
    if (maxFailureRate !== null) dimension.max_failure_rate = maxFailureRate;
    if (timeoutMinutes !== null) dimension.timeout_minutes = timeoutMinutes;
    const runs = positiveNumber(entry.runs);
    if (runs !== null) dimension.runs = Math.min(10, Math.round(runs));
    dimensions.push(dimension);
  }
  return { dimensions, issues };
}

/**
 * The dimension list a validation run should use, in priority order:
 * 1. the planned dimensions passed as the workflow input;
 * 2. the config file's `dimensions` array — including the empty array;
 * 3. the legacy fixed four keys, only when neither of the above exists.
 * Must stay identical to resolveDimensions in
 * src/lib/self-improvement-dimensions.js; the drift test runs both.
 */
function resolveDimensions({ input, config } = {}) {
  const trimmed = typeof input === 'string' ? input.trim() : '';
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed);
      return { ...normalizeDimensionList(parsed), source: 'input' };
    } catch {
      return { dimensions: [], issues: ['dimensions 输入不是合法 JSON'], source: 'input' };
    }
  }
  if (config && typeof config === 'object' && Array.isArray(config.dimensions)) {
    return { ...normalizeDimensionList(config.dimensions), source: 'config' };
  }
  return {
    dimensions: LEGACY_DIMENSION_KEYS.map((key) => ({ key })),
    issues: [],
    source: 'legacy',
  };
}

const DEFAULT_RUNS = { effect: 1, performance: 3, stability: 3, usability: 1 };
const DEFAULT_LABELS = { effect: '效果', performance: '性能', stability: '稳定性', usability: '可用性' };
// The workflow checks the runner out separately; fall back to the repo root for local runs.
/** JUMP_* is primary; MERGELENS_* is the pre-rename name, read as a fallback. */
function env(name) {
  return String(process.env[name] ?? '').trim();
}

function envAny(name) {
  return env(`JUMP_${name}`) || env(`MERGELENS_${name}`);
}

const CONFIG_PATH =
  env('JUMP_CONFIG') && existsSync(env('JUMP_CONFIG'))
    ? env('JUMP_CONFIG')
    : env('MERGELENS_CONFIG') && existsSync(env('MERGELENS_CONFIG'))
      ? env('MERGELENS_CONFIG')
      : '.self-improvement.json';
const NODE_TOOL = /^(?:\S+=\S+\s+)*(?:npm|npx|pnpm|yarn|bun)\b/;
const dimension = String(process.argv[2] ?? '').trim().toLowerCase();

function fail(message) {
  console.error(`\n[autojump] ERROR: ${message}\n`);
  if (process.env.GITHUB_ACTIONS === 'true') {
    console.error(`::error title=autojump validation::${escapeAnnotation(message)}`);
  }
  process.exitCode = 1;
}

function escapeAnnotation(value) {
  return String(value).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

function readConfig() {
  if (!existsSync(CONFIG_PATH)) {
    throw new Error(`未找到 ${CONFIG_PATH}。请从 autojump 设置页安装验证资产。`);
  }
  const raw = readFileSync(CONFIG_PATH, 'utf8');
  let config;
  try {
    config = JSON.parse(raw);
  } catch (error) {
    throw new Error(`${CONFIG_PATH} 不是合法 JSON：${error.message}`);
  }
  if (!config || typeof config !== 'object') throw new Error(`${CONFIG_PATH} 根节点必须是对象`);
  return config;
}

/**
 * A dimension's effective config. The per-run spec (env vars set by the
 * workflow matrix) wins; then the config file's `dimensions` array entry;
 * then the legacy fixed key. `{}` means "no command configured".
 *
 * Acceptance thresholds (`budget_ms`, `max_failure_rate`) arrive as env vars
 * from the workflow matrix when the AI plan stage planned them; junk values
 * (non-numeric, negative, out-of-range) are normalized away by the shared
 * module so a bad plan cannot crash or silently pass the runner.
 */
function resolveDimensionConfig(config, key) {
  const fromEnv = {
    command: envAny('DIMENSION_COMMAND'),
    label: envAny('DIMENSION_LABEL'),
    timeout_minutes: envAny('DIMENSION_TIMEOUT'),
    runs: envAny('DIMENSION_RUNS'),
    budget_ms: envAny('DIMENSION_BUDGET_MS'),
    max_failure_rate: envAny('DIMENSION_MAX_FAILURE_RATE'),
  };
  const specified = Object.fromEntries(
    Object.entries(fromEnv).filter(([, value]) => value !== undefined && value !== ''),
  );
  // The config file's dimensions array goes through the same normalization
  // the pick job uses — one module, no drift between the two consumers.
  const normalized = normalizeDimensionList(config.dimensions);
  const fromFile = normalized.dimensions.find((item) => item.key === key) ?? config[key];
  const base =
    typeof fromFile === 'string' ? { command: fromFile } : fromFile && typeof fromFile === 'object' ? fromFile : {};
  const merged = { ...base, ...specified };
  // Env values are text; normalize them through the same clamps so a
  // malformed dispatch input cannot turn into a negative timeout or a
  // >1 failure rate on the runner side. Fields the normalizer drops are
  // deleted from the merge too — junk must not survive by keying on
  // "the clean copy just omits it".
  // The merge carries the dimension key so the normalizer keeps the entry
  // (it drops key-less items) and clamps every numeric field in place.
  const cleaned = (normalizeDimensionList([{ key, ...merged }]).dimensions ?? [])[0] ?? {};
  const result = { ...merged, ...cleaned };
  for (const field of ['budget_ms', 'max_failure_rate', 'timeout_minutes', 'runs']) {
    if (result[field] !== undefined && cleaned[field] === undefined) delete result[field];
  }
  // The normalizer fills `label` with the key when absent; the runner's
  // DEFAULT_LABELS (中文) is the better fallback for the legacy keys, so
  // only let a real label through.
  if (!merged.label && DEFAULT_LABELS[key] && (!result.label || result.label === key)) {
    result.label = DEFAULT_LABELS[key];
  }
  return result;
}

function autoSetupCommand(cwd) {
  if (!existsSync(path.join(cwd, 'package.json'))) return '';
  if (existsSync(path.join(cwd, 'package-lock.json'))) return 'npm ci';
  if (existsSync(path.join(cwd, 'pnpm-lock.yaml'))) {
    return 'corepack enable && pnpm install --frozen-lockfile';
  }
  if (existsSync(path.join(cwd, 'yarn.lock'))) {
    return 'corepack enable && yarn install --immutable';
  }
  if (existsSync(path.join(cwd, 'bun.lockb')) || existsSync(path.join(cwd, 'bun.lock'))) {
    return 'bun install --frozen-lockfile';
  }
  return 'npm install';
}

// Output still streams live; a copy is kept so a failure can quote its last lines.
const LOG_DIR = mkdtempSync(path.join(os.tmpdir(), 'jump-'));
process.on('exit', () => rmSync(LOG_DIR, { recursive: true, force: true }));
const TEE_SCRIPT = 'set -o pipefail; /bin/bash -lc "$JUMP_CMD" 2>&1 | tee "$JUMP_LOG"';

function outputTail(file, lines = 25) {
  try {
    return readFileSync(file, 'utf8').replace(/\x1b\[[0-9;]*m/g, '').trimEnd().split('\n').slice(-lines).join('\n');
  } catch {
    return '';
  }
}

function runShell(command, { timeoutMs, label, env = {} }) {
  const started = process.hrtime.bigint();
  console.log(`\n$ ${command}`);
  const logFile = path.join(LOG_DIR, `${label.replace(/[^\w.-]+/g, '_')}.log`);
  const result = spawnSync('/bin/bash', ['-c', TEE_SCRIPT], {
    cwd: process.cwd(),
    stdio: 'inherit',
    env: {
      ...process.env,
      CI: '1',
      JUMP_DIMENSION: dimension,
      ...env,
      JUMP_CMD: command,
      JUMP_LOG: logFile,
    },
    timeout: timeoutMs,
    killSignal: 'SIGTERM',
  });
  const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
  const timedOut = result.error?.code === 'ETIMEDOUT' || result.signal === 'SIGTERM';
  const ok = result.status === 0 && !result.error;
  console.log(
    `[autojump] ${label} ${ok ? 'PASS' : 'FAIL'} · exit=${result.status ?? 'n/a'} · ${Math.round(durationMs)}ms${
      timedOut ? ' · timeout' : ''
    }`,
  );
  return {
    ok,
    status: result.status,
    signal: result.signal,
    timedOut,
    durationMs,
    error: result.error ? result.error.message : null,
    tail: ok ? '' : outputTail(logFile),
  };
}

/** Puts the failing command's last output lines in the run's Annotations panel. */
function annotateFailure(title, result) {
  const reason = result.timedOut ? '超时' : `exit=${result.status ?? result.signal ?? 'n/a'}`;
  fail(`${title}失败（${reason}）${result.tail ? `，输出末尾：\n${result.tail}` : ''}`);
}

function median(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function appendSummary(lines) {
  const markdown = `${lines.join('\n')}\n`;
  console.log(`\n${markdown}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown, 'utf8');
    } catch (error) {
      console.warn(`[autojump] 无法写入 job summary: ${error.message}`);
    }
  }
}

// Pick mode: the workflow's matrix builder runs the same file with
// `--pick` and gets the resolved dimension list as JSON on stdout. This is
// what keeps the pick job and the runner on one normalization contract —
// both are this file, deployed together, no cross-file imports.
function pickMode() {
  // The workflow sets DIMENSIONS_INPUT directly (not under the JUMP_/
  // MERGELENS_ prefixes — it is a workflow env, not a runner env).
  const input = String(process.env.DIMENSIONS_INPUT ?? '').trim();
  let config = null;
  try {
    config = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
  } catch (error) {
    console.error(`[autojump] 读取 ${CONFIG_PATH} 失败，回退到默认维度：${error.message}`);
  }
  const { dimensions, issues } = resolveDimensions({ input, config });
  for (const issue of issues) console.error(`[autojump] ${issue}`);
  process.stdout.write(JSON.stringify(dimensions));
}

function main() {
  if (process.argv[2] === '--pick') {
    pickMode();
    return;
  }
  if (!dimension) {
    console.error('Usage: node run-dimension.mjs <dimension-key> | --pick');
    process.exitCode = 2;
    return;
  }
  console.log(`[autojump] dimension=${dimension} cwd=${process.cwd()}`);
  console.log(
    `[autojump] validation=${envAny('VALIDATION_ID') || 'local'} candidate=${
      envAny('CANDIDATE_ID') || 'local'
    }`,
  );

  let config = {};
  try {
    config = readConfig();
  } catch (error) {
    // Only fatal when this run doesn't carry its own command in the env.
    if (!envAny('DIMENSION_COMMAND')) {
      fail(error.message);
      appendSummary([`## autojump · ${dimension}`, '', `❌ ${error.message}`]);
      return;
    }
  }

  const dimensionConfig = resolveDimensionConfig(config, dimension);
  const label =
    String(dimensionConfig.label ?? DEFAULT_LABELS[dimension] ?? dimension).slice(0, 24) || dimension;
  const command = String(dimensionConfig.command ?? '').trim();
  if (!command) {
    const message = `「${label}」尚未配置命令。autojump 通常会在触发验证前自动生成并同步命令；若仍缺少，请在项目「流水线」页填写后重试，或直接修改 ${CONFIG_PATH}。`;
    fail(message);
    appendSummary([`## autojump · ${label} (${dimension})`, '', `⚠️ ${message}`]);
    return;
  }

  // The defaults are Node commands; on a Python / Go / Rust repo they can only fail.
  if (NODE_TOOL.test(command) && !existsSync('package.json')) {
    const message = `仓库根目录没有 package.json，但「${label}」命令是 \`${command}\`。请在 autojump 项目「流水线」页把命令改成适合本项目的写法（例如 Python 项目用 \`pytest\`），保存后点击「安装 / 更新」。`;
    fail(message);
    appendSummary([`## autojump · ${label} (${dimension})`, '', `⚠️ ${message}`]);
    return;
  }

  const timeoutMinutes = Number(dimensionConfig.timeout_minutes) || 20;
  const timeoutMs = Math.max(1, timeoutMinutes) * 60_000;
  const runsRequested = Math.max(
    1,
    Math.min(10, Number(dimensionConfig.runs) || DEFAULT_RUNS[dimension] || 1),
  );

  const setup = String(config.setup ?? '').trim() || autoSetupCommand(process.cwd());
  const summary = [
    `## autojump · ${label} (${dimension})`,
    '',
    `- 候选：\`${envAny('CANDIDATE_ID') || 'local'}\``,
    `- 验证 ID：\`${envAny('VALIDATION_ID') || 'local'}\``,
    `- 维度：**${label}** · 命令执行 ${runsRequested} 次`,
    '',
  ];

  if (setup) {
    console.log(`[autojump] setup: ${setup}`);
    const setupResult = runShell(setup, {
      timeoutMs: Math.min(timeoutMs, 30 * 60_000),
      label: 'setup',
    });
    summary.push(
      `### 环境准备`,
      '',
      setupResult.ok ? '✅ 成功' : '❌ 失败',
      '',
      `<details><summary>setup command</summary>`,
      '',
      '```bash',
      setup,
      '```',
      '',
      '</details>',
      '',
    );
    if (!setupResult.ok) {
      annotateFailure('环境准备命令', setupResult);
      summary.push('```text', setupResult.tail, '```', '');
      appendSummary(summary);
      return;
    }
  }

  // A repeat-run dimension (max_failure_rate configured, or legacy stability)
  // runs every requested time so a real failure rate can be measured; others
  // stop at the first failure.
  const repeatMode =
    dimension === 'stability' || Number.isFinite(Number(dimensionConfig.max_failure_rate));
  const results = [];
  for (let index = 1; index <= runsRequested; index += 1) {
    const result = runShell(command, {
      timeoutMs,
      label: `run ${index}/${runsRequested}`,
      env: { JUMP_RUN_INDEX: String(index) },
    });
    results.push(result);
    if (!result.ok && !repeatMode) break;
  }

  const durations = results.map((result) => result.durationMs);
  const failures = results.filter((result) => !result.ok).length;
  const failureRate = results.length ? failures / results.length : 1;
  const maxFailureRate = Number.isFinite(Number(dimensionConfig.max_failure_rate))
    ? Number(dimensionConfig.max_failure_rate)
    : 0;

  summary.push(
    `### 执行结果`,
    '',
    '| # | 结果 | 耗时 |',
    '| --- | --- | --- |',
    ...results.map(
      (result, index) =>
        `| ${index + 1} | ${result.ok ? '✅ 通过' : `❌ 失败${result.timedOut ? '（超时）' : ''}`} | ${Math.round(
          result.durationMs,
        )}ms |`,
    ),
    '',
  );

  let passed = failures === 0;
  const timedDimension = dimension === 'performance' || Number(dimensionConfig.budget_ms) > 0;
  if (timedDimension) {
    const medianMs = median(durations);
    const budgetMs = Number(dimensionConfig.budget_ms) || 0;
    // Machine-readable metric for autojump's baseline comparison (read back via check-run annotations).
    if (process.env.GITHUB_ACTIONS === 'true' && durations.length) {
      console.log(
        `::notice title=hop-metric::${JSON.stringify({
          dimension,
          medianMs: Math.round(medianMs),
          runs: durations.length,
          samples: durations.map((value) => Math.round(value)),
        })}`,
      );
    }
    summary.push(
      `- 中位耗时：**${Math.round(medianMs)}ms**`,
      `- 性能预算：${budgetMs > 0 ? `**${Math.round(budgetMs)}ms**` : '未设置'}`,
      '',
    );
    if (budgetMs > 0 && medianMs > budgetMs) {
      passed = false;
      summary.push(`❌ 中位耗时超出预算 ${Math.round(medianMs - budgetMs)}ms。`, '');
    }
  }

  if (repeatMode) {
    summary.push(
      `- 失败率：**${(failureRate * 100).toFixed(1)}%**（上限 ${(maxFailureRate * 100).toFixed(1)}%）`,
      `- 运行次数：**${results.length}**`,
      '',
    );
    if (failureRate > maxFailureRate) {
      passed = false;
      summary.push('❌ 失败率超过配置上限。', '');
    }
  }

  summary.push(
    `<details><summary>执行命令</summary>`,
    '',
    '```bash',
    command,
    '```',
    '',
    '</details>',
    '',
    passed ? '### ✅ 验证通过' : '### ❌ 验证未通过',
  );

  const firstFailure = results.find((result) => !result.ok);
  if (firstFailure?.tail) summary.push('', '<details open><summary>首次失败的输出末尾</summary>', '', '```text', firstFailure.tail, '```', '', '</details>');
  appendSummary(summary);
  if (!passed) {
    console.error(`[autojump] ${dimension} validation failed (${failures}/${results.length} runs).`);
    if (firstFailure) annotateFailure(`「${label}」命令`, firstFailure);
    process.exitCode = 1;
  }
}

main();
