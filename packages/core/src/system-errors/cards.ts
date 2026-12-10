// Thẻ Lark gửi NHÓM NHẬN LỖI: một thẻ "lỗi" (started / nhắc lại) và một thẻ "hết lỗi" (resolved) cho mỗi loại lỗi hệ
// thống. Ngắn, tiếng Việt, KHÔNG chứa dữ liệu cá nhân khách; giờ Việt Nam; nút tới trang Quản trị / hộp thư (APP_URL).
import { SYSTEM_ERROR_TITLES, type ChannelType, type SystemErrorKind } from '@dezon/shared';
import { escapeLarkMd, type LarkCardMessage } from '../ai/lark';
import type { StorageErrorSource } from './types';

const VN_TIME = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Ho_Chi_Minh',
  hour: '2-digit',
  minute: '2-digit',
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hourCycle: 'h23',
});

/** "HH:mm dd/MM/yyyy" theo giờ Việt Nam; ISO sai ⇒ '—'. */
export function formatSystemErrorTime(at: Date | string): string {
  const d = typeof at === 'string' ? new Date(at) : at;
  if (Number.isNaN(d.getTime())) return '—';
  const parts = Object.fromEntries(VN_TIME.formatToParts(d).map((p) => [p.type, p.value]));
  return `${parts.hour}:${parts.minute} ${parts.day}/${parts.month}/${parts.year}`;
}

