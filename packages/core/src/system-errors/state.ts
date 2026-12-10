// Đọc trạng thái đợt lỗi (chỉ SELECT). Nhận/kết thúc đợt nằm ở notifier.ts.
import { SYSTEM_ERROR_KINDS, type SystemErrorKind } from '@dezon/shared';
import { appSettings, type Db } from '@dezon/db';
import { eq, or, sql } from 'drizzle-orm';
import {
  LEGACY_AI_OUTAGE_LARK_KEY_PREFIX,
  SYSTEM_ERROR_KEY_PREFIX,
  systemErrorKey,
  systemErrorKindOfKey,
} from './keys';
import type { SystemErrorEpisode, SystemErrorSubject } from './types';

/** Đọc jsonb của dòng `system_error:*` (sai dạng ⇒ null). */
export function parseSystemErrorEpisode(key: string, value: unknown): SystemErrorEpisode | null {
  const kind = systemErrorKindOfKey(key);
  if (!kind || !value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  const str = (x: unknown) => (typeof x === 'string' ? x : '');
  return {
    key,
    kind,
    episodeId: str(v.episodeId),
    since: str(v.since),
    lastNotifiedAt: typeof v.lastNotifiedAt === 'string' && v.lastNotifiedAt ? v.lastNotifiedAt : null,
    error: str(v.error),
    label: str(v.label),
    ...(Array.isArray(v.models)
      ? { models: v.models.filter((m): m is string => typeof m === 'string') }
      : {}),
  };
}

/** Đợt lỗi đang diễn ra của một đối tượng; không có ⇒ null. */
export async function getSystemErrorEpisode(
  db: Pick<Db, 'select'>,
  subject: SystemErrorSubject,
): Promise<SystemErrorEpisode | null> {
  const key = systemErrorKey(subject);
  const [row] = await db
    .select({ value: appSettings.value })
    .from(appSettings)
    .where(eq(appSettings.key, key))
    .limit(1);
  return row ? parseSystemErrorEpisode(key, row.value) : null;
}

/** Mọi đợt lỗi đang diễn ra (lọc theo loại nếu có). Không gồm dòng cũ 'ai_outage_lark:%'. */
export async function listSystemErrorEpisodes(
  db: Pick<Db, 'select'>,
  kind?: SystemErrorKind,
): Promise<SystemErrorEpisode[]> {
  const prefix =
    kind && SYSTEM_ERROR_KINDS.includes(kind) ? `${SYSTEM_ERROR_KEY_PREFIX}${kind}` : SYSTEM_ERROR_KEY_PREFIX;
  const rows = await db
    .select({ key: appSettings.key, value: appSettings.value })
    .from(appSettings)
    .where(sql`left(${appSettings.key}, ${prefix.length}) = ${prefix}`);
  return rows.flatMap((r) => {
    const ep = parseSystemErrorEpisode(r.key, r.value);
    return ep && (!kind || ep.kind === kind) ? [ep] : [];
  });
}

/**
 * AI đang tạm ngừng (đợt `system_error:ai_outage`, HOẶC còn dòng cũ 'ai_outage_lark:%') ⇒ true. Trong lúc đó mọi thông
 * báo Lark TỰ ĐỘNG tới MỌI nhóm nghiệp vụ bị chặn (notifyConversationLark { automatic }). Một truy vấn (bảng nhỏ).
 */
export async function isAiOutageActive(db: Pick<Db, 'select'>): Promise<boolean> {
  const legacy = LEGACY_AI_OUTAGE_LARK_KEY_PREFIX;
  const [row] = await db
    .select({ key: appSettings.key })
    .from(appSettings)
    .where(
      or(
        eq(appSettings.key, systemErrorKey({ kind: 'ai_outage' })),
        sql`left(${appSettings.key}, ${legacy.length}) = ${legacy}`,
      ),
    )
    .limit(1);
  return Boolean(row);
}
