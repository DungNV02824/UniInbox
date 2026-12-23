// Thẻ Lark "Khách để lại SĐT" khi hội thoại đang chờ người: hội thoại đã chuyển sang "Cần người" (bot thường đã dừng),
// chưa ai bấm "Nhận xử lý", khách nhắn thêm một tin có SĐT ⇒ báo nhóm Lark của bot (cùng đường notifyConversationLark
// với thẻ "Cần người"). Trước đây tin này nằm im trong hộp thư — vd. bot tự nói "bộ phận kinh doanh sẽ liên hệ", hệ
// thống tự chuyển người (thẻ lúc chuyển chưa có SĐT, hoặc bị tắt với loại tự chuyển), rồi khách gửi Zalo 3 phút sau.
import { channelAccounts, contacts, conversations, handoffs, messages, type Db } from '@dezon/db';
import { and, desc, eq, gte, isNull, lt, or } from 'drizzle-orm';
import { extractVnPhones } from '../contacts/capture';
import { errorText } from './delivery';
import { conversationUrl } from './escalate';
import { escapeLarkMd, type LarkCardMessage } from './lark';
import { notifyConversationLark } from './lark-groups';
import type { AiRuntimeDeps } from './runtime';

/** Tiêu đề thẻ. */
export const LARK_PENDING_PHONE_TITLE = '📞 Khách để lại SĐT — đang chờ nhân viên';
/** Độ dài tối đa nội dung tin khách trên thẻ. */
export const LARK_PENDING_PHONE_TEXT_MAX = 500;

export interface PendingPhoneCardInput {
  contactName: string;
  channelName: string;
  phones: readonly string[];
  messageText: string;
  /** `${APP_URL}/inbox/<conversationId>` */
  conversationUrl: string;
}

function field(label: string, value: string, short: boolean) {
  const v = value.trim() || '—';
  return { is_short: short, text: { tag: 'lark_md', content: `**${label}:**\n${escapeLarkMd(v)}` } };
}

/** Thẻ cam: Khách, Kênh, SĐT, Tin nhắn (≤ LARK_PENDING_PHONE_TEXT_MAX ký tự), ghi chú, nút "Mở hội thoại". */
export function buildPendingPhoneLarkCard(input: PendingPhoneCardInput): LarkCardMessage {
  const chars = Array.from(input.messageText.replace(/\s+/g, ' ').trim());
  const text =
    chars.length > LARK_PENDING_PHONE_TEXT_MAX
      ? `${chars.slice(0, LARK_PENDING_PHONE_TEXT_MAX - 1).join('')}…`
      : chars.join('');
  return {
    msg_type: 'interactive',
    card: {
      config: { wide_screen_mode: true },
      header: { title: { tag: 'plain_text', content: LARK_PENDING_PHONE_TITLE }, template: 'orange' },
      elements: [
        {
          tag: 'div',
          fields: [
            field('Khách', input.contactName, true),
            field('Kênh', input.channelName, true),
            field('SĐT', input.phones.join(', '), false),
            field('Tin nhắn', text, false),
          ],
        },
        {
          tag: 'note',
          elements: [
            {
              tag: 'plain_text',
              content: 'Hội thoại đang chờ nhân viên, chưa ai nhận xử lý. Khách vừa nhắn thêm tin có SĐT.',
            },
          ],
        },
        {
          tag: 'action',
          actions: [
            {
              tag: 'button',
              text: { tag: 'plain_text', content: 'Mở hội thoại' },
              type: 'primary',
              url: input.conversationUrl,
            },
          ],
        },
      ],
    },
  };
}

export type PendingPhoneSkipReason =
  | 'not_customer_message'
  | 'no_phone'
  | 'not_pending_human'
  | 'no_open_handoff'
  | 'acknowledged'
  | 'already_notified';

export type PendingPhoneResult =
  | { notified: true; phones: string[] }
  | { notified: false; reason: PendingPhoneSkipReason };