/** Khoảng thời gian ngắn gọn: "45 giây", "12 phút", "2 giờ 5 phút", "3 ngày 4 giờ". */
export function formatSystemErrorDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return `${Math.max(1, Math.round(ms / 1000))} giây`;
  if (minutes < 60) return `${minutes} phút`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours} giờ ${minutes % 60} phút` : `${hours} giờ`;
  const days = Math.floor(hours / 24);
  return hours % 24 ? `${days} ngày ${hours % 24} giờ` : `${days} ngày`;
}

/** Độ dài tối đa của thông điệp lỗi trên thẻ. */
export const SYSTEM_ERROR_TEXT_MAX = 300;

/** Rút gọn lỗi cho thẻ / dòng trạng thái: gộp khoảng trắng, tối đa SYSTEM_ERROR_TEXT_MAX ký tự. */
export function shortenSystemErrorText(text: string): string {
  const flat = text.trim().replace(/\s+/g, ' ');
  if (!flat) return 'Lỗi không rõ';
  return flat.length > SYSTEM_ERROR_TEXT_MAX ? `${flat.slice(0, SYSTEM_ERROR_TEXT_MAX - 1)}…` : flat;
}

/** Thông điệp lỗi (Error ⇒ message, còn lại ⇒ String) đã rút gọn. */
export function systemErrorText(error: unknown): string {
  return shortenSystemErrorText(error instanceof Error ? error.message : String(error));
}

const CHANNEL_TYPE_LABELS: Record<ChannelType, string> = {
  messenger: 'Facebook Messenger',
  zalo_oa: 'Zalo OA',
  zalo_personal: 'Zalo cá nhân',
};

const STORAGE_SOURCE_LABELS: Record<StorageErrorSource, string> = {
  inbound_attachment: 'Lưu tệp khách gửi',
  attachment_retry: 'Tự tải lại tệp lỗi',
  api_upload: 'Nhân viên tải tệp lên',
};

export const channelTypeLabel = (type: ChannelType): string => CHANNEL_TYPE_LABELS[type] ?? type;
export const storageSourceLabel = (source: StorageErrorSource): string =>
  STORAGE_SOURCE_LABELS[source] ?? source;

const baseUrl = (appUrl: string) => appUrl.replace(/\/+$/, '');

/** Trang mà nút trên thẻ mở, theo loại lỗi. */
export function systemErrorLink(kind: SystemErrorKind, appUrl: string): { label: string; url: string } {
  switch (kind) {
    case 'lark_webhook':
      return { label: 'Mở Cài đặt Lark', url: `${baseUrl(appUrl)}/admin/settings` };
    case 'channel':
      return { label: 'Mở Quản trị kênh', url: `${baseUrl(appUrl)}/admin/channels` };
    case 'ai_outage':
    case 'storage':
      return { label: 'Mở hộp thư', url: `${baseUrl(appUrl)}/inbox` };
  }
}

/** Gợi ý xử lý (plain text) trên thẻ "lỗi". */
export const SYSTEM_ERROR_HINTS: Record<SystemErrorKind, string> = {
  ai_outage:
    'Hội thoại bot không trả lời được chuyển sang "Cần người" và tự trả lại cho bot khi AI hoạt động lại. Thông báo tự động vào các nhóm Lark nghiệp vụ tạm dừng cho tới lúc đó — vui lòng theo dõi trực tiếp trong hộp thư. Kiểm tra tài khoản / hạn mức Gemini tại AI Studio.',
  lark_webhook:
    'Webhook của nhóm có thể đã bị xóa, đổi hoặc hết hạn. Vào Quản trị → Cài đặt → Lark, dán webhook mới cho nhóm này rồi bấm "Gửi thử".',
  storage:
    'Ổ đĩa máy chủ có thể đã đầy hoặc kho ảnh (SeaweedFS/S3) không hoạt động — kiểm tra dung lượng ổ đĩa và dịch vụ kho. Tệp khách gửi trong lúc lỗi sẽ được tự tải lại khi kho hoạt động lại.',
  channel:
    'Vào Quản trị → Kênh, kết nối lại trang này (đăng nhập lại tài khoản quản trị trang) để tiếp tục nhận và gửi tin.',
};

/** Dữ liệu chung của thẻ "lỗi" (started / nhắc lại). */
export interface SystemErrorStartedCardInput {
  kind: SystemErrorKind;
  /** Lỗi (đã rút gọn, chưa escape). */
  error: string;
  /** ISO — lúc bắt đầu đợt. */
  since: string;
  appUrl: string;
  /** Thẻ nhắc lại (lark_webhook sau LARK_WEBHOOK_ERROR_REPEAT_MS). */
  repeat?: boolean;
  /** lark_webhook: tên nhóm; channel: tên trang. */
  label?: string;
  /** ai_outage: các model lỗi. */
  models?: readonly string[];
  /** storage: nơi phát hiện. */
  source?: StorageErrorSource;
  /** channel: loại kênh. */
  channelType?: ChannelType;
}

export interface SystemErrorResolvedCardInput {
  kind: SystemErrorKind;
  /** ISO — lúc bắt đầu đợt ('' nếu không rõ). */
  since: string;
  /** Lúc hết lỗi. */
  at: Date;
  appUrl: string;
  /** lark_webhook: tên nhóm; channel: tên trang. */
  label?: string;
}

type CardElement = Record<string, unknown>;

function field(label: string, value: string, short: boolean): CardElement {
  const v = value.trim() || '—';
  return { is_short: short, text: { tag: 'lark_md', content: `**${label}:**\n${escapeLarkMd(v)}` } };
}

function note(text: string): CardElement {
  return { tag: 'note', elements: [{ tag: 'plain_text', content: text }] };
}

function button(kind: SystemErrorKind, appUrl: string, primary: boolean): CardElement {
  const link = systemErrorLink(kind, appUrl);
  return {
    tag: 'action',
    actions: [
      {
        tag: 'button',
        text: { tag: 'plain_text', content: link.label },
        type: primary ? 'primary' : 'default',
        url: link.url,
      },
    ],
  };
}

function card(title: string, template: string, elements: CardElement[]): LarkCardMessage {
  return {
    msg_type: 'interactive',
    card: {
      config: { wide_screen_mode: true },
      header: { title: { tag: 'plain_text', content: title }, template },
      elements,
    },
  };
}

/** Nhãn dòng tên đối tượng (nhóm Lark / trang) theo loại. */
function labelField(kind: SystemErrorKind): string | null {
  if (kind === 'lark_webhook') return 'Nhóm Lark';
  if (kind === 'channel') return 'Trang';
  return null;
}

/**
 * Thẻ "lỗi" gửi nhóm nhận lỗi (header đỏ thẫm; nhắc lại ⇒ cam). Các dòng: tên nhóm/trang (nếu có), loại kênh / model /
 * nơi phát hiện, Lỗi, Bắt đầu lúc (giờ VN); ghi chú gợi ý xử lý; nút tới trang liên quan.
 */
export function buildSystemErrorStartedCard(input: SystemErrorStartedCardInput): LarkCardMessage {
  const fields: CardElement[] = [];
  const labelName = labelField(input.kind);
  if (labelName) fields.push(field(labelName, input.label ?? '', true));
  if (input.kind === 'channel' && input.channelType) {
    fields.push(field('Kênh', channelTypeLabel(input.channelType), true));
  }
  if (input.kind === 'ai_outage' && input.models && input.models.length > 0) {
    fields.push(field('Model', input.models.join(', '), true));
  }
  if (input.kind === 'storage' && input.source) {
    fields.push(field('Phát hiện khi', storageSourceLabel(input.source), true));
  }
  fields.push(field(input.repeat ? 'Lỗi từ' : 'Bắt đầu lúc', formatSystemErrorTime(input.since), true));
  fields.push(field(input.kind === 'ai_outage' ? 'Lý do' : 'Lỗi', input.error, false));
  const elements: CardElement[] = [{ tag: 'div', fields }, note(SYSTEM_ERROR_HINTS[input.kind])];
  if (input.repeat) {
    elements.push(note('Nhắc lại sau 24 giờ — nhóm này vẫn chưa gửi được.'));
  }
  elements.push(button(input.kind, input.appUrl, true));
  const title = input.repeat
    ? `⏰ Nhắc lại: ${SYSTEM_ERROR_TITLES[input.kind].started.replace(/^⚠️\s*/, '')}`
    : SYSTEM_ERROR_TITLES[input.kind].started;
  return card(title, input.repeat ? 'orange' : 'carmine', elements);
}

/** Ghi chú thẻ "hết lỗi" theo loại. */
const RESOLVED_NOTES: Record<SystemErrorKind, string> = {
  ai_outage:
    'Hội thoại "Cần người" vì lỗi AI được tự trả lại cho bot. Thông báo Lark vào các nhóm nghiệp vụ hoạt động bình thường trở lại.',
  lark_webhook: 'Thông báo vào nhóm này hoạt động bình thường trở lại.',
  storage: 'Lưu tệp hoạt động bình thường trở lại. Tệp lỗi trong lúc trước sẽ được tự tải lại.',
  channel: 'Trang nhận và gửi tin bình thường trở lại.',
};

/** Thẻ "hết lỗi" (header xanh lá): tên nhóm/trang (nếu có), Lỗi từ, Hết lỗi lúc, Kéo dài; ghi chú; nút. */
export function buildSystemErrorResolvedCard(input: SystemErrorResolvedCardInput): LarkCardMessage {
  const fields: CardElement[] = [];
  const labelName = labelField(input.kind);
  if (labelName) fields.push(field(labelName, input.label ?? '', false));
  const sinceMs = input.since ? Date.parse(input.since) : NaN;
  fields.push(field('Lỗi từ', input.since ? formatSystemErrorTime(input.since) : '—', true));
  fields.push(field('Hết lỗi lúc', formatSystemErrorTime(input.at), true));
  if (Number.isFinite(sinceMs)) {
    fields.push(field('Kéo dài', formatSystemErrorDuration(input.at.getTime() - sinceMs), true));
  }
  return card(SYSTEM_ERROR_TITLES[input.kind].resolved, 'green', [
    { tag: 'div', fields },
    note(RESOLVED_NOTES[input.kind]),
    button(input.kind, input.appUrl, false),
  ]);
}

/** Thẻ "Gửi thử" của nhóm nhận lỗi. */
export function buildSystemErrorTestCard(input: { appUrl: string; at: Date }): LarkCardMessage {
  return card('✅ Thử kết nối nhóm nhận thông báo lỗi — Dezon Inbox', 'green', [
    {
      tag: 'div',
      text: {
        tag: 'lark_md',
        content: escapeLarkMd(
          'Nhóm này sẽ nhận thông báo lỗi hệ thống: AI tạm ngừng, nhóm Lark không gửi được, kho ảnh lỗi, trang mất kết nối.',
        ),
      },
    },
    note(`Thẻ thử lúc ${formatSystemErrorTime(input.at)} — cấu hình đang hoạt động.`),
    {
      tag: 'action',
      actions: [
        {
          tag: 'button',
          text: { tag: 'plain_text', content: 'Mở Cài đặt' },
          type: 'default',
          url: `${baseUrl(input.appUrl)}/admin/settings`,
        },
      ],
    },
  ]);
}
