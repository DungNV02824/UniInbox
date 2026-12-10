// Đợt "AI tạm ngừng" (hết tiền Gemini, quá tải, hết thời gian chờ…): cả hệ thống có ĐÚNG MỘT đợt (dòng app_settings
// `system_error:ai_outage`, system-errors). Bắt đầu đợt ⇒ MỘT thẻ "⚠️ AI tạm ngừng" tới NHÓM NHẬN LỖI (Quản trị → Cài
// đặt → Lark → "Nhóm nhận thông báo lỗi") — KHÔNG gửi vào nhóm nghiệp vụ nào. Trong lúc đợt còn (isAiOutageActive),
// mọi thông báo Lark TỰ ĐỘNG tới MỌI nhóm nghiệp vụ bị chặn (notifyConversationLark { automatic }), thay cho thẻ
// "Cần người" của từng hội thoại. AI hoạt động lại ⇒ job tự trả lại (recoverAiOutageLark) kết thúc đợt ⇒ MỘT thẻ
// "✅ AI hoạt động lại" tới nhóm nhận lỗi. Nhóm nhận lỗi chưa cấu hình ⇒ chỉ log (đợt vẫn ghi, vẫn chặn thẻ tự động).
// Chỉ coi là AI ngừng THẬT: lỗi tài khoản (402…) là chắc chắn; lỗi chập chờn (timeout, mạng, 429, 5xx) phải gọi thử AI
// hỏng tiếp mới tính — một lượt lẻ hỏng (vd. lượt nhiều ảnh hết giờ) không được làm cả hệ thống im lặng.
// Dòng cũ `ai_outage_lark:*` (trước khi có nhóm nhận lỗi) vẫn tính là đợt đang diễn ra và được xóa khi AI chạy lại.
import type { Db } from '@dezon/db';
import { resolveSystemError, reportSystemError, systemErrorDepsFromAi } from '../system-errors/notifier';
import { getSystemErrorEpisode, isAiOutageActive } from '../system-errors/state';
import type { SystemErrorReportResult } from '../system-errors/types';
import { AI_OUTAGE_LARK_MIN_MS, deleteLegacyAiOutageRows, listLegacyAiOutageRows } from './ai-outage-claims';
import { errorText } from './delivery';
import { describeAiOutageReason } from './lark';
import {
  isAccountLlmOutageErrorText,
  isLlmOutageErrorText,
  LLM_CALL_ERROR_PREFIX,
  type LlmClient,
} from './llm';
import { AI_AUTO_RESUME_PROBE_TIMEOUT_MS, probeLlm } from './llm-probe';
import type { AiRuntimeDeps } from './runtime';

type NotifyDeps = Pick<AiRuntimeDeps, 'cipher' | 'config' | 'ctx' | 'fetch' | 'logger'>;
type OutageDeps = NotifyDeps & Pick<AiRuntimeDeps, 'llm'>;

/**
 * Kết quả gọi thử xác nhận "AI ngừng thật" được dùng lại chừng này ms (theo client LLM + model): nhiều lượt lỗi cùng lúc
 * lúc AI bắt đầu hỏng chỉ tốn MỘT lời gọi thử (dùng chung promise đang chạy).
 */
export const AI_OUTAGE_CONFIRM_TTL_MS = 30_000;
const confirmCache = new WeakMap<LlmClient, Map<string, { at: number; confirmed: Promise<boolean> }>>();

/**
 * Lỗi phía AI có phải AI ngừng THẬT (không phải một lượt lẻ hỏng) không: lỗi tài khoản (isAccountLlmOutageErrorText:
 * 402, 401, 403/400 thanh toán/khóa API) ⇒ có, không gọi thử. Lỗi chập chờn (hết thời gian chờ, mạng, 408, 429, 5xx —
 * hoặc tóm tắt không rõ) ⇒ gọi thử `model` một lần (prompt tí hon): vẫn hỏng vì lỗi AI ngừng ⇒ có; gọi được (hoặc hỏng vì
 * lỗi khác) ⇒ không. Kết quả dùng chung AI_OUTAGE_CONFIRM_TTL_MS.
 */
