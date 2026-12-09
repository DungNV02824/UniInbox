// Lời gọi thử AI (prompt tí hon, tool no_reply, timeout ngắn) — dùng chung cho job tự trả lại (auto-resume), nút
// "Bật lại AI" (API) và bước xác nhận "AI tạm ngừng thật" trước khi im lặng các nhóm Lark (ai-outage-lark). Tách riêng
// để ai-outage-lark không phải import auto-resume (vòng import).
import { errorText } from './delivery';
import type { LlmClient } from './llm';
import { CHATBOT_TOOLS } from './tools';

/** Thời gian chờ của lời gọi thử AI. */
export const AI_AUTO_RESUME_PROBE_TIMEOUT_MS = 15_000;
/** Nút "Bật lại AI": số lần gọi thử mỗi model (Gemini quá tải trả 503 lúc có lúc không) và khoảng nghỉ giữa hai lần. */
export const AI_MANUAL_PROBE_ATTEMPTS = 3;
export const AI_MANUAL_PROBE_GAP_MS = 1_500;

/** Lời gọi thử: prompt tí hon + chỉ tool `no_reply` (rẻ nhất có thể, vẫn đi đúng đường gọi thật của bot). */
const PROBE_SYSTEM_INSTRUCTION = 'Kiểm tra kết nối. Gọi no_reply với reason "ok".';
const PROBE_TOOLS = CHATBOT_TOOLS.filter((t) => t.name === 'no_reply');

/**
 * Gọi thử AI (prompt tí hon, tool no_reply, timeout ngắn). `attempts` > 1 ⇒ hỏng thì thử lại sau `gapMs` (nút bấm tay —
 * lỗi 503 quá tải thường chập chờn); job định kỳ chỉ thử một lần. Không ném lỗi: model trả gì cũng coi là AI hoạt động
 * (kể cả không gọi tool) — chỉ lỗi gọi (LlmError…) mới là hỏng; trả lỗi của lần cuối.
 */
export async function probeLlm(
  llm: LlmClient,
  model: string,
  timeoutMs: number = AI_AUTO_RESUME_PROBE_TIMEOUT_MS,
  attempts = 1,
  gapMs = AI_MANUAL_PROBE_GAP_MS,
): Promise<{ ok: true } | { ok: false; error: string }> {
  let error = 'lỗi không rõ';
  for (let i = 0; i < Math.max(1, attempts); i++) {
    if (i > 0 && gapMs > 0) await new Promise((r) => setTimeout(r, gapMs));
    const out = await probeLlmOnce(llm, model, timeoutMs);
    if (out.ok) return out;
    error = out.error;
  }
  return { ok: false, error };
}

async function probeLlmOnce(
  llm: LlmClient,
  model: string,
  timeoutMs: number,
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await llm.generate({
      model,
      systemInstruction: PROBE_SYSTEM_INSTRUCTION,
      contents: [{ role: 'user', parts: [{ text: 'ping' }] }],
      tools: PROBE_TOOLS,
      temperature: 0,
      timeoutMs,
      thinking: 'minimal',
    });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: errorText(error) };
  }
}
