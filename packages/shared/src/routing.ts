/** Model-string evidence, never an assertion about the billing account. */
export const MODEL_PROVIDER_PREFIXES: Readonly<Record<string, string>> = {
  anthropic: 'anthropic', openai: 'openai', 'openai-codex': 'openai',
  zai: 'zhipu', 'zai-org': 'zhipu', zhipu: 'zhipu', zhipuai: 'zhipu',
  deepseek: 'deepseek', google: 'google', vertex: 'google', 'vertex-ai': 'google',
  xai: 'xai', alibaba: 'alibaba', qwen: 'alibaba', moonshot: 'moonshot',
  moonshotai: 'moonshot', kimi: 'moonshot', github: 'github', 'github-copilot': 'github',
  copilot: 'github', mistral: 'mistralai', mistralai: 'mistralai', meta: 'meta_llama',
  'meta-llama': 'meta_llama', cohere: 'cohere', perplexity: 'perplexity', groq: 'groq',
  minimax: 'minimax', minimaxai: 'minimax', 'minimax-ai': 'minimax', azure: 'azure_ai',
  'azure-ai': 'azure_ai', bedrock: 'aws_bedrock', 'aws-bedrock': 'aws_bedrock',
  openrouter: 'openrouter', together: 'together_ai', 'together-ai': 'together_ai',
  fireworks: 'fireworks_ai', 'fireworks-ai': 'fireworks_ai', siliconflow: 'siliconflow',
  'silicon-flow': 'siliconflow', deepinfra: 'deepinfra',
};

/** Shared with historical provider statistics. Prefix matches are hints, not rates. */
export const MODEL_PROVIDER_RULES = [
  { provider: 'anthropic', prefixes: ['claude', 'opus', 'sonnet', 'haiku'] },
  { provider: 'openai', prefixes: ['gpt', 'chatgpt', 'codex', 'o1', 'o3', 'o4'] },
  { provider: 'google', prefixes: ['gemini'] },
  { provider: 'alibaba', prefixes: ['qwen'] },
  { provider: 'deepseek', prefixes: ['deepseek'] },
  { provider: 'zhipu', prefixes: ['glm', 'codegeex'] },
  { provider: 'moonshot', prefixes: ['kimi', 'moonshot'] },
  { provider: 'xai', prefixes: ['grok'] },
] as const;

const ROUTES = {
  group: { kind: 'gateway' },
  factory: { kind: 'agent', productHint: 'droid' },
  auto: { kind: 'gateway' },
  opensource: { kind: 'gateway' },
  grok: { kind: 'product', vendor: 'xai' },
  claude: { kind: 'gateway', vendor: 'anthropic' },
  'agy-cli': { kind: 'product', productHint: 'antigravity' },
  cursor: { kind: 'product', productHint: 'cursor' },
  antigravity: { kind: 'product', productHint: 'antigravity' },
} as const;

type RouteRule = { kind: 'gateway' | 'agent' | 'product'; productHint?: string; vendor?: string };
export type ModelServiceSelector = 'fast' | 'priority' | 'ultrafast' | 'codex-unpriced-tier';

export interface ModelQualifiers {
  baseModel: string;
  contextWindow?: string;
  effort?: string;
  serviceSelector?: ModelServiceSelector;
  conflictingSelectors: boolean;
}

export interface ModelRoute {
  rawModel: string;
  /** Syntax-normalized value, with every route and qualifier still present. */
  normalizedModel: string;
  /** Recognized leaf for display. Unresolved routes retain the entire value. */
  model: string;
  qualifiers: ModelQualifiers;
  vendor?: string;
  /** Namespace token as spelled by the source, even when not recognized. */
  sourcePrefix?: string;
  namespace?: { prefix: string; provider: string };
  route?: { kind: RouteRule['kind']; prefix: string; productHint?: string };
  unresolved?: 'unknown-namespace' | 'unverified-route-target';
}

export function modelVendorHint(value: string): string | undefined {
  return MODEL_PROVIDER_RULES.find(rule => rule.prefixes.some(prefix => {
    if (value === prefix) return true;
    if (!value.startsWith(prefix)) return false;
    const next = value[prefix.length];
    return '-._/:['.includes(next) || ((prefix === 'qwen' || prefix === 'glm') && /\d/.test(next));
  }))?.provider;
}

