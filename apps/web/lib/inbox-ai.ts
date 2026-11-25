// Logic THUẦN của tính năng Chatbot AI trong hộp thư (trạng thái AI của hội thoại, cập nhật lạc quan,
// bộ lọc "AI đang lo", nhãn tin bot). Không phụ thuộc React để test độc lập.
import {
  DEFAULT_HANDOFF_ACK_LABEL,
  DEFAULT_HANDOFF_RESOLVE_LABEL,
  HANDOFF_REASON_LABELS,
  isAiPausedIndefinitely,
  type ChatbotRef,
  type ConversationSummary,
  type MessageDto,
  type UserRef,
} from '@dezon/shared';
import { dayKey, formatClock } from '@/lib/inbox-format';

/** Bộ lọc trạng thái AI phía web. 'handled' = "AI đang lo" (có chatbot và ai_mode auto). */
export type AiStateFilter = 'handled';

type AiFields = Pick<ConversationSummary, 'status' | 'aiMode' | 'chatbot' | 'aiPausedUntil' | 'handoff'>;

/** AI đang tạm dừng (nhân viên vừa nhắn) tại thời điểm `now` (ms). */
export function isAiPaused(c: Pick<ConversationSummary, 'aiPausedUntil'>, now: number): boolean {
  if (!c.aiPausedUntil) return false;
  const until = Date.parse(c.aiPausedUntil);
  return Number.isFinite(until) && until > now;
}

/** Dòng báo dừng khi bot "dừng hẳn" (agentReplyMode 'stop' ⇒ aiPausedUntil = AI_PAUSED_INDEFINITELY_ISO). */
export const AI_STOPPED_BY_AGENT_TEXT = 'Bot đã dừng vì nhân viên nhắn tin';

/**
 * Mốc hết tạm dừng theo giờ địa phương: hôm nay ⇒ "HH:mm"; ngày mai ⇒ "HH:mm ngày mai"; ngày khác ⇒
 * "HH:mm dd/MM" (khác năm ⇒ "HH:mm dd/MM/yyyy"). Thời gian tạm dừng có thể tới 1440 phút nên mốc dễ rơi sang hôm sau.
 */
function pauseEndLabel(iso: string, now: Date): string {
  const clock = formatClock(iso);
  const key = dayKey(iso);
  if (key === dayKey(now.toISOString())) return clock;
  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  if (key === dayKey(tomorrow.toISOString())) return `${clock} ngày mai`;
  const t = new Date(iso);
  const date = `${String(t.getDate()).padStart(2, '0')}/${String(t.getMonth() + 1).padStart(2, '0')}`;
  return t.getFullYear() === now.getFullYear() ? `${clock} ${date}` : `${clock} ${date}/${t.getFullYear()}`;
}

/**
 * Dòng báo tạm dừng của hội thoại: dừng hẳn ⇒ "Bot đã dừng vì nhân viên nhắn tin"; có giờ ⇒
 * "AI tạm dừng đến HH:mm[ ngày mai | dd/MM] vì nhân viên vừa nhắn" (thêm ngày khi mốc không phải hôm nay).
 */
export function aiPausedText(aiPausedUntil: string, now: Date | number = Date.now()): string {
  if (isAiPausedIndefinitely(aiPausedUntil)) return AI_STOPPED_BY_AGENT_TEXT;
  const until = pauseEndLabel(aiPausedUntil, new Date(now));
  return `AI tạm dừng đến ${until} vì nhân viên vừa nhắn`;
}

/**
 * Hội thoại "Cần người" mà bot VẪN trả lời khách: bot đặt aiHandoffMode 'continue' (AI tự chuyển người thì
 * ai_mode giữ 'auto'). Bot 'stop' / chuyển do từ khóa ⇒ ai_mode 'off' ⇒ false.
 */
export function botContinuesDuringHandoff(
  c: Pick<ConversationSummary, 'status' | 'aiMode' | 'chatbot'>,
): boolean {
  return c.status === 'pending_human' && c.aiMode === 'auto' && !!c.chatbot?.aiHandoffContinues;
}

export const BOT_CONTINUES_DURING_HANDOFF_TEXT = 'Bot vẫn đang trả lời khách';

/**
 * Dòng phụ trên banner "Cần người": bot vẫn trả lời ⇒ "Bot vẫn đang trả lời khách"; đang tạm dừng vì nhân viên
 * vừa nhắn (dải "AI tạm dừng…" hiện riêng) hoặc bot đã dừng ⇒ null.
 */
export function handoffBotNote(c: AiFields, now: number): string | null {
  return botContinuesDuringHandoff(c) && !isAiPaused(c, now) ? BOT_CONTINUES_DURING_HANDOFF_TEXT : null;
}

