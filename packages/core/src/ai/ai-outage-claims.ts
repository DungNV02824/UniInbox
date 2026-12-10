// Trạng thái đợt "AI tạm ngừng" (app_settings, không cần migration). Từ khi có nhóm Lark nhận lỗi, cả hệ thống có ĐÚNG
// MỘT đợt: dòng `system_error:ai_outage` (system-errors — nhận/kết thúc qua reportSystemError/resolveSystemError).
// Dòng CŨ `ai_outage_lark:<targetKey>` (mỗi webhook nghiệp vụ một dòng, trước khi có nhóm nhận lỗi) có thể còn trên
// production: còn dòng nào ⇒ vẫn coi là đợt đang diễn ra (isAiOutageActive — chặn thẻ tự động tới MỌI nhóm nghiệp vụ)
// và chỉ xóa khi AI hoạt động lại (ai-outage-lark recoverAiOutageLark). Chỉ dùng DB — không import lark-groups (vòng import).
import { appSettings, type Db } from '@dezon/db';
import { sql } from 'drizzle-orm';
import { LEGACY_AI_OUTAGE_LARK_KEY_PREFIX } from '../system-errors/keys';
import { getSystemErrorEpisode } from '../system-errors/state';

/**
 * Đợt tạm ngừng ngắn hơn chừng này KHÔNG được job tự trả lại kết thúc (trừ nút "Bật lại AI"): lỗi chập chờn (503 lúc
 * được lúc không) không làm nhóm nhận lỗi nhận dồn cặp thẻ "tạm ngừng" / "hoạt động lại".
 */
export const AI_OUTAGE_LARK_MIN_MS = 5 * 60_000;

const legacyPrefixSql = sql`left(${appSettings.key}, ${LEGACY_AI_OUTAGE_LARK_KEY_PREFIX.length}) = ${LEGACY_AI_OUTAGE_LARK_KEY_PREFIX}`;

/** Một dòng cũ `ai_outage_lark:*` (chỉ phần cần để kết thúc đợt). */
export interface LegacyAiOutageRow {
  key: string;
  /** Lúc bắt đầu (value.since; thiếu/sai ⇒ created_at của dòng). */
  since: Date;
  /** Model đã lỗi ghi trên dòng. */
  models: string[];
}

/** Mọi dòng cũ `ai_outage_lark:*` (thường rỗng; production có thể còn vài dòng từ trước khi có nhóm nhận lỗi). */
export async function listLegacyAiOutageRows(db: Pick<Db, 'select'>): Promise<LegacyAiOutageRow[]> {
  const rows = await db
    .select({ key: appSettings.key, value: appSettings.value, createdAt: appSettings.createdAt })
    .from(appSettings)
    .where(legacyPrefixSql);
  return rows.map((r) => {
    const v = (r.value && typeof r.value === 'object' ? r.value : {}) as Record<string, unknown>;
    const parsed = typeof v.since === 'string' ? Date.parse(v.since) : NaN;
    return {
      key: r.key,
      since: Number.isFinite(parsed) ? new Date(parsed) : r.createdAt,
      models: Array.isArray(v.models) ? v.models.filter((m): m is string => typeof m === 'string') : [],
    };
  });
}

/** Xóa NGUYÊN TỬ mọi dòng cũ (DELETE … RETURNING) ⇒ số dòng đã xóa (hai bên chạy song song: chỉ một bên > 0). */
export async function deleteLegacyAiOutageRows(db: Db): Promise<number> {
  const rows = await db.delete(appSettings).where(legacyPrefixSql).returning({ key: appSettings.key });
  return rows.length;
}

/** Kế hoạch kết thúc đợt "AI tạm ngừng" cho một lượt job tự trả lại. */
export interface AiOutageRecoveryPlan {
  /** Có đợt đang diễn ra (dòng `system_error:ai_outage` hoặc dòng cũ). */
  active: boolean;
  /** Đợt đủ lâu để kết thúc (`manual` ⇒ luôn true khi active): mọi dòng đã có từ AI_OUTAGE_LARK_MIN_MS trở lên. */
  due: boolean;
  /** Model (không trùng) đã lỗi trong đợt — phải gọi thử được hết mới kết thúc. */
  models: string[];
}

/**
 * Đọc đợt hiện tại (dòng mới + dòng cũ) ⇒ model cần gọi thử và đợt đã đủ lâu chưa (tính tới `now`; `manual` ⇒ bỏ qua
 * thời gian tối thiểu). Không có đợt ⇒ { active: false } (job không cần gọi thử AI cho Lark).
 */
export async function getAiOutageRecoveryPlan(
  db: Pick<Db, 'select'>,
  now: Date,
  manual: boolean,
): Promise<AiOutageRecoveryPlan> {
  const [episode, legacy] = await Promise.all([
    getSystemErrorEpisode(db, { kind: 'ai_outage' }),
    listLegacyAiOutageRows(db),
  ]);
  if (!episode && legacy.length === 0) return { active: false, due: false, models: [] };
  const cutoff = now.getTime() - AI_OUTAGE_LARK_MIN_MS;
  const starts = legacy.map((r) => r.since.getTime());
  if (episode) {
    const since = Date.parse(episode.since);
    // Không đọc được giờ bắt đầu ⇒ để resolveSystemError (điều kiện minAgeMs trong SQL) quyết định.
    if (Number.isFinite(since)) starts.push(since);
  }
  const models = new Set<string>([...(episode?.models ?? []), ...legacy.flatMap((r) => r.models)]);
  return { active: true, due: manual || starts.every((s) => s <= cutoff), models: [...models] };
}
