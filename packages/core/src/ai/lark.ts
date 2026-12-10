// Thông báo Lark qua Custom Bot webhook (interactive card), ký HMAC nếu có secret.
import { createHmac } from 'node:crypto';
import { SYSTEM_ERROR_TITLES } from '@dezon/shared';
import { LarkNotifyError } from './errors';
import type { LarkConfig } from './settings';

export interface HandoffCardInput {
  contactName: string;
  channelName: string;
  /**
   * Nhãn tiếng Việt (HANDOFF_REASON_LABELS[reasonCode]). KHÔNG hiện thành dòng riêng trên thẻ; chỉ dùng thay Tóm tắt
   * khi tóm tắt trống.
   */
  reasonLabel: string;
  summary: string;
  /** `${APP_URL}/inbox/<conversationId>` */
  conversationUrl: string;
  /** Thẻ nhắc lại (chưa ai nhận sau handoffReminderMin phút của bot / HANDOFF_ESCALATE_AFTER_MIN). */
  reminder?: boolean;
  /**
   * Thẻ "chỉ báo nhân viên" (khách nhắn từ khóa notifyKeywords): hội thoại KHÔNG chuyển sang Cần người, bot vẫn
   * trả lời. Header vàng "🔔 Khách cần nhân viên — bot vẫn đang trả lời" + dòng ghi chú.
   */
  botContinues?: boolean;
  /**
   * Chuyển người vì LỖI PHÍA AI (handoff auto_resume: hết tiền, quá tải, hết thời gian chờ…) ⇒ thẻ (kể cả nhắc lại)
   * có dòng ghi chú LARK_AI_OUTAGE_NOTE.
   */
  aiOutage?: boolean;
  /** Thẻ thử từ POST /settings/lark/test. */
  test?: boolean;
}

/** Body JSON gửi tới webhook (msg_type 'interactive' + card). */
export interface LarkCardMessage {
  msg_type: 'interactive';
  card: Record<string, unknown>;
}

const LARK_MD_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '*': '&#42;',
  '~': '&#126;',
  '[': '&#91;',
  ']': '&#93;',
  _: '&#95;',
};

/** Escape ký tự đặc biệt của lark_md để tên/tóm tắt do khách/AI tạo không phá định dạng thẻ. */
export function escapeLarkMd(text: string): string {
  return text.replace(/[&<>*~[\]_]/g, (c) => LARK_MD_ESCAPES[c] ?? c);
}

function mdField(label: string, value: string, short: boolean) {
  const v = value.trim() || '—';
  return { is_short: short, text: { tag: 'lark_md', content: `**${label}:**\n${escapeLarkMd(v)}` } };
}

/** Ghi chú thẻ Lark của handoff vì lỗi phía AI (auto_resume). */
export const LARK_AI_OUTAGE_NOTE = 'Lỗi AI — sẽ tự trả lại cho bot khi AI hoạt động lại.';

/** Tiêu đề thẻ Lark khi chỉ báo nhân viên (bot vẫn trả lời). */
export const LARK_BOT_CONTINUES_TITLE = '🔔 Khách cần nhân viên — bot vẫn đang trả lời';

/**
 * Thẻ Lark: header (đỏ "🔔 Cần người xử lý" / vàng "🔔 Khách cần nhân viên — bot vẫn đang trả lời" (botContinues) /
 * cam "⏰ Nhắc lại: chưa ai nhận" / xanh "Thử kết nối Lark"), các dòng Khách, Kênh, Tóm tắt (lark_md, đã escape;
 * không có dòng "Lý do"), nút "Mở hội thoại" (url = conversationUrl).
 */
export function buildHandoffLarkCard(input: HandoffCardInput): LarkCardMessage {
  const header = input.test
    ? { title: '✅ Thử kết nối Lark — Dezon Inbox', template: 'green' }
    : input.reminder
      ? { title: '⏰ Nhắc lại: chưa ai nhận hội thoại', template: 'orange' }
      : input.botContinues
        ? { title: LARK_BOT_CONTINUES_TITLE, template: 'yellow' }
        : { title: '🔔 Cần người xử lý', template: 'red' };
  const elements: Record<string, unknown>[] = [
    {
      tag: 'div',
      fields: [
        mdField('Khách', input.contactName, true),
        mdField('Kênh', input.channelName, true),
        // Không hiện "Lý do" (nhãn phân loại hay lạc đề — chủ sản phẩm 27/11): chỉ Tóm tắt; tóm tắt trống mới dùng nhãn.
        mdField('Tóm tắt', input.summary.trim() || input.reasonLabel, false),
      ],
    },
  ];
  if (input.test) {
    elements.push({
      tag: 'note',
      elements: [{ tag: 'plain_text', content: 'Đây là thẻ thử — cấu hình Lark đang hoạt động.' }],
    });
  } else if (input.aiOutage) {
    elements.push({ tag: 'note', elements: [{ tag: 'plain_text', content: LARK_AI_OUTAGE_NOTE }] });
  } else if (input.botContinues && !input.reminder) {
    elements.push({
      tag: 'note',
      elements: [
        {
          tag: 'plain_text',
          content: 'Bot vẫn tiếp tục trả lời khách — hội thoại không chuyển sang "Cần người".',
        },
      ],
    });
  }
  elements.push({
    tag: 'action',
    actions: [
      {
        tag: 'button',
        text: { tag: 'plain_text', content: 'Mở hội thoại' },
        type: input.reminder || input.test ? 'default' : 'primary',
        url: input.conversationUrl,
      },
    ],
  });
  return {
    msg_type: 'interactive',
    card: {
      config: { wide_screen_mode: true },
      header: { title: { tag: 'plain_text', content: header.title }, template: header.template },
      elements,
    },
  };
}