/** Parse without interpreting an effort/context selector as a pricing tier. */
export function parseModelQualifiers(model: string): ModelQualifiers {
  let baseModel = model;
  let contextWindow: string | undefined;
  let effort: string | undefined;
  let serviceSelector: ModelServiceSelector | undefined;
  let conflictingSelectors = false;
  while (baseModel) {
    const context = /\[(\d+[a-z]*)\]$/.exec(baseModel);
    const effortMatch = /:([a-z][a-z0-9_-]*)$/.exec(baseModel);
    const tier = /-(codex-unpriced-tier|ultrafast|priority|fast)$/.exec(baseModel);
    // Match the entire effort selector before inspecting the hyphen suffix.
    const match = context ?? effortMatch ?? tier;
    if (!match) break;
    if (context) {
      conflictingSelectors ||= contextWindow !== undefined;
      contextWindow ??= context[1];
    } else if (effortMatch) {
      conflictingSelectors ||= effort !== undefined;
      effort ??= effortMatch[1];
    } else {
      conflictingSelectors ||= serviceSelector !== undefined;
      serviceSelector ??= tier![1] as ModelServiceSelector;
    }
    baseModel = baseModel.slice(0, match.index).trimEnd();
  }
  return { baseModel, contextWindow, effort, serviceSelector, conflictingSelectors };
}

/** One recognized wrapper and, optionally, one corroborating vendor namespace. */
export function resolveModelRoute(value?: string | null): ModelRoute {
  const rawModel = typeof value === 'string' ? value : '';
  const normalizedModel = rawModel.trim().toLowerCase().replace(/[_\s]/g, '-').replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '') || 'unknown';
  const [prefix, ...tail] = normalizedModel.split('/');
  const knownRoute: RouteRule | undefined = Object.hasOwn(ROUTES, prefix)
    ? ROUTES[prefix as keyof typeof ROUTES] : undefined;
  const qualify = (model: string) => parseModelQualifiers(model);
  if (tail.length === 0) {
    return { rawModel, normalizedModel, model: normalizedModel, qualifiers: qualify(normalizedModel), vendor: modelVendorHint(normalizedModel) };
  }

  const route = knownRoute && { kind: knownRoute.kind, prefix, productHint: knownRoute.productHint };
  let leaf = tail.join('/').replace(/^\/+/, '');
  let namespace = getNamespace(prefix);
  if (route) {
    namespace = undefined;
    if (prefix === 'group' && leaf.startsWith('auto-')) leaf = leaf.slice('auto-'.length);
    else if (prefix === 'group') leaf = '';
    const slash = leaf.indexOf('/');
    if (slash >= 0) {
      namespace = getNamespace(leaf.slice(0, slash));
      if (namespace) leaf = leaf.slice(slash + 1);
    }
    const vendor = modelVendorHint(leaf);
    if (!leaf || leaf.includes('/') || !vendor || (namespace && namespace.provider !== vendor)
        || (knownRoute?.vendor && knownRoute.vendor !== vendor)) {
      return { rawModel, normalizedModel, model: normalizedModel, qualifiers: qualify(normalizedModel), route, unresolved: 'unverified-route-target' };
    }
    return { rawModel, normalizedModel, model: leaf, qualifiers: qualify(leaf), route, namespace, vendor };
  }
  if (namespace) {
    const model = leaf || 'unknown';
    return { rawModel, normalizedModel, model, qualifiers: qualify(model), namespace,
      vendor: leaf.includes('/') ? undefined : modelVendorHint(leaf) ?? namespace.provider,
      ...(leaf.includes('/') && { unresolved: 'unknown-namespace' as const }) };
  }
  const sourcePrefix = rawModel.slice(0, rawModel.indexOf('/')).trim();
  return { rawModel, normalizedModel, model: normalizedModel, qualifiers: qualify(normalizedModel), sourcePrefix, unresolved: 'unknown-namespace' };
}

function getNamespace(prefix: string): ModelRoute['namespace'] {
  return Object.hasOwn(MODEL_PROVIDER_PREFIXES, prefix)
    ? { prefix, provider: MODEL_PROVIDER_PREFIXES[prefix] } : undefined;
}
