// Trí nhớ hội thoại của bot: điều khách ĐÃ cung cấp nhưng model không còn thấy trong CHATBOT_HISTORY_LIMIT tin cuối
// (hồ sơ khách đã lưu + tin cũ rút gọn) ⇒ bot không hỏi lại. Hàm thuần, không DB; đọc dữ liệu ở turn-input.ts.
import type { ContactProfileFieldValue } from '@dezon/db';
import { toProfileFieldDtos } from '../contacts/profile-fields';
import type { ChatHistoryItem } from './types';

/** Một thông tin đã lưu trong hồ sơ khách (contacts.phone / contacts.profile_fields). */
export interface KnownCustomerFact {
  label: string;
  value: string;
  /** Nhân viên sửa tay (nguồn 'user') ⇒ prompt ghi "nhân viên đã xác nhận". */
  byStaff?: boolean;
}

/** Trí nhớ của một lượt (loadTurnHistory tạo, buildChatbotPrompt dựng thành chữ). */
export interface CustomerMemory {
  facts: KnownCustomerFact[];
  /** Câu bên mình đã hỏi trong các tin cũ đó (askedQuestions trên tin CHƯA rút gọn), cũ ⇒ mới. */
  asked: string[];
  /** Tin CŨ HƠN khoảng lịch sử đầy đủ, đã rút gọn (compactEarlierMessages), tăng dần theo thời gian. */
  earlier: ChatHistoryItem[];
}

/** Tổng số ký tự tối đa của phần tin cũ rút gọn. */
export const EARLIER_MAX_CHARS = 10_000;
/** Phần dành riêng cho đoạn MỞ ĐẦU hội thoại (form quảng cáo, nhu cầu ban đầu) khi phải cắt bớt. */
export const EARLIER_OPENING_CHARS = 3_000;
/** Mỗi tin khách cũ giữ tối đa chừng này ký tự (phần đầu). */
export const EARLIER_CUSTOMER_MAX_CHARS = 600;
/** (Các) câu hỏi của bot/nhân viên ngay trước câu trả lời: giữ chừng này ký tự CUỐI (câu hỏi thường ở cuối tin). */
export const EARLIER_QUESTION_MAX_CHARS = 300;

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();
const HAS_CONTENT_RE = /[\p{L}\p{N}]/u;

