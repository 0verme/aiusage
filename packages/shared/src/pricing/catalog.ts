import type { PricingCatalog } from './types.js';
import { anthropic } from './data/anthropic.js';
import { openai } from './data/openai.js';
import { google } from './data/google.js';
import { moonshot } from './data/moonshot.js';
import { alibaba } from './data/alibaba.js';
import { opencodeGo } from './data/opencode-go.js';
import { deepseek } from './data/deepseek.js';
import { zai, zhipu } from './data/zhipu.js';
import { github } from './data/github.js';
import { sourcegraph } from './data/sourcegraph.js';
import { inflection, cursor, droid, opencode } from './data/placeholders.js';
import { xai } from './data/xai.js';

export const PRICING_VERSION = '2026-12-10-routing-identity-v1';

/**
 * 模型别名（精确匹配优先于前缀回退）。
 * key = 出现在数据里的 raw model 名，value = 标准 model 名。
 */
const aliases: Record<string, string> = {
  'claude-fibre-5': 'claude-fable-5',
  'claude-fiber-5': 'claude-fable-5',
  'claude-ops-5': 'claude-opus-5',
  'claude-opus-4-7-20260201': 'claude-opus-4-7',
  'claude-opus-4-5-20251101': 'claude-opus-4-5',
  'claude-sonnet-4-6-20250301': 'claude-sonnet-4-6',
  'claude-sonnet-4-5-20250929': 'claude-sonnet-4-5',
  'claude-opus-4-6-20250301': 'claude-opus-4-6',
  'claude-haiku-4-5-20251001': 'claude-haiku-4-5',
  'claude-sonnet-4.6': 'claude-sonnet-4-6',
  'codex-auto-review': 'gpt-5.4',
  // GPT-5.6 bare name → Sol（上游默认旗舰档）
  'gpt-5.6': 'gpt-5.6-sol',
  'grok-4.5-latest': 'grok-4.5',
  // Historical / alternate SKUs for Grok Code / Build
  'grok-code-fast-1': 'grok-build-0.1',
  'grok-build': 'grok-build-0.1',
  'k3': 'kimi-k3',
  'kimi-code/k3': 'kimi-k3',
  // DeepSeek documents these exact legacy ids as routes to the current V4.1 Flash SKU.
  'deepseek-flash': 'deepseek-v4.1-flash',
  'deepseek-v4-flash': 'deepseek-v4.1-flash',
  'deepseek-v4-flash-vision-exp': 'deepseek-v4.1-flash',
};

export const catalog: PricingCatalog = {
  version: PRICING_VERSION,
  // 汇率（1 USD ≈ N CNY）。Worker 启动时可被 env 覆盖。
  fx: {
    CNY: 7.2,
  },
  aliases,
  providers: {
    anthropic,
    openai,
    google,
    moonshot,
    alibaba,
    deepseek,
    // CCSwitch exposes DeepSeek through Claude Code's Anthropic-compatible endpoint.
    custom: deepseek,
    // OpenCode's provider id is recorded as `opencode-go` in local logs.
    'opencode-go': { ...deepseek, ...opencodeGo },
    zai,
    zhipu,
    github,
    sourcegraph,
    inflection,
    cursor,
    droid,
    opencode,
    xai,
  },
};

export function getPricingCatalog(): PricingCatalog {
  return catalog;
}