/**
 * Tiêu đề thẻ Lark "AI tạm ngừng" (MỘT thẻ cho cả đợt AI lỗi, chỉ gửi NHÓM NHẬN LỖI) — cùng chuỗi với
 * SYSTEM_ERROR_TITLES.ai_outage.started.
 */
export const LARK_AI_OUTAGE_TITLE = SYSTEM_ERROR_TITLES.ai_outage.started;
/** Tiêu đề thẻ Lark "AI hoạt động lại" (nhóm nhận lỗi) — cùng chuỗi với SYSTEM_ERROR_TITLES.ai_outage.resolved. */
export const LARK_AI_RECOVERED_TITLE = SYSTEM_ERROR_TITLES.ai_outage.resolved;
/** Ghi chú thẻ "AI tạm ngừng": các nhóm nghiệp vụ không nhận thêm thông báo tự động nào cho tới khi AI chạy lại. */
export const LARK_AI_OUTAGE_QUIET_NOTE =
  'Sẽ không báo thêm cho tới khi AI hoạt động lại — kể cả yêu cầu của khách. Trong lúc này vui lòng theo dõi trực tiếp trong hộp thư.';
/** Độ dài tối đa lý do (lỗi gốc) trên thẻ "AI tạm ngừng". */
const AI_OUTAGE_REASON_MAX = 200;

/**
 * Lý do ngắn cho thẻ "AI tạm ngừng" từ tóm tắt handoff (`Lỗi gọi AI: <message>`): HTTP 402 / hết tiền nạp trước ⇒
 * "Hết tiền Gemini (HTTP 402) — cần nạp tiền tại AI Studio"; 429 ⇒ quá tải / vượt hạn mức; hết thời gian chờ; 5xx;
 * lỗi mạng; còn lại ⇒ lỗi gốc (bỏ tiền tố "Lỗi gọi AI: ", gộp khoảng trắng, tối đa 200 ký tự). Chưa escape.
 */
export function describeAiOutageReason(summary: string): string {
  const raw = summary
    .replace(/^Lỗi gọi AI:\s*/, '')
    .trim()
    .replace(/\s+/g, ' ');
  const status = Number(/Gemini HTTP (\d{3})/.exec(raw)?.[1] ?? NaN);
  if (status === 402 || /prepay|credits? (are |is )?depleted|billing/i.test(raw)) {
    return 'Hết tiền Gemini (HTTP 402) — cần nạp tiền tại AI Studio';
  }
  if (status === 429) return 'Gemini quá tải hoặc vượt hạn mức (HTTP 429)';
  if (/^Hết thời gian chờ AI/i.test(raw)) return 'Gemini phản hồi quá chậm (hết thời gian chờ)';
  if (status >= 500) return `Máy chủ Gemini đang lỗi (HTTP ${status})`;
  if (/^Lỗi gọi Gemini:/.test(raw)) return 'Không kết nối được tới Gemini (lỗi mạng)';
  if (!raw) return 'Lỗi gọi AI';
  return raw.length > AI_OUTAGE_REASON_MAX ? `${raw.slice(0, AI_OUTAGE_REASON_MAX - 1)}…` : raw;
}

export interface AiOutageCardInput {
  /** Lý do đã rút gọn (describeAiOutageReason). */
  reason: string;
  /** Giờ bắt đầu, đã định dạng (giờ Việt Nam). */
  since: string;
  /** `${APP_URL}/inbox` */
  inboxUrl: string;
}

