// Một thẻ Lark cho cả đợt "AI tạm ngừng" (hết tiền Gemini, quá tải, hết thời gian chờ…): mỗi nhóm Lark nhận ĐÚNG MỘT thẻ
// "⚠️ AI tạm ngừng" thay cho thẻ "Cần người" của từng hội thoại; sau đó nhóm không nhận thêm thông báo tự động nào
// (notifyConversationLark { automatic } bỏ webhook đang có dòng ai_outage_lark:*) cho tới khi AI hoạt động lại — lúc đó
// job tự trả lại (resumeAiOutageHandoffs) xóa dòng và gửi MỘT thẻ "✅ AI hoạt động lại" cho đúng các nơi đã báo.
// Chỉ im lặng khi AI ngừng THẬT: lỗi tài khoản (402…) là chắc chắn; lỗi chập chờn (timeout, mạng, 429, 5xx) phải gọi
// thử AI hỏng tiếp mới tính — một lượt lẻ hỏng (vd. lượt nhiều ảnh hết giờ) không được làm cả nhóm im lặng.
import { randomUUID } from 'node:crypto';
import { larkGroups, type Db } from '@dezon/db';
import { asc } from 'drizzle-orm';
import {
  aiOutageTargetKey,
  claimAiOutageTarget,
  claimedAiOutageTargets,
  releaseAiOutageTarget,
  takeRecoveredAiOutageTargets,
  type AiOutageLarkClaim,
  type AiOutageLarkClaimRow,
} from './ai-outage-claims';
import { errorText } from './delivery';
import { formatVnDateTime } from './handoff-action';
import {
  buildAiOutageLarkCard,
  buildAiRecoveredLarkCard,
  describeAiOutageReason,
  notifyLark,
  type LarkCardMessage,
} from './lark';
import { getLarkGroupConfig, getLarkTargets } from './lark-groups';
import {
  isAccountLlmOutageErrorText,
  isLlmOutageErrorText,
  LLM_CALL_ERROR_PREFIX,
  type LlmClient,
} from './llm';
import { AI_AUTO_RESUME_PROBE_TIMEOUT_MS, probeLlm } from './llm-probe';
import type { AiRuntimeDeps } from './runtime';
import { getLarkConfig, type LarkConfig } from './settings';

type LarkDeps = Pick<AiRuntimeDeps, 'cipher' | 'config' | 'ctx' | 'fetch' | 'larkFallback' | 'logger'>;
type OutageDeps = LarkDeps & Pick<AiRuntimeDeps, 'llm'>;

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

const inboxUrl = (appUrl: string) => `${appUrl.replace(/\/+$/, '')}/inbox`;

const sendOptions = (deps: LarkDeps) => ({
  ...(deps.fetch ? { fetch: deps.fetch } : {}),
  now: deps.ctx.now,
});

export interface AiOutageLarkResult {
  /** Số nơi gửi Lark của hội thoại (getLarkTargets). */
  targets: number;
  /**
   * false = lỗi chập chờn mà gọi thử AI lại được (một lượt lẻ hỏng, AI không ngừng) ⇒ KHÔNG nhận quyền / không im lặng
   * nhóm nào; bên gọi báo hội thoại này như thẻ "Cần người" thường (escalateConversation).
   */
  confirmed: boolean;
  /** Số nơi lần này nhận quyền báo (chưa có dòng) / gửi thẻ thành công. */
  claimed: number;
  notified: number;
}

/**
 * Lượt chuyển người vì LỖI PHÍA AI: getLarkTargets theo bot. Có nơi CHƯA báo ⇒ confirmAiOutage (lỗi chập chờn phải gọi
 * thử hỏng tiếp) — không xác nhận ⇒ confirmed false, không đụng trạng thái. Xác nhận (hoặc mọi nơi đã báo) ⇒ với mỗi nơi
 * claimAiOutageTarget(aiOutageTargetKey(webhook)); nhận được ⇒ gửi thẻ buildAiOutageLarkCard (lý do rút gọn từ
 * `summary`, giờ bắt đầu, nút mở hộp thư); nơi đã báo ⇒ không gửi gì (chỉ ghi thêm model). Gửi thẻ lỗi ⇒ gỡ đúng dòng
 * vừa nhận (lần lỗi AI sau thử báo lại) + log warn. Lỗi DB / cấu hình ⇒ ném (bên gọi bắt — xem notifyAiOutageLarkSafe).
 */