/**
 * Tin khách `messageId` vừa lưu (hook onCustomerMessageStored) ⇒ gửi thẻ "Khách để lại SĐT" khi ĐỦ:
 * - tin của khách, có SĐT Việt Nam (extractVnPhones);
 * - hội thoại đang pending_human, có handoff MỞ (resolved_at null) và chưa ai "Nhận xử lý" (acknowledged_at null);
 * - SĐT chưa xuất hiện trong tin khách nào TRƯỚC tin này kể từ lúc handoff mở (mỗi SĐT báo một lần / lần chuyển người;
 *   chống trùng bằng DB nên không phụ thuộc Redis, đúng cả khi worker khởi động lại).
 * Gửi tới nhóm Lark của bot (notifyConversationLark, `automatic`: đang có đợt "AI tạm ngừng" thì bị bỏ như mọi thẻ tự động).
 */
export async function notifyPendingHumanPhone(
  db: Db,
  deps: AiRuntimeDeps,
  input: { conversationId: string; messageId: string },
): Promise<PendingPhoneResult> {
  const [msg] = await db
    .select({ senderType: messages.senderType, text: messages.text, sentAt: messages.sentAt })
    .from(messages)
    .where(and(eq(messages.id, input.messageId), eq(messages.conversationId, input.conversationId)));
  if (!msg || msg.senderType !== 'customer') return { notified: false, reason: 'not_customer_message' };
  const phones = extractVnPhones(msg.text ?? '');
  if (phones.length === 0) return { notified: false, reason: 'no_phone' };

  const [conv] = await db
    .select({
      status: conversations.status,
      chatbotId: conversations.chatbotId,
      contactName: contacts.displayName,
      channelName: channelAccounts.displayName,
    })
    .from(conversations)
    .innerJoin(contacts, eq(contacts.id, conversations.contactId))
    .innerJoin(channelAccounts, eq(channelAccounts.id, conversations.channelAccountId))
    .where(eq(conversations.id, input.conversationId));
  if (!conv || conv.status !== 'pending_human') return { notified: false, reason: 'not_pending_human' };

  const [handoff] = await db
    .select({ createdAt: handoffs.createdAt, acknowledgedAt: handoffs.acknowledgedAt })
    .from(handoffs)
    .where(and(eq(handoffs.conversationId, input.conversationId), isNull(handoffs.resolvedAt)))
    .orderBy(desc(handoffs.createdAt))
    .limit(1);
  if (!handoff) return { notified: false, reason: 'no_open_handoff' };
  if (handoff.acknowledgedAt) return { notified: false, reason: 'acknowledged' };

  // SĐT đã có trong tin khách trước tin này (từ lúc mở handoff) ⇒ đã báo rồi. Tin cùng giờ gửi: so thêm id để mỗi
  // SĐT chỉ được báo ở đúng một tin.
  const earlier = await db
    .select({ text: messages.text })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, input.conversationId),
        eq(messages.senderType, 'customer'),
        gte(messages.sentAt, handoff.createdAt),
        or(
          lt(messages.sentAt, msg.sentAt),
          and(eq(messages.sentAt, msg.sentAt), lt(messages.id, input.messageId)),
        ),
      ),
    );
  const seen = new Set(earlier.flatMap((m) => extractVnPhones(m.text ?? '')));
  const fresh = phones.filter((p) => !seen.has(p));
  if (fresh.length === 0) return { notified: false, reason: 'already_notified' };

  const card = buildPendingPhoneLarkCard({
    contactName: conv.contactName,
    channelName: conv.channelName,
    phones: fresh,
    messageText: msg.text ?? '',
    conversationUrl: conversationUrl(deps.config.appUrl, input.conversationId),
  });
  await notifyConversationLark(
    db,
    deps.cipher,
    { conversationId: input.conversationId, chatbotId: conv.chatbotId },
    card,
    {
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
      now: deps.ctx.now,
      fallback: deps.larkFallback ?? null,
      logger: deps.logger,
      automatic: true,
      appUrl: deps.config.appUrl,
    },
  );
  deps.logger.info({ conversationId: input.conversationId }, 'Đã báo Lark: khách để lại SĐT khi đang chờ người');
  return { notified: true, phones: fresh };
}

/** Như notifyPendingHumanPhone nhưng không bao giờ ném (hook tin đến không được hỏng vì Lark). */
export async function notifyPendingHumanPhoneSafe(
  db: Db,
  deps: AiRuntimeDeps,
  input: { conversationId: string; messageId: string },
): Promise<void> {
  try {
    await notifyPendingHumanPhone(db, deps, input);
  } catch (error) {
    deps.logger.warn(
      { conversationId: input.conversationId, err: errorText(error) },
      'Không gửi được thẻ Lark "khách để lại SĐT"',
    );
  }
}
