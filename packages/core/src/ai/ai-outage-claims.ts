// Trạng thái "đã báo AI tạm ngừng" theo từng NƠI NHẬN Lark, lưu trong app_settings (không cần migration): mỗi webhook đã
// nhận thẻ "AI tạm ngừng" có MỘT dòng key `ai_outage_lark:<targetKey>` — targetKey = aiOutageTargetKey(webhookUrl), băm
// sha256 của URL webhook đã chuẩn hóa (KHÔNG theo id nhóm: hai nhóm Lark, hoặc một nhóm và nhóm chung, có thể dùng cùng
// webhook = cùng một đoạn chat thật ⇒ phải chung một dòng, nếu không đoạn chat đó nhận hai thẻ "AI tạm ngừng" hoặc vẫn
// nhận thẻ tự động qua khóa chưa nhận). Còn dòng ⇒ mọi thông báo Lark TỰ ĐỘNG tới webhook đó bị chặn
// (notifyConversationLark { automatic }). Chỉ dùng DB — không import lark-groups (tránh vòng import).
import { createHash } from 'node:crypto';
import { appSettings, type Db } from '@dezon/db';
import { and, eq, inArray, sql } from 'drizzle-orm';

/** Tiền tố khóa app_settings của trạng thái "đã báo AI tạm ngừng". */
export const AI_OUTAGE_LARK_KEY_PREFIX = 'ai_outage_lark:';
/**
 * Đợt tạm ngừng ngắn hơn chừng này KHÔNG được job tự trả lại xóa (trừ nút "Bật lại AI"): lỗi chập chờn (503 lúc
 * được lúc không) không làm nhóm nhận dồn cặp thẻ "tạm ngừng" / "hoạt động lại".
 */
export const AI_OUTAGE_LARK_MIN_MS = 5 * 60_000;

/**
 * Giá trị dòng app_settings `ai_outage_lark:<targetKey>`. KHÔNG chứa webhook/secret: lúc gửi thẻ "AI hoạt động lại" đọc
 * lại cấu hình theo `larkGroupId` (gợi ý) rồi kiểm băm webhook khớp targetKey (không khớp ⇒ tìm nhóm/nhóm chung khớp).
 */
export interface AiOutageLarkClaim {
  /** Nhóm đã nhận quyền báo (gợi ý để đọc lại cấu hình); null = nhóm chung. */
  larkGroupId: string | null;
  /** ISO — lúc nhận thẻ "AI tạm ngừng". */
  since: string;
  /** Lý do đã rút gọn trên thẻ. */
  reason: string;
  /** Model đã lỗi (bot.model ?? model mặc định). Hoạt động lại = mọi model ở đây gọi thử được. */
  models: string[];
  /** Mã ngẫu nhiên của lần nhận — gỡ đúng dòng của mình khi gửi thẻ lỗi. */
  claimId: string;
}

export interface AiOutageLarkClaimRow extends AiOutageLarkClaim {
  targetKey: string;
}

/**
 * Chuẩn hóa URL webhook để so "cùng một nơi nhận": bỏ khoảng trắng, #hash, dấu / cuối đường dẫn; scheme + host chữ
 * thường (URL tự làm). Đường dẫn / query giữ nguyên chữ hoa-thường (token webhook). Không phải URL ⇒ chỉ trim.
 */