function head(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max).join('')}…`;
}

function tail(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : `…${chars.slice(-max).join('')}`;
}

/** Các câu hỏi (kết thúc bằng "?") trong một tin; bỏ link, không cắt ở dấu chấm giữa số ("1.5 tỷ"). */
function questionsIn(text: string | null): string[] {
  return oneLine((text ?? '').replace(/https?:\/\/\S+/gi, ' '))
    .split(/(?<=[.!?…])\s+/u)
    .filter((s) => s.includes('?') && HAS_CONTENT_RE.test(s))
    .map((s) => s.slice(0, s.lastIndexOf('?') + 1));
}

/** Lời bên mình (bot/nhân viên) trước một câu trả lời ⇒ một dòng: mọi câu hỏi trong đó, không có thì đoạn cuối. */
function askedLine(ours: readonly ChatHistoryItem[]): ChatHistoryItem | null {
  const last = ours[ours.length - 1];
  if (!last) return null;
  const questions = ours.flatMap((o) => questionsIn(o.text));
  const from = ours.filter((o) => questionsIn(o.text).length > 0).pop() ?? last;
  return {
    role: from.role,
    text: tail(questions.join(' ') || last.text!, EARLIER_QUESTION_MAX_CHARS),
    ...(from.agentName ? { agentName: from.agentName } : {}),
  };
}

/**
 * Rút gọn các tin cũ: giữ lời KHÁCH (chữ/số, ảnh/tệp, hoặc biểu tượng/sticker trả lời một câu của bên mình) kèm các câu hỏi của
 * bot/nhân viên ngay trước đó, để câu trả lời cụt ("2 tỷ", "chưa có em", 👍) vẫn hiểu được. Lời bot khác bị bỏ. Câu hỏi
 * cuối chưa có trả lời trong phần này được giữ: câu trả lời có thể là tin đầu của khoảng lịch sử đầy đủ.
 * Vượt EARLIER_MAX_CHARS ⇒ giữ đoạn mở đầu (EARLIER_OPENING_CHARS) + phần MỚI NHẤT, bỏ đoạn giữa.
 */
export function compactEarlierMessages(messages: readonly ChatHistoryItem[]): ChatHistoryItem[] {
  const exchanges: { items: ChatHistoryItem[]; size: number }[] = [];
  const push = (items: ChatHistoryItem[]) =>
    // +20: nhãn, ghi chú ảnh của mỗi dòng.
    exchanges.push({ items, size: items.reduce((n, i) => n + (i.text?.length ?? 0) + 20, 0) });
  let ours: ChatHistoryItem[] = [];
  for (const m of messages) {
    const text = oneLine(m.text ?? '');
    if (m.role === 'system') continue;
    if (m.role !== 'customer') {
      if (text) ours.push({ ...m, text });
      continue;
    }
    const files = m.attachmentCount ?? 0;
    const symbol = text !== '' || m.hasSticker === true || m.hasGif === true;
    if (files === 0 && !HAS_CONTENT_RE.test(text) && !(symbol && ours.length > 0)) continue;
    const asked = askedLine(ours);
    ours = [];
    push([
      ...(asked ? [asked] : []),
      {
        role: 'customer',
        text: text ? head(text, EARLIER_CUSTOMER_MAX_CHARS) : null,
        ...(files > 0 ? { attachmentCount: files } : {}),
        ...(m.hasSticker ? { hasSticker: true } : {}),
        ...(m.hasGif ? { hasGif: true } : {}),
      },
    ]);
  }
  const trailing = askedLine(ours.filter((o) => questionsIn(o.text).length > 0));
  if (trailing) push([trailing]);

  let first = 0;
  let last = exchanges.length;
  let used = 0;
  while (first < last && used + exchanges[first]!.size <= EARLIER_OPENING_CHARS)
    used += exchanges[first++]!.size;
  while (last > first && used + exchanges[last - 1]!.size <= EARLIER_MAX_CHARS)
    used += exchanges[--last]!.size;
  return [...exchanges.slice(0, first), ...exchanges.slice(last)].flatMap((e) => e.items);
}

/** Hồ sơ khách ⇒ danh sách thông tin đã biết (bỏ giá trị trống/hỏng — toProfileFieldDtos; SĐT đứng đầu). */
export function knownCustomerFacts(contact: {
  phone: string | null;
  phoneSource: 'ai' | 'user' | null;
  profileFields: Record<string, ContactProfileFieldValue> | null;
}): KnownCustomerFact[] {
  const facts: KnownCustomerFact[] = [];
  const add = (label: string, value: string, byStaff: boolean) => {
    const v = oneLine(value);
    if (v) facts.push({ label: oneLine(label), value: head(v, 500), ...(byStaff ? { byStaff } : {}) });
  };
  add('Số điện thoại', contact.phone ?? '', contact.phoneSource === 'user');
  for (const f of toProfileFieldDtos(contact.profileFields)) {
    if (f.key !== 'phone') add(f.label, f.value, f.source === 'user');
  }
  return facts;
}

/** Số câu hỏi đã hỏi gần nhất đưa vào prompt. */
export const ASKED_QUESTIONS_MAX = 40;
const ASKED_QUESTION_MAX_CHARS = 140;

/**
 * Các câu bên mình (bot / nhân viên) ĐÃ hỏi khách, cũ ⇒ mới, bỏ trùng (`before` = danh sách của các tin cũ hơn). Model
 * nhanh hay bỏ sót câu mình đã hỏi khi hội thoại dài, nên liệt kê hẳn ra thay vì chỉ dặn "rà lại hội thoại".
 */
export function askedQuestions(
  messages: readonly ChatHistoryItem[],
  before: readonly string[] = [],
): string[] {
  const out = new Set<string>(before);
  for (const m of messages) {
    if (m.role !== 'bot' && m.role !== 'agent') continue;
    for (const q of questionsIn(m.text)) {
      const question = tail(q, ASKED_QUESTION_MAX_CHARS);
      // Hỏi lại ⇒ chuyển xuống vị trí mới nhất.
      out.delete(question);
      out.add(question);
    }
  }
  return [...out].slice(-ASKED_QUESTIONS_MAX);
}