/**
 * Trạng thái chip 🤖 của bot ở dòng hội thoại (bỏ qua "Cần người", banner/biểu tượng cảnh báo lo phần đó):
 * 'active' đang trả lời, 'paused' tạm dừng vì nhân viên nhắn, 'off' bot đang tắt (kể cả chờ người ở chế độ dừng).
 */
export function chatbotChipState(c: AiFields, now: number): 'active' | 'paused' | 'off' {
  if (!c.chatbot || c.aiMode !== 'auto') return 'off';
  if (c.status === 'pending_human' && !botContinuesDuringHandoff(c)) return 'off';
  return isAiPaused(c, now) ? 'paused' : 'active';
}

/** Nhãn "bot có đang trả lời không" cạnh ô chọn Chatbot ở đầu khung chat. */
export interface BotReplyStatus {
  /** 'on' xanh lá (đang trả lời), 'paused' vàng (tạm dừng, sẽ tự chạy lại), 'off' xám (đang dừng). */
  tone: 'on' | 'paused' | 'off';
  /** Chữ ngắn trên nhãn. */
  label: string;
  /** Giải thích đầy đủ (tooltip / đọc màn hình): vì sao, và bấm gì để bot trả lời lại. */
  title: string;
}

export const BOT_REPLYING_LABEL = 'Bot đang trả lời';
export const BOT_STOPPED_LABEL = 'Bot đang dừng';

/**
 * Bot của hội thoại có đang trả lời khách không — cùng quy tắc với chip 🤖 ở danh sách (chatbotChipState), cộng thêm
 * công tắc AI chung (`aiEnabled` false ⇒ không bot nào trả lời). Không gắn bot ⇒ null (ô chọn đã ghi "Tắt").
 */
export function botReplyStatus(c: AiFields, now: number, aiEnabled: boolean): BotReplyStatus | null {
  if (!c.chatbot) return null;
  if (!aiEnabled) {
    return {
      tone: 'off',
      label: `${BOT_STOPPED_LABEL}: AI đang tắt`,
      title:
        'Công tắc AI chung đang tắt nên không bot nào trả lời khách — bấm "Bật lại AI" ở đầu danh sách hội thoại',
    };
  }
  const state = chatbotChipState(c, now);
  if (state === 'active') {
    return {
      tone: 'on',
      label: BOT_REPLYING_LABEL,
      title: botContinuesDuringHandoff(c)
        ? 'Bot vẫn trả lời khách trong lúc chờ nhân viên xử lý'
        : 'Bot sẽ tự trả lời các tin nhắn mới của khách',
    };
  }
  if (state === 'paused') {
    const until = c.aiPausedUntil!;
    const indefinite = isAiPausedIndefinitely(until);
    return {
      tone: indefinite ? 'off' : 'paused',
      label: indefinite
        ? `${BOT_STOPPED_LABEL}: nhân viên đã nhắn`
        : `Bot tạm dừng đến ${pauseEndLabel(until, new Date(now))}`,
      title: `${aiPausedText(until, now)} — bấm "Tiếp tục AI" để bot trả lời ngay`,
    };
  }
  if (c.status === 'pending_human') {
    return {
      tone: 'off',
      label: `${BOT_STOPPED_LABEL}: chờ nhân viên`,
      title: `Bot dừng vì hội thoại đã chuyển cho nhân viên — bấm "${handoffButtonLabels(c.chatbot).resolve}" để bot trả lời lại`,
    };
  }
  return {
    tone: 'off',
    label: BOT_STOPPED_LABEL,
    title: 'Bot đang tắt cho hội thoại này — bấm "Bật lại" để bot trả lời tiếp',
  };
}

/**
 * Trạng thái AI hiển thị của hội thoại:
 * - 'handoff': đang chờ người thật (pending_human);
 * - 'paused': có bot, ai_mode auto nhưng đang tạm dừng vì nhân viên vừa nhắn;
 * - 'active': bot đang tự trả lời;
 * - 'none': không có bot hoặc bot đang tắt cho hội thoại.
 */
export type ConversationAiState = 'handoff' | 'paused' | 'active' | 'none';

export function conversationAiState(c: AiFields, now: number): ConversationAiState {
  if (c.status === 'pending_human') return 'handoff';
  if (!c.chatbot || c.aiMode !== 'auto') return 'none';
  return isAiPaused(c, now) ? 'paused' : 'active';
}

/**
 * Trạng thái ô "Chatbot" ở đầu khung chat:
 * - 'handoff': đang chờ người thật ⇒ khóa ô chọn (bấm "Đã xong, trả lại cho AI" để bật lại bot);
 * - 'on': có bot và ai_mode auto (bot đang lo — kể cả đang tạm dừng ngắn hạn);
 * - 'off': còn gắn bot nhưng ai_mode off (ví dụ sau "Xong" hoặc sau khi chuyển người) ⇒ nút "Bật lại" (chữ "Bot đang dừng" ở BotReplyStatusBadge);
 * - 'none': chưa gắn bot.
 */
