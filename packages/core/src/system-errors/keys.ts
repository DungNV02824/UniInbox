// Khóa app_settings của trạng thái đợt lỗi hệ thống (không cần migration: app_settings là key/value).
import { SYSTEM_ERROR_KINDS, type SystemErrorKind } from '@dezon/shared';
import type { SystemErrorSubject } from './types';

/** Tiền tố mọi dòng trạng thái đợt lỗi. */
export const SYSTEM_ERROR_KEY_PREFIX = 'system_error:';

/**
 * Tiền tố dòng CŨ "đã báo AI tạm ngừng" theo từng webhook nghiệp vụ (trước khi có nhóm nhận lỗi). Còn dòng nào ⇒ coi như
 * đợt AI tạm ngừng đang diễn ra (vẫn chặn thẻ tự động); xóa hết khi AI hoạt động lại.
 */
export const LEGACY_AI_OUTAGE_LARK_KEY_PREFIX = 'ai_outage_lark:';

/** id nhóm chung (app_settings 'lark') trong khóa lark_webhook. */
export const SYSTEM_ERROR_GLOBAL_LARK_ID = 'global';

/**
 * Khóa đầy đủ của một đợt lỗi:
 * - ai_outage ⇒ `system_error:ai_outage`
 * - lark_webhook ⇒ `system_error:lark_webhook:<larkGroupId | 'global'>`
 * - storage ⇒ `system_error:storage`
 * - channel ⇒ `system_error:channel:<channelAccountId>`
 * Nhận cả SystemErrorEvent / SystemErrorResolution (cùng trường xác định đối tượng).
 */
export function systemErrorKey(subject: SystemErrorSubject): string {
  switch (subject.kind) {
    case 'ai_outage':
      return `${SYSTEM_ERROR_KEY_PREFIX}ai_outage`;
    case 'lark_webhook':
      return `${SYSTEM_ERROR_KEY_PREFIX}lark_webhook:${subject.larkGroupId ?? SYSTEM_ERROR_GLOBAL_LARK_ID}`;
    case 'storage':
      return `${SYSTEM_ERROR_KEY_PREFIX}storage`;
    case 'channel':
      return `${SYSTEM_ERROR_KEY_PREFIX}channel:${subject.channelAccountId}`;
  }
}

/**
 * Tiền tố dòng "vừa hết lỗi" (chống chập chờn): `system_error:recent:<phần sau system_error:>` — giữ lúc gửi thẻ "hết
 * lỗi" gần nhất của một đối tượng. KHÔNG phải đợt lỗi (systemErrorKindOfKey ⇒ null, không nằm trong
 * listSystemErrorEpisodes); xóa cùng các dòng `system_error:%` trong test.
 */
export const SYSTEM_ERROR_RECENT_KEY_PREFIX = `${SYSTEM_ERROR_KEY_PREFIX}recent:`;

/** Khóa dòng "vừa hết lỗi" của một đối tượng (vd. `system_error:recent:lark_webhook:global`). */
export function systemErrorRecentKey(subject: SystemErrorSubject): string {
  return `${SYSTEM_ERROR_RECENT_KEY_PREFIX}${systemErrorKey(subject).slice(SYSTEM_ERROR_KEY_PREFIX.length)}`;
}

/** Loại lỗi của một khóa `system_error:*`; không phải khóa đợt lỗi ⇒ null. */
export function systemErrorKindOfKey(key: string): SystemErrorKind | null {
  if (!key.startsWith(SYSTEM_ERROR_KEY_PREFIX)) return null;
  const kind = key.slice(SYSTEM_ERROR_KEY_PREFIX.length).split(':', 1)[0];
  return (SYSTEM_ERROR_KINDS as readonly string[]).includes(kind ?? '') ? (kind as SystemErrorKind) : null;
}