export async function confirmAiOutage(
  deps: Pick<OutageDeps, 'llm' | 'ctx'>,
  input: { summary: string; model: string },
): Promise<boolean> {
  if (isAccountLlmOutageErrorText(input.summary)) return true;
  const now = deps.ctx.now().getTime();
  let byModel = confirmCache.get(deps.llm);
  if (!byModel) {
    byModel = new Map();
    confirmCache.set(deps.llm, byModel);
  }
  const cached = byModel.get(input.model);
  if (cached && now - cached.at >= 0 && now - cached.at < AI_OUTAGE_CONFIRM_TTL_MS) return cached.confirmed;
  const confirmed = probeLlm(deps.llm, input.model, AI_AUTO_RESUME_PROBE_TIMEOUT_MS, 1).then(
    (out) => !out.ok && isLlmOutageErrorText(`${LLM_CALL_ERROR_PREFIX}${out.error}`),
  );
  byModel.set(input.model, { at: now, confirmed });
  return confirmed;
}

export interface AiOutageLarkResult {
  /**
   * false = lỗi chập chờn mà gọi thử AI lại được (một lượt lẻ hỏng, AI không ngừng) ⇒ KHÔNG ghi đợt / không chặn nhóm
   * nào; bên gọi báo hội thoại này như thẻ "Cần người" thường (escalateConversation).
   */
  confirmed: boolean;
  /**
   * Kết quả reportSystemError (chỉ khi confirmed): 'started' = lượt này mở đợt (đã thử gửi thẻ "AI tạm ngừng" tới nhóm
   * nhận lỗi; `notified` = gửi được); 'active' = đợt đã có (chỉ ghi thêm model); 'failed' = lỗi DB (đã log).
   */
  status?: SystemErrorReportResult['status'];
  notified: boolean;
}

/**
 * Lượt chuyển người vì LỖI PHÍA AI. Chưa có đợt (isAiOutageActive false) ⇒ confirmAiOutage (lỗi chập chờn phải gọi thử
 * hỏng tiếp) — không xác nhận ⇒ confirmed false, không đụng trạng thái. Đã có đợt (kể cả chỉ dòng cũ) hoặc xác nhận ⇒
 * reportSystemError({ kind: 'ai_outage', reason: describeAiOutageReason(summary), model }): đúng MỘT bên mở đợt và gửi
 * thẻ "AI tạm ngừng" tới nhóm nhận lỗi; bên đến sau chỉ ghi thêm model (phải gọi thử được hết mới kết thúc đợt).
 * Lỗi DB khi đọc trạng thái ⇒ ném (bên gọi bắt — xem notifyAiOutageLarkSafe); reportSystemError không bao giờ ném.
 */
export async function notifyAiOutageLark(
  db: Db,
  deps: OutageDeps,
  input: { conversationId: string; summary: string; model: string },
): Promise<AiOutageLarkResult> {
  if (!(await isAiOutageActive(db)) && !(await confirmAiOutage(deps, input))) {
    deps.logger.info(
      { conversationId: input.conversationId, model: input.model, reason: 'ai_outage_unconfirmed' },
      'Lỗi AI lẻ (gọi thử AI vẫn được) ⇒ không báo "AI tạm ngừng", không chặn thông báo Lark',
    );
    return { confirmed: false, notified: false };
  }
  const out = await reportSystemError(db, systemErrorDepsFromAi(deps), {
    kind: 'ai_outage',
    reason: describeAiOutageReason(input.summary),
    model: input.model,
  });
  if (out.status === 'started') {
    deps.logger.info(
      {
        conversationId: input.conversationId,
        model: input.model,
        notified: out.notified,
        reason: 'ai_outage',
      },
      'Bắt đầu đợt "AI tạm ngừng" (báo nhóm nhận lỗi; chặn thông báo Lark tự động tới các nhóm nghiệp vụ)',
    );
  }
  return { confirmed: true, status: out.status, notified: out.notified };
}

/**
 * notifyAiOutageLark nhưng KHÔNG BAO GIỜ ném (lỗi chỉ log warn — không làm hỏng chuyển người). Trả `confirmed` (false =
 * lỗi lẻ, AI vẫn chạy ⇒ bên gọi báo thẻ thường); lỗi DB ⇒ true (không gửi thẻ riêng cho hội thoại).
 */