export async function notifyAiOutageLark(
  db: Db,
  deps: OutageDeps,
  input: { conversationId: string; chatbotId: string | null; summary: string; model: string },
): Promise<AiOutageLarkResult> {
  const targets = await getLarkTargets(
    db,
    deps.cipher,
    { chatbotId: input.chatbotId },
    deps.larkFallback ?? undefined,
    deps.logger,
  );
  const result: AiOutageLarkResult = { targets: targets.length, confirmed: true, claimed: 0, notified: 0 };
  if (targets.length === 0) return result;
  const keyed = targets.map((target) => ({ target, targetKey: aiOutageTargetKey(target.webhookUrl) }));
  const already = await claimedAiOutageTargets(
    db,
    keyed.map((k) => k.targetKey),
  );
  if (keyed.some((k) => !already.has(k.targetKey)) && !(await confirmAiOutage(deps, input))) {
    result.confirmed = false;
    deps.logger.info(
      { conversationId: input.conversationId, model: input.model, reason: 'ai_outage_unconfirmed' },
      'Lỗi AI lẻ (gọi thử AI vẫn được) ⇒ không báo "AI tạm ngừng", không im lặng nhóm Lark',
    );
    return result;
  }
  const now = deps.ctx.now();
  const reason = describeAiOutageReason(input.summary);
  const card = buildAiOutageLarkCard({
    reason,
    since: formatVnDateTime(now),
    inboxUrl: inboxUrl(deps.config.appUrl),
  });
  await Promise.all(
    keyed.map(async ({ target, targetKey }) => {
      const claim: AiOutageLarkClaim = {
        larkGroupId: target.larkGroupId,
        since: now.toISOString(),
        reason,
        models: [input.model],
        claimId: randomUUID(),
      };
      if (!(await claimAiOutageTarget(db, targetKey, claim))) {
        deps.logger.info(
          {
            conversationId: input.conversationId,
            larkGroupId: target.larkGroupId,
            targetKey,
            reason: 'ai_outage',
          },
          'Bỏ qua thẻ Lark lỗi AI: nhóm đã nhận thẻ "AI tạm ngừng"',
        );
        return;
      }
      result.claimed += 1;
      try {
        await notifyLark(target, card, sendOptions(deps));
        result.notified += 1;
        deps.logger.info(
          {
            conversationId: input.conversationId,
            larkGroupId: target.larkGroupId,
            targetKey,
            model: input.model,
          },
          'Đã báo Lark "AI tạm ngừng" (một lần cho nhóm)',
        );
      } catch (error) {
        // Chưa báo được ⇒ thôi giữ chỗ: lần lỗi AI sau thử báo lại (không im lặng mà nhóm chưa hề biết).
        await releaseAiOutageTarget(db, targetKey, claim.claimId).catch((releaseError: unknown) => {
          deps.logger.warn(
            { larkGroupId: target.larkGroupId, targetKey, err: errorText(releaseError) },
            'Không gỡ được trạng thái "đã báo AI tạm ngừng" sau khi gửi Lark lỗi',
          );
        });
        deps.logger.warn(
          { conversationId: input.conversationId, larkGroupId: target.larkGroupId, err: errorText(error) },
          'Không gửi được thẻ Lark "AI tạm ngừng"',
        );
      }
    }),
  );
  return result;
}

/**
 * notifyAiOutageLark nhưng KHÔNG BAO GIỜ ném (lỗi chỉ log warn — không làm hỏng chuyển người). Trả `confirmed` (false =
 * lỗi lẻ, AI vẫn chạy ⇒ bên gọi báo thẻ thường); lỗi DB / cấu hình ⇒ true (không gửi thêm thẻ — giữ hành vi im lặng).
 */
export async function notifyAiOutageLarkSafe(
  db: Db,
  deps: OutageDeps,
  input: { conversationId: string; chatbotId: string | null; summary: string; model: string },
): Promise<{ confirmed: boolean }> {
  try {
    const out = await notifyAiOutageLark(db, deps, input);
    return { confirmed: out.confirmed };
  } catch (error) {
    deps.logger.warn(
      { conversationId: input.conversationId, err: errorText(error) },
      'Không báo được Lark "AI tạm ngừng"',
    );
    return { confirmed: true };
  }
}

