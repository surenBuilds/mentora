import axios from "axios";
import { config } from "./config";

const BASE = process.env.GEMINI_API_BASE || "https://generativelanguage.googleapis.com";
const ATTEMPTS = 3;
const TIMEOUT_MS = Number(process.env.GEMINI_TIMEOUT_MS) || 30000;
const RETRY_STATUS = [429, 500, 502, 503, 504];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function callGemini(prompt: string): Promise<string> {
  const url = `${BASE}/v1beta/models/${config.geminiModel}:generateContent`;
  let lowThinking = true;

  for (let attempt = 1; ; attempt++) {
    const started = Date.now();
    try {
      const res = await axios.post(
        url,
        {
          contents: [{ parts: [{ text: prompt }] }],
          ...(lowThinking ? { generationConfig: { thinkingConfig: { thinkingLevel: "low" } } } : {}),
        },
        { timeout: TIMEOUT_MS, headers: { "x-goog-api-key": config.geminiApiKey } }
      );
      const parts: any[] = res.data?.candidates?.[0]?.content?.parts || [];
      const text = parts.filter((p) => !p.thought).map((p) => p.text || "").join("").trim();
      if (!text) throw new Error("Gemini-ն դատարկ պատասխան վերադարձրեց");
      console.log(`Gemini OK ${Date.now() - started}ms`);
      return text;
    } catch (err: any) {
      const status = err?.response?.status;
      // մոդելը չի ընդունում thinkingConfig. կրկնում ենք առանց դրա
      if (status === 400 && lowThinking) {
        lowThinking = false;
        attempt--;
        continue;
      }
      const retryable = RETRY_STATUS.includes(status) || (!err.response && err.isAxiosError);
      if (!retryable || attempt >= ATTEMPTS) {
        // axios error-ն ամբողջությամբ չենք log անում, որ բանալին չարտահոսի
        throw new Error(`Gemini ${status || err.code || ""}: ${err?.response?.data?.error?.message || err.message}`);
      }
      console.warn(`Gemini ${status || err.code}, կրկին փորձ ${attempt}/${ATTEMPTS}`);
      await sleep(attempt * 1500 + Math.random() * 500);
    }
  }
}
