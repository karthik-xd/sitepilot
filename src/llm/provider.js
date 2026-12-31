/**
 * Unified LLM Provider adapter supporting Gemini, OpenAI-compatible APIs,
 * Ollama, and graceful fallback to local deterministic reasoning.
 */
export class LlmProvider {
  constructor(config) {
    this.config = config;
  }

  get activeProvider() {
    return this.config.llmProvider || 'local';
  }

  isRemoteEnabled() {
    if (this.activeProvider === 'ollama') return true;
    return (
      (this.activeProvider === 'gemini' || this.activeProvider === 'openai') &&
      Boolean(this.config.llmApiKey)
    );
  }

  /**
   * Request a structured JSON plan/response from the configured LLM.
   * Returns null if running in 'local' mode or if remote call fails.
   */
  async generateJson({ systemPrompt, userPrompt }) {
    if (!this.isRemoteEnabled()) return null;

    try {
      if (this.activeProvider === 'gemini') {
        return await this.#callGemini(systemPrompt, userPrompt);
      }
      if (this.activeProvider === 'openai') {
        return await this.#callOpenAi(systemPrompt, userPrompt);
      }
      if (this.activeProvider === 'ollama') {
        return await this.#callOllama(systemPrompt, userPrompt);
      }
      return null;
    } catch (err) {
      console.warn(`[SitePilot LLM] Remote provider '${this.activeProvider}' failed, falling back to local planner:`, err.message);
      return null;
    }
  }

  async #callGemini(systemPrompt, userPrompt) {
    const model = this.config.llmModel || 'gemini-2.5-flash';
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(this.config.llmApiKey)}`;

    const res = await fetch(url, {
      method: 'POST',
      signal: AbortSignal.timeout(10000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
        generationConfig: {
          temperature: 0.15,
          responseMimeType: 'application/json',
        },
      }),
    });

    if (!res.ok) {
      throw new Error(`Gemini HTTP ${res.status}: ${await res.text()}`);
    }
    const data = await res.json();
    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    return parseJsonResponse(rawText);
  }

  async #callOpenAi(systemPrompt, userPrompt) {
    const base = this.config.openaiBaseUrl.replace(/\/$/, '');
    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      signal: AbortSignal.timeout(10000),
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.config.llmApiKey}`,
      },
      body: JSON.stringify({
        model: this.config.llmModel || 'gpt-4o-mini',
        temperature: 0.15,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      }),
    });

    if (!res.ok) {
      throw new Error(`OpenAI HTTP ${res.status}: ${await res.text()}`);
    }
    const data = await res.json();
    const rawText = data?.choices?.[0]?.message?.content || '';
    return parseJsonResponse(rawText);
  }

  async #callOllama(systemPrompt, userPrompt) {
    const host = this.config.ollamaHost.replace(/\/$/, '');
    const res = await fetch(`${host}/api/chat`, {
      method: 'POST',
      signal: AbortSignal.timeout(10000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: this.config.llmModel || 'llama3.2',
        stream: false,
        format: 'json',
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      }),
    });

    if (!res.ok) {
      throw new Error(`Ollama HTTP ${res.status}: ${await res.text()}`);
    }
    const data = await res.json();
    return parseJsonResponse(data?.message?.content || '');
  }
}

function parseJsonResponse(raw) {
  if (!raw) return null;
  const cleaned = raw.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
  return JSON.parse(cleaned);
}