export function normalizeLarkWebhookUrl(webhookUrl: string): string {
  const trimmed = webhookUrl.trim();
  try {
    const url = new URL(trimmed);
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}${url.search}`;
  } catch {
    return trimmed;
  }
}

/**
 * Khóa trạng thái của MỘT nơi nhận Lark = `wh-` + 32 ký tự hex đầu của sha256(URL webhook đã chuẩn hóa). Theo webhook,
 * không theo id nhóm: nhiều nhóm (hoặc nhóm + nhóm chung) cùng webhook ⇒ cùng khóa. Băm không khóa bí mật: token webhook
 * là UUID ngẫu nhiên — không dò ngược được từ băm, và dòng app_settings không chứa URL.
 */
export const aiOutageTargetKey = (webhookUrl: string): string =>
  `wh-${createHash('sha256').update(normalizeLarkWebhookUrl(webhookUrl)).digest('hex').slice(0, 32)}`;

const settingKey = (targetKey: string) => `${AI_OUTAGE_LARK_KEY_PREFIX}${targetKey}`;
const prefixSql = sql`left(${appSettings.key}, ${AI_OUTAGE_LARK_KEY_PREFIX.length}) = ${AI_OUTAGE_LARK_KEY_PREFIX}`;

function parseClaim(key: string, value: unknown): AiOutageLarkClaimRow | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  return {
    targetKey: key.slice(AI_OUTAGE_LARK_KEY_PREFIX.length),
    larkGroupId: typeof v.larkGroupId === 'string' ? v.larkGroupId : null,
    since: typeof v.since === 'string' ? v.since : '',
    reason: typeof v.reason === 'string' ? v.reason : '',
    models: Array.isArray(v.models) ? v.models.filter((m): m is string => typeof m === 'string') : [],
    claimId: typeof v.claimId === 'string' ? v.claimId : '',
  };
}

/** targetKey (aiOutageTargetKey) nào trong danh sách đang "đã báo AI tạm ngừng" (một truy vấn theo khóa chính). */
export async function claimedAiOutageTargets(
  db: Pick<Db, 'select'>,
  targetKeys: readonly string[],
): Promise<Set<string>> {
  if (targetKeys.length === 0) return new Set();
  const rows = await db
    .select({ key: appSettings.key })
    .from(appSettings)
    .where(inArray(appSettings.key, [...new Set(targetKeys)].map(settingKey)));
  return new Set(rows.map((r) => r.key.slice(AI_OUTAGE_LARK_KEY_PREFIX.length)));
}

/**
 * Nhận quyền báo "AI tạm ngừng" cho một nơi nhận (targetKey = aiOutageTargetKey(webhook)): INSERT … ON CONFLICT (key) DO NOTHING RETURNING ⇒ đúng MỘT bên gọi
 * (dù nhiều job / nhiều worker lỗi cùng lúc) nhận true và gửi thẻ. Đã có dòng ⇒ chỉ thêm `model` vào models (để biết
 * phải chờ model nào hoạt động lại) ⇒ false.
 */
export async function claimAiOutageTarget(
  db: Db,
  targetKey: string,
  claim: AiOutageLarkClaim,
): Promise<boolean> {
  const key = settingKey(targetKey);
  const inserted = await db
    .insert(appSettings)
    .values({ key, value: claim })
    .onConflictDoNothing({ target: appSettings.key })
    .returning({ key: appSettings.key });
  if (inserted.length > 0) return true;
  const model = claim.models[0];
  if (model) {
    await db.execute(sql`
      update ${appSettings}
      set value = jsonb_set(value, '{models}', coalesce(value -> 'models', '[]'::jsonb) || jsonb_build_array(${model}::text)),
          updated_at = now()
      where key = ${key}
        and not (coalesce(value -> 'models', '[]'::jsonb) @> jsonb_build_array(${model}::text))`);
  }
  return false;
}

/** Gỡ dòng của ĐÚNG lần nhận `claimId` (gửi thẻ lỗi ⇒ lần lỗi AI sau thử báo lại). */
export async function releaseAiOutageTarget(db: Db, targetKey: string, claimId: string): Promise<boolean> {
  const rows = await db
    .delete(appSettings)
    .where(
      and(eq(appSettings.key, settingKey(targetKey)), sql`${appSettings.value} ->> 'claimId' = ${claimId}`),
    )
    .returning({ key: appSettings.key });
  return rows.length > 0;
}

/**
 * Model (không trùng) của các dòng có thể xóa ngay nếu AI chạy lại: `manual` ⇒ mọi dòng; không ⇒ dòng đã tồn tại ít
 * nhất AI_OUTAGE_LARK_MIN_MS tính tới `now`. Rỗng ⇒ không cần gọi thử AI cho Lark.
 */
export async function listRecoverableAiOutageModels(
  db: Pick<Db, 'select'>,
  now: Date,
  manual: boolean,
): Promise<string[]> {
  const rows = await db
    .select({ key: appSettings.key, value: appSettings.value })
    .from(appSettings)
    .where(prefixSql);
  const cutoff = now.getTime() - AI_OUTAGE_LARK_MIN_MS;
  const models = new Set<string>();
  for (const row of rows) {
    const claim = parseClaim(row.key, row.value);
    if (!claim) continue;
    const since = Date.parse(claim.since);
    if (!manual && Number.isFinite(since) && since > cutoff) continue;
    for (const m of claim.models) models.add(m);
  }
  return [...models];
}

/**
 * Xóa NGUYÊN TỬ (DELETE … RETURNING) các dòng mà mọi model đã ghi đều nằm trong `okModels` (và, trừ `manual`, đã tồn
 * tại ít nhất AI_OUTAGE_LARK_MIN_MS) ⇒ trả các dòng đã xóa (bên gọi gửi thẻ "AI hoạt động lại" đúng các nhóm đó). Hai
 * lượt chạy song song: mỗi dòng chỉ một bên nhận.
 */
export async function takeRecoveredAiOutageTargets(
  db: Db,
  input: { okModels: readonly string[]; now: Date; manual: boolean },
): Promise<AiOutageLarkClaimRow[]> {
  if (input.okModels.length === 0) return [];
  const okJson = JSON.stringify([...new Set(input.okModels)]);
  const cutoffIso = new Date(input.now.getTime() - AI_OUTAGE_LARK_MIN_MS).toISOString();
  const rows = await db
    .delete(appSettings)
    .where(
      and(
        prefixSql,
        input.manual
          ? undefined
          : sql`coalesce(nullif(${appSettings.value} ->> 'since', '')::timestamptz, ${appSettings.createdAt}) <= ${cutoffIso}::timestamptz`,
        sql`not exists (
          select 1 from jsonb_array_elements_text(coalesce(${appSettings.value} -> 'models', '[]'::jsonb)) m(model)
          where m.model <> all (array(select jsonb_array_elements_text(${okJson}::jsonb))))`,
      ),
    )
    .returning({ key: appSettings.key, value: appSettings.value });
  return rows.flatMap((r) => {
    const claim = parseClaim(r.key, r.value);
    return claim ? [claim] : [];
  });
}
