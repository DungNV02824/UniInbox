// Hợp đồng thông báo LỖI HỆ THỐNG (nhóm Lark nhận lỗi, app_settings 'lark_errors'). Thẻ lỗi KHÔNG BAO GIỜ gửi vào nhóm
// nghiệp vụ; chưa cấu hình nhóm lỗi ⇒ chỉ ghi log. Mỗi "đợt" lỗi = MỘT dòng app_settings `system_error:<kind>[:<id>]`
// (keys.ts): nhận đợt bằng INSERT … ON CONFLICT DO NOTHING RETURNING (đúng một bên gửi thẻ "lỗi"), kết thúc bằng
// DELETE … RETURNING (đúng một bên gửi thẻ "hết lỗi").
import type { ChannelType, SystemErrorKind } from '@dezon/shared';
import type { CredentialsCipher } from '../channels/service';

/** Logger tối thiểu (pino của worker/api đều khớp). Notifier chỉ warn/info — không bao giờ ném lỗi ra bên gọi. */
export interface SystemErrorLogger {
  warn(obj: object, msg?: string): void;
  info(obj: object, msg?: string): void;
}

/** Phụ thuộc của notifier (api và worker đều dựng được; AI runtime dùng systemErrorDepsFromAi). */
export interface SystemErrorDeps {
  /** Giải mã secret của nhóm nhận lỗi. */
  cipher: CredentialsCipher;
  logger: SystemErrorLogger;
  /** APP_URL — link nút trên thẻ (trang Quản trị / hộp thư). */
  appUrl: string;
  fetch?: typeof fetch;
  /** Đồng hồ (test cố định). Thiếu ⇒ new Date(). */
  now?: () => Date;
}

/** Nguồn lỗi kho tệp (chỉ để ghi log / hiện trên thẻ). */
export type StorageErrorSource = 'inbound_attachment' | 'attachment_retry' | 'api_upload';

/** "Đối tượng" của một đợt lỗi — xác định khóa dòng trạng thái (systemErrorKey). */
export type SystemErrorSubject =
  | { kind: 'ai_outage' }
  /** larkGroupId null = nhóm chung (app_settings 'lark'). */
  | { kind: 'lark_webhook'; larkGroupId: string | null }
  | { kind: 'storage' }
  | { kind: 'channel'; channelAccountId: string };

/** Một lần phát hiện lỗi (reportSystemError). `error`: tiếng Việt/ngắn, KHÔNG chứa secret hay dữ liệu cá nhân khách. */
export type SystemErrorEvent =
  | {
      kind: 'ai_outage';
      /** Lý do đã rút gọn (describeAiOutageReason). */
      reason: string;
      /** Model đã lỗi (bot.model ?? model mặc định) — thêm vào models của đợt nếu đợt đã có. */
      model: string;
    }
  | {
      kind: 'lark_webhook';
      larkGroupId: string | null;
      /** Tên nhóm Lark nghiệp vụ, hoặc LARK_GLOBAL_GROUP_LABEL ('Nhóm chung'). */
      groupName: string;
      /** Thông điệp LarkNotifyError (vd. "Lark từ chối tin (mã 19001): …"). */
      error: string;
    }
  | { kind: 'storage'; source: StorageErrorSource; error: string }
  | {
      kind: 'channel';
      channelAccountId: string;
      /** Tên trang/kênh. */
      channelName: string;
      channelType: ChannelType;
      error: string;
    };

/** Kết thúc một đợt lỗi (resolveSystemError). */
export type SystemErrorResolution =
  | {
      kind: 'ai_outage';
      /** Chỉ kết thúc nếu MỌI model của đợt nằm trong danh sách này (đã gọi thử được). Bỏ qua = không kiểm. */
      okModels?: readonly string[];
      /** Chỉ kết thúc nếu đợt đã kéo dài ít nhất chừng này ms (job tự trả lại: AI_OUTAGE_LARK_MIN_MS; nút tay: 0). */
      minAgeMs?: number;
    }
  | { kind: 'lark_webhook'; larkGroupId: string | null; groupName: string }
  | { kind: 'storage' }
  | { kind: 'channel'; channelAccountId: string; channelName: string };

/** Giá trị jsonb của dòng app_settings `system_error:*`. */
export interface SystemErrorEpisodeValue {
  kind: SystemErrorKind;
  /** Mã ngẫu nhiên của đợt. */
  episodeId: string;
  /** ISO — lúc bắt đầu đợt. */
  since: string;
  /** ISO — lần cuối gửi được thẻ "lỗi" tới nhóm lỗi; null = chưa gửi được (nhóm lỗi chưa cấu hình / Lark lỗi). */
  lastNotifiedAt: string | null;
  /** Lỗi gần nhất (rút gọn). */
  error: string;
  /** Tên hiển thị (nhóm Lark / trang); '' nếu không có. */
  label: string;
  /** Chỉ ai_outage: model đã lỗi trong đợt (hoạt động lại = mọi model ở đây gọi thử được). */
  models?: string[];
}

export interface SystemErrorEpisode extends SystemErrorEpisodeValue {
  /** Khóa app_settings đầy đủ (`system_error:…`). */
  key: string;
}

/**
 * Kết quả reportSystemError:
 * - 'started': nhận được đợt mới (đã thử gửi thẻ "lỗi"; `notified` = gửi được).
 * - 'repeated': đợt đang có, đã quá hạn báo lại (lark_webhook: LARK_WEBHOOK_ERROR_REPEAT_MS) ⇒ gửi lại thẻ.
 * - 'active': đợt đang có, không gửi gì.
 * - 'failed': lỗi DB/khác (đã log warn).
 */
export interface SystemErrorReportResult {
  status: 'started' | 'repeated' | 'active' | 'failed';
  notified: boolean;
}

export interface ResolveSystemErrorOptions {
  /**
   * true ⇒ gửi thẻ "hết lỗi" khi đã xóa được ít nhất một dòng, kể cả đợt chưa từng gửi được thẻ (lastNotifiedAt null).
   * Mặc định: chỉ gửi khi đã xóa dòng VÀ dòng đó có lastNotifiedAt ≠ null (ai_outage: xóa được dòng cũ
   * 'ai_outage_lark:%' cũng tính là đã báo). Không xóa được dòng nào ⇒ KHÔNG gửi (kể cả true — tránh thẻ trùng khi hai
   * bên kết thúc đợt song song).
   */
  always?: boolean;
}