export async function notifyAiOutageLarkSafe(
  db: Db,
  deps: OutageDeps,
  input: { conversationId: string; summary: string; model: string },
): Promise<{ confirmed: boolean }> {
  try {
    const out = await notifyAiOutageLark(db, deps, input);
    return { confirmed: out.confirmed };
  } catch (error) {
    deps.logger.warn(
      { conversationId: input.conversationId, err: errorText(error) },
      'Không ghi được đợt "AI tạm ngừng"',
    );
    return { confirmed: true };
  }
}

export interface AiOutageRecoveryResult {
  /** true = lượt này kết thúc đợt (xóa dòng `system_error:ai_outage` và/hoặc dòng cũ; thẻ "AI hoạt động lại" đã thử gửi). */
  cleared: boolean;
}

/**
 * AI đã gọi thử được `okModels` ⇒ kết thúc đợt nếu MỌI model đã lỗi trong đợt nằm trong `okModels` và (trừ `manual`)
 * đợt đã kéo dài ít nhất AI_OUTAGE_LARK_MIN_MS:
 * - dòng cũ `ai_outage_lark:*` phải thỏa điều kiện trên (kiểm ở đây) — không ⇒ chưa kết thúc gì;
 * - resolveSystemError({ okModels, minAgeMs }) xóa NGUYÊN TỬ dòng `system_error:ai_outage` cùng mọi dòng cũ (DELETE …
 *   RETURNING) ⇒ đúng một bên gửi MỘT thẻ "AI hoạt động lại" tới nhóm nhận lỗi (khi đợt từng gửi được thẻ "tạm ngừng",
 *   hoặc chỉ còn dòng cũ — `always`).
 * Lỗi DB ⇒ ném (bên gọi — job tự trả lại — bắt và log); resolveSystemError không bao giờ ném.
 */
export async function recoverAiOutageLark(
  db: Db,
  deps: NotifyDeps,
  input: { okModels: readonly string[]; manual?: boolean },
): Promise<AiOutageRecoveryResult> {
  const manual = input.manual === true;
  const minAgeMs = manual ? 0 : AI_OUTAGE_LARK_MIN_MS;
  const cutoff = deps.ctx.now().getTime() - minAgeMs;
  const ok = new Set(input.okModels);
  const legacy = await listLegacyAiOutageRows(db);
  const legacyReady = legacy.every(
    (row) => row.models.every((m) => ok.has(m)) && (manual || row.since.getTime() <= cutoff),
  );
  if (!legacyReady) return { cleared: false };
  const sdeps = systemErrorDepsFromAi(deps);
  const resolution = { kind: 'ai_outage', okModels: [...ok], minAgeMs } as const;

  const hasEpisode = Boolean(await getSystemErrorEpisode(db, { kind: 'ai_outage' }));
  if (!hasEpisode && legacy.length === 0) return { cleared: false };
  // Một DELETE … RETURNING (dòng mới + dòng cũ, cùng điều kiện) ⇒ đúng một bên gửi thẻ. Chỉ còn dòng cũ ⇒ `always`
  // (nhóm nghiệp vụ đã nhận thẻ "tạm ngừng" cũ ⇒ nhóm nhận lỗi vẫn được báo khi AI chạy lại).
  const cleared = await resolveSystemError(db, sdeps, resolution, hasEpisode ? undefined : { always: true });
  if (!cleared) return { cleared: false };
  // Dòng cũ đã thỏa điều kiện (kiểm ở trên) nên resolveSystemError đã xóa; xóa lại cho chắc — đợt đã báo kết thúc thì
  // không được còn dòng nào chặn thông báo Lark tự động.
  if (legacy.length > 0) await deleteLegacyAiOutageRows(db);
  deps.logger.info(
    { manual, ...(legacy.length > 0 ? { legacyRows: legacy.length } : {}) },
    'Kết thúc đợt "AI tạm ngừng" (báo nhóm nhận lỗi)',
  );
  return { cleared: true };
}