/** Cấu hình của một nhóm (null = nhóm chung); không còn / không đọc được ⇒ null. */
async function readLarkConfig(
  db: Db,
  deps: LarkDeps,
  larkGroupId: string | null,
): Promise<LarkConfig | null> {
  try {
    if (larkGroupId === null) return await getLarkConfig(db, deps.cipher, deps.larkFallback ?? undefined);
    return await getLarkGroupConfig(db, deps.cipher, larkGroupId);
  } catch {
    return null;
  }
}

/**
 * Cấu hình gửi của một nơi đã báo (đọc lại lúc gửi — dòng không lưu webhook/secret): nhóm gợi ý (`larkGroupId`) nếu
 * webhook của nó vẫn băm ra đúng targetKey; không (nhóm bị xóa / đổi webhook) ⇒ tìm nhóm khác hoặc nhóm chung có
 * webhook khớp. null = không còn nơi nào dùng webhook đó.
 */
async function resolveClaimTarget(
  db: Db,
  deps: LarkDeps,
  row: AiOutageLarkClaimRow,
): Promise<LarkConfig | null> {
  const matches = (config: LarkConfig | null): config is LarkConfig =>
    config !== null && aiOutageTargetKey(config.webhookUrl) === row.targetKey;
  const hinted = await readLarkConfig(db, deps, row.larkGroupId);
  if (matches(hinted)) return hinted;
  const groups = await db
    .select({ id: larkGroups.id })
    .from(larkGroups)
    .orderBy(asc(larkGroups.name), asc(larkGroups.createdAt));
  for (const candidate of [...groups.map((g) => g.id), null]) {
    if (candidate === row.larkGroupId) continue;
    const config = await readLarkConfig(db, deps, candidate);
    if (matches(config)) return config;
  }
  return null;
}

export interface AiOutageRecoveryResult {
  /** Số nhóm hết trạng thái "đã báo AI tạm ngừng" / đã gửi thẻ "AI hoạt động lại" thành công. */
  cleared: number;
  notified: number;
}

/**
 * AI đã gọi thử được `okModels` ⇒ takeRecoveredAiOutageTargets (xóa nguyên tử các nhóm mà mọi model lỗi đã chạy lại;
 * trừ `manual`, đợt tạm ngừng phải dài ít nhất AI_OUTAGE_LARK_MIN_MS) rồi gửi MỘT thẻ buildAiRecoveredLarkCard cho
 * từng nơi đó (resolveClaimTarget: đọc lại cấu hình, webhook phải khớp targetKey; không còn nơi nào dùng ⇒ bỏ qua).
 * Lỗi gửi chỉ log warn (không báo lại).
 */
export async function recoverAiOutageLark(
  db: Db,
  deps: LarkDeps,
  input: { okModels: readonly string[]; manual?: boolean },
): Promise<AiOutageRecoveryResult> {
  const now = deps.ctx.now();
  const rows = await takeRecoveredAiOutageTargets(db, {
    okModels: input.okModels,
    now,
    manual: input.manual === true,
  });
  const result: AiOutageRecoveryResult = { cleared: rows.length, notified: 0 };
  await Promise.all(
    rows.map(async (row) => {
      try {
        const target = await resolveClaimTarget(db, deps, row);
        if (!target) {
          deps.logger.info(
            { larkGroupId: row.larkGroupId, targetKey: row.targetKey },
            'AI hoạt động lại: không còn nhóm Lark nào dùng webhook đã báo',
          );
          return;
        }
        const since = Date.parse(row.since);
        const card: LarkCardMessage = buildAiRecoveredLarkCard({
          since: Number.isFinite(since) ? formatVnDateTime(new Date(since)) : '—',
          at: formatVnDateTime(now),
          inboxUrl: inboxUrl(deps.config.appUrl),
        });
        await notifyLark(target, card, sendOptions(deps));
        result.notified += 1;
        deps.logger.info({ larkGroupId: row.larkGroupId }, 'Đã báo Lark "AI hoạt động lại"');
      } catch (error) {
        deps.logger.warn(
          { larkGroupId: row.larkGroupId, err: errorText(error) },
          'Không gửi được thẻ Lark "AI hoạt động lại"',
        );
      }
    }),
  );
  return result;
}