export type ChatbotControlState = 'handoff' | 'on' | 'off' | 'none';

export function chatbotControlState(
  c: Pick<ConversationSummary, 'status' | 'aiMode' | 'chatbot'>,
): ChatbotControlState {
  if (c.status === 'pending_human') return 'handoff';
  if (!c.chatbot) return 'none';
  return c.aiMode === 'auto' ? 'on' : 'off';
}

/** Gợi ý khi ô chọn bị khóa vì hội thoại đang chờ người thật. */
export const CHATBOT_LOCKED_HINT = "Bấm 'Đã xong, trả lại cho AI' để bật lại bot";

/** "AI đang lo": hội thoại có chatbot và ai_mode auto (kể cả đang tạm dừng ngắn hạn). */
export function matchesAiState(
  c: Pick<ConversationSummary, 'aiMode' | 'chatbot'>,
  filter: AiStateFilter | undefined,
): boolean {
  if (!filter) return true;
  return !!c.chatbot && c.aiMode === 'auto';
}

// ---------- Cập nhật lạc quan (trước khi máy chủ trả lời) ----------

/**
 * Bật bot (kể cả chọn lại đúng bot đang gắn) ⇒ ai_mode auto, xóa tạm dừng; nếu đang chờ người thì máy chủ
 * coi như "trả lại cho AI" (mở lại, đóng handoff). Tắt ⇒ off.
 */
export function withChatbot<T extends ConversationSummary>(c: T, bot: ChatbotRef | null): T {
  if (!bot) return { ...c, chatbot: null, aiMode: 'off', aiPausedUntil: null };
  const next: T = { ...c, chatbot: bot, aiMode: 'auto', aiPausedUntil: null };
  return c.status === 'pending_human' ? { ...next, status: 'open', handoff: null } : next;
}

/** "Tiếp tục AI": xóa tạm dừng. */
export function withAiResumed<T extends ConversationSummary>(c: T): T {
  return { ...c, aiPausedUntil: null };
}

/** "Nhận xử lý": ghi người nhận; hội thoại chưa phân công thì giao luôn cho người nhận. */
export function withHandoffAcknowledged<T extends ConversationSummary>(c: T, user: UserRef): T {
  return {
    ...c,
    assignedUser: c.assignedUser ?? user,
    handoff: c.handoff ? { ...c.handoff, acknowledgedBy: user } : c.handoff,
  };
}

/** "Đã xong, trả lại cho AI": mở lại, đóng handoff, bật lại AI nếu còn bot. */
export function withHandoffResolved<T extends ConversationSummary>(c: T): T {
  return {
    ...c,
    status: 'open',
    handoff: null,
    aiMode: c.chatbot ? 'auto' : c.aiMode,
    aiPausedUntil: null,
  };
}

/** Phản hồi API có thể là ConversationSummary hoặc `{ conversation }` (UpdateConversationResult). */
export function extractConversation(
  value: unknown,
  looksLike: (v: unknown) => v is ConversationSummary,
): ConversationSummary | null {
  if (looksLike(value)) return value;
  if (value && typeof value === 'object' && 'conversation' in value) {
    const inner = (value as { conversation: unknown }).conversation;
    if (looksLike(inner)) return inner;
  }
  return null;
}

// ---------- Hiển thị ----------

/** Nhãn người gửi của tin bot: "AI · <tên bot>" (senderLabel = tên bot), thiếu tên thì "AI". */
export function botSenderLabel(m: Pick<MessageDto, 'senderLabel'>): string {
  const name = m.senderLabel?.trim();
  return name ? `AI · ${name}` : 'AI';
}

/** Nhãn lý do chuyển người (mã lạ ⇒ "Lý do khác"). */
export function handoffReasonLabel(code: string | null | undefined): string {
  if (!code) return HANDOFF_REASON_LABELS.other;
  return (HANDOFF_REASON_LABELS as Record<string, string>)[code] ?? HANDOFF_REASON_LABELS.other;
}

export interface HandoffButtonLabels {
  /** Nút "nhận" (mặc định "Nhận xử lý"; bot có thể đặt riêng, vd. "Nghiệm thu"). */
  ack: string;
  /** Nút "xong" (mặc định "Đã xong, trả lại cho AI"; hội thoại không gắn bot ⇒ "Đã xong"). */
  resolve: string;
  /** true = bot đặt tên nút nhận riêng (dòng "Đã nhận bởi …" đổi thành `Đã bấm "<tên>" — …`). */
  customAck: boolean;
}

