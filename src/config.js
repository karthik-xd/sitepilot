import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

function looksLikeGoogleKey(key) {
  return /^(AIza|AQ\.)/.test(String(key || '').trim());
}

/**
 * Resolve runtime configuration from environment variables with safe defaults.
 */
export function loadConfig(overrides = {}) {
  const env = process.env;
  const rawGeminiKey = env.GEMINI_API_KEY || '';
  const rawOpenAiKey = env.OPENAI_API_KEY || '';

  let provider = overrides.llmProvider || env.LLM_PROVIDER || '';
  if (!provider) {
    if (rawGeminiKey || looksLikeGoogleKey(rawOpenAiKey)) {
      provider = 'gemini';
    } else if (rawOpenAiKey) {
      provider = 'openai';
    } else if (env.OLLAMA_HOST) {
      provider = 'ollama';
    } else {
      provider = 'local';
    }
  }

  const resolvedApiKey =
    overrides.llmApiKey ??
    env.LLM_API_KEY ??
    (provider === 'gemini' ? rawGeminiKey || (looksLikeGoogleKey(rawOpenAiKey) ? rawOpenAiKey : '') : rawOpenAiKey);

  return {
    rootDir: ROOT_DIR,
    port: Number(overrides.port ?? env.PORT ?? 3456),
    host: overrides.host ?? env.HOST ?? '127.0.0.1',
    dbPath: overrides.dbPath ?? env.DB_PATH ?? path.join(ROOT_DIR, 'data', 'sitepilot.db'),
    llmProvider: provider,
    llmApiKey: resolvedApiKey,
    llmModel:
      overrides.llmModel ??
      env.LLM_MODEL ??
      (provider === 'gemini'
        ? 'gemini-flash-lite-latest'
        : provider === 'openai'
          ? 'gpt-4o-mini'
          : provider === 'ollama'
            ? 'llama3.2'
            : 'local-heuristic'),
    openaiBaseUrl: overrides.openaiBaseUrl ?? env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1',
    ollamaHost: overrides.ollamaHost ?? env.OLLAMA_HOST ?? 'http://127.0.0.1:11434',
    embeddingModel: overrides.embeddingModel ?? env.EMBEDDING_MODEL ?? '',
    crawlMaxPages: Number(overrides.crawlMaxPages ?? env.CRAWL_MAX_PAGES ?? 40),
    crawlMaxDepth: Number(overrides.crawlMaxDepth ?? env.CRAWL_MAX_DEPTH ?? 3),
    crawlTimeoutMs: Number(overrides.crawlTimeoutMs ?? env.CRAWL_TIMEOUT_MS ?? 8000),
    allowPrivateCrawl:
      overrides.allowPrivateCrawl ?? (env.ALLOW_PRIVATE_CRAWL !== 'false'),
  };
}