/**
 * Thẻ Lark "AI tạm ngừng" — MỘT thẻ cho cả đợt (gửi nhóm nhận lỗi) khi AI lỗi phía AI (hết tiền, quá tải…), thay cho thẻ "Cần người"
 * của từng hội thoại. Không nhắc khách cụ thể nào. Header đỏ thẫm, dòng Lý do + Bắt đầu lúc (lark_md, đã escape), ghi
 * chú hội thoại chuyển "Cần người" và tự trả lại cho bot + LARK_AI_OUTAGE_QUIET_NOTE, nút "Mở hộp thư".
 */
export function buildAiOutageLarkCard(input: AiOutageCardInput): LarkCardMessage {
  return {
    msg_type: 'interactive',
    card: {
      config: { wide_screen_mode: true },
      header: { title: { tag: 'plain_text', content: LARK_AI_OUTAGE_TITLE }, template: 'carmine' },
      elements: [
        {
          tag: 'div',
          fields: [mdField('Lý do', input.reason, false), mdField('Bắt đầu lúc', input.since, true)],
        },
        {
          tag: 'div',
          text: {
            tag: 'lark_md',
            content:
              'Các hội thoại bot không trả lời được sẽ chuyển sang **"Cần người"** và **tự trả lại cho bot** khi AI hoạt động lại.',
          },
        },
        { tag: 'note', elements: [{ tag: 'plain_text', content: LARK_AI_OUTAGE_QUIET_NOTE }] },
        {
          tag: 'action',
          actions: [
            {
              tag: 'button',
              text: { tag: 'plain_text', content: 'Mở hộp thư' },
              type: 'primary',
              url: input.inboxUrl,
            },
          ],
        },
      ],
    },
  };
}

export interface AiRecoveredCardInput {
  /** Giờ bắt đầu tạm ngừng / giờ hoạt động lại, đã định dạng (giờ Việt Nam). */
  since: string;
  at: string;
  /** `${APP_URL}/inbox` */
  inboxUrl: string;
}

/**
 * Thẻ Lark "AI hoạt động lại" — một thẻ khi đợt "AI tạm ngừng" kết thúc (gửi nhóm nhận lỗi). Header xanh lá, dòng Tạm ngừng từ /
 * Hoạt động lại lúc, ghi chú thông báo Lark bình thường trở lại, nút "Mở hộp thư".
 */
export function buildAiRecoveredLarkCard(input: AiRecoveredCardInput): LarkCardMessage {
  return {
    msg_type: 'interactive',
    card: {
      config: { wide_screen_mode: true },
      header: { title: { tag: 'plain_text', content: LARK_AI_RECOVERED_TITLE }, template: 'green' },
      elements: [
        {
          tag: 'div',
          fields: [mdField('Tạm ngừng từ', input.since, true), mdField('Hoạt động lại lúc', input.at, true)],
        },
        {
          tag: 'note',
          elements: [
            {
              tag: 'plain_text',
              content:
                'Hội thoại "Cần người" vì lỗi AI được tự trả lại cho bot. Thông báo Lark hoạt động bình thường trở lại.',
            },
          ],
        },
        {
          tag: 'action',
          actions: [
            {
              tag: 'button',
              text: { tag: 'plain_text', content: 'Mở hộp thư' },
              type: 'default',
              url: input.inboxUrl,
            },
          ],
        },
      ],
    },
  };
}

export interface HandoffActionCardInput {
  /**
   * 'ack' = nút "nhận" (vd. "Nghiệm thu"); 'resolve' = nút "xong" (vd. "Đã chuyển tiền"); 'reject' = nút "Không đạt"
   * (bot đã báo khách lần gửi chưa đạt, yêu cầu chuyển người vẫn mở).
   */
  action: 'ack' | 'resolve' | 'reject';
  /** Nút "Không đạt": lý do nhân viên gõ (dòng "Lý do không đạt"). */
  rejectReason?: string;
  /** Tên nút nhân viên vừa bấm (tên riêng của bot hoặc mặc định). */
  buttonLabel: string;
  contactName: string;
  channelName: string;
  chatbotName: string;
  /** Tên nhân viên đã bấm. */
  actorName: string;
  /** Giờ bấm, đã định dạng (giờ Việt Nam). */
  at: string;
  /** Tóm tắt các yêu cầu chuyển người liên quan (vd. công trình + số ảnh + thù lao). */
  summaries: string[];
  conversationUrl: string;
}

/**
 * Thẻ Lark khi nhân viên bấm nút trên banner "Cần người" (bot bật handoffActionLark): header xanh lá
 * "✅ <tên nút>" (ack) / xanh dương "☑️ <tên nút>" (resolve) / đỏ "❌ <tên nút>" (reject), các dòng Khách, Kênh, Bot,
 * Người bấm, Lúc, Nội dung (+ "Lý do không đạt" với reject) (lark_md, đã escape), nút "Mở hội thoại".
 */