/** Chuỗi rỗng/toàn khoảng trắng coi như chưa đặt tên. */
function customLabel(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

/**
 * Tên hai nút trên banner "Cần người" theo bot của hội thoại — lấy từ chính hội thoại (ConversationSummary.chatbot
 * kèm handoffAckLabel/handoffResolveLabel khi bot đặt tên riêng) nên đúng cả khi bot đã tắt / danh sách bot chưa tải.
 * Không có tên riêng ⇒ tên mặc định; hội thoại không gắn bot ⇒ nút xong là "Đã xong".
 */
export function handoffButtonLabels(
  chatbot: Pick<ChatbotRef, 'id' | 'handoffAckLabel' | 'handoffResolveLabel'> | null | undefined,
): HandoffButtonLabels {
  const ack = customLabel(chatbot?.handoffAckLabel);
  const resolve = customLabel(chatbot?.handoffResolveLabel);
  return {
    ack: ack ?? DEFAULT_HANDOFF_ACK_LABEL,
    resolve: chatbot ? (resolve ?? DEFAULT_HANDOFF_RESOLVE_LABEL) : 'Đã xong',
    customAck: ack !== null && ack !== DEFAULT_HANDOFF_ACK_LABEL,
  };
}

/** Gợi ý khi ô chọn bot bị khóa vì đang chờ người: nêu đúng tên nút "xong" của bot. */
export function chatbotLockedHint(
  chatbot: Pick<ChatbotRef, 'id' | 'handoffResolveLabel'> | null | undefined,
): string {
  return `Bấm '${customLabel(chatbot?.handoffResolveLabel) ?? DEFAULT_HANDOFF_RESOLVE_LABEL}' để bật lại bot`;
}

/** Dòng dưới banner sau khi đã bấm nút nhận: "Đã nhận bởi bạn" / `Đã bấm "Nghiệm thu" — Lan`. */
export function handoffAckedText(
  labels: Pick<HandoffButtonLabels, 'ack' | 'customAck'>,
  who: string,
): string {
  return labels.customAck ? `Đã bấm "${labels.ack}" — ${who}` : `Đã nhận bởi ${who}`;
}

export const HANDOFF_AI_OUTAGE_NOTE =
  'AI tạm lỗi (hết hạn mức / quá tải) — bot sẽ tự trả lời lại khi AI hoạt động, hoặc bấm "Bật lại AI ngay" sau khi nạp tiền.';

/**
 * Dòng tông vàng trên banner "Cần người" khi chuyển người vì LỖI PHÍA AI (handoff.autoResume): hệ thống sẽ tự trả lại
 * cho bot khi AI hoạt động. Server chỉ đặt autoResume khi worker VẪN SẼ trả lại (chưa ai nhận, chưa ai nhắn khách,
 * bot còn gắn và bật…). Nhân viên đã nhận xử lý / đã gỡ bot (cập nhật lạc quan trước khi server trả về) ⇒ hệ thống
 * không tự trả lại nữa ⇒ null (không hứa sai).
 */
export function handoffAiOutageNote(
  c: Pick<ConversationSummary, 'status' | 'handoff' | 'chatbot'>,
): string | null {
  const h = c.handoff;
  return c.status === 'pending_human' && c.chatbot && h?.autoResume && !h.acknowledgedBy
    ? HANDOFF_AI_OUTAGE_NOTE
    : null;
}

/** Chú thích biểu tượng "Cần người" ở dòng hội thoại: lý do (+ "· lỗi AI") (+ "· đã nhận bởi …"). */
export function handoffRowTitle(handoff: ConversationSummary['handoff']): string {
  if (!handoff) return 'Cần người xử lý';
  const outage = handoff.autoResume ? ' · lỗi AI' : '';
  const acked = handoff.acknowledgedBy ? ` · đã nhận bởi ${handoff.acknowledgedBy.name}` : '';
  return `Cần người: ${handoffReasonLabel(handoff.reasonCode)}${outage}${acked}`;
}

export interface ChatbotOption {
  id: string;
  label: string;
}

/**
 * Lựa chọn của ô "Chatbot" ở khung chat: bot đang bật (theo tên); bot đang gắn mà đã tắt / không còn
 * trong danh sách vẫn hiện (kèm "(đã tắt)") để ô chọn không nói sai.
 */
export function chatbotSelectOptions(
  bots: readonly { id: string; name: string; isActive: boolean }[],
  current: ChatbotRef | null | undefined,
): ChatbotOption[] {
  const active = bots
    .filter((b) => b.isActive)
    .sort((a, b) => a.name.localeCompare(b.name, 'vi'))
    .map((b) => ({ id: b.id, label: b.name }));
  if (current && !active.some((o) => o.id === current.id)) {
    active.push({ id: current.id, label: `${current.name} (đã tắt)` });
  }
  return active;
}