export function buildHandoffActionLarkCard(input: HandoffActionCardInput): LarkCardMessage {
  const header =
    input.action === 'ack'
      ? { title: `✅ ${input.buttonLabel}`, template: 'green' }
      : input.action === 'reject'
        ? { title: `❌ ${input.buttonLabel}`, template: 'red' }
        : { title: `☑️ ${input.buttonLabel}`, template: 'blue' };
  const content =
    input.summaries.length > 1
      ? input.summaries.map((s, i) => `${i + 1}. ${s.trim()}`).join('\n')
      : (input.summaries[0] ?? '');
  return {
    msg_type: 'interactive',
    card: {
      config: { wide_screen_mode: true },
      header: { title: { tag: 'plain_text', content: header.title }, template: header.template },
      elements: [
        {
          tag: 'div',
          fields: [
            mdField('Khách', input.contactName, true),
            mdField('Kênh', input.channelName, true),
            mdField('Bot', input.chatbotName, true),
            mdField('Người bấm', input.actorName, true),
            mdField('Lúc', input.at, true),
            mdField('Nội dung', content, false),
            ...(input.action === 'reject'
              ? [mdField('Lý do không đạt', input.rejectReason ?? '', false)]
              : []),
          ],
        },
        {
          tag: 'action',
          actions: [
            {
              tag: 'button',
              text: { tag: 'plain_text', content: 'Mở hội thoại' },
              type: 'default',
              url: input.conversationUrl,
            },
          ],
        },
      ],
    },
  };
}

export interface NotifyLarkOptions {
  fetch?: typeof fetch;
  now?: () => Date;
  /** Mặc định 10_000. */
  timeoutMs?: number;
}

/** Chữ ký Lark Custom Bot: base64(HMAC-SHA256(key = `${timestamp}\n${secret}`, message = '')). */
export function signLarkWebhook(timestampSec: number, secret: string): string {
  return createHmac('sha256', `${timestampSec}\n${secret}`).update('').digest('base64');
}

interface LarkResponseBody {
  code?: unknown;
  msg?: unknown;
  StatusCode?: unknown;
  StatusMessage?: unknown;
}

/**
 * POST JSON tới settings.webhookUrl. Có secret ⇒ thêm `timestamp` (giây) và
 * `sign` = base64(HMAC-SHA256(key = `${timestamp}\n${secret}`, message = '')) theo tài liệu Lark.
 * HTTP ≠ 2xx, body.code ≠ 0 (hoặc StatusCode ≠ 0), timeout hay lỗi mạng ⇒ LarkNotifyError
 * (tiếng Việt, không chứa secret).
 * Chỉ GỬI — không tự báo lỗi hệ thống: báo webhook nghiệp vụ hỏng nằm ở notifyConversationLark (lark-groups), còn
 * notifier lỗi hệ thống gọi thẳng hàm này để nhóm nhận lỗi hỏng không đệ quy.
 */
export async function notifyLark(
  settings: LarkConfig,
  card: LarkCardMessage,
  options?: NotifyLarkOptions,
): Promise<void> {
  const doFetch = options?.fetch ?? fetch;
  const timeoutMs = options?.timeoutMs ?? 10_000;
  const body: Record<string, unknown> = { ...card };
  if (settings.secret) {
    const timestamp = Math.floor((options?.now?.() ?? new Date()).getTime() / 1000);
    body.timestamp = String(timestamp);
    body.sign = signLarkWebhook(timestamp, settings.secret);
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  let res: Response;
  let text: string;
  try {
    res = await doFetch(settings.webhookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    text = await res.text();
  } catch (err) {
    if (timedOut) throw new LarkNotifyError(`Lark không phản hồi sau ${Math.round(timeoutMs / 1000)}s`);
    const reason = err instanceof Error ? err.message : String(err);
    throw new LarkNotifyError(`Không kết nối được tới Lark: ${reason.slice(0, 200)}`);
  } finally {
    clearTimeout(timer);
  }

  let parsed: LarkResponseBody | null = null;
  try {
    parsed = text ? (JSON.parse(text) as LarkResponseBody) : null;
  } catch {
    parsed = null;
  }
  if (!res.ok) {
    const msg = typeof parsed?.msg === 'string' ? `: ${parsed.msg.slice(0, 200)}` : '';
    throw new LarkNotifyError(`Lark trả lỗi HTTP ${res.status}${msg}`);
  }
  const code = parsed?.code ?? parsed?.StatusCode;
  if (code !== undefined && code !== 0) {
    const rawMsg = parsed?.msg ?? parsed?.StatusMessage;
    const msg = typeof rawMsg === 'string' ? rawMsg.slice(0, 200) : 'không rõ';
    throw new LarkNotifyError(`Lark từ chối tin (mã ${String(code)}): ${msg}`);
  }
}
