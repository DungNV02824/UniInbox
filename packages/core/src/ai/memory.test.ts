import { describe, expect, it } from 'vitest';
import {
  askedQuestions,
  compactEarlierMessages,
  EARLIER_CUSTOMER_MAX_CHARS,
  EARLIER_MAX_CHARS,
  knownCustomerFacts,
} from './memory';
import type { ChatHistoryItem } from './types';

const bot = (text: string): ChatHistoryItem => ({ role: 'bot', text });
const khach = (text: string | null): ChatHistoryItem => ({ role: 'customer', text });

describe('compactEarlierMessages', () => {
  it('giữ lời khách kèm câu hỏi ngay trước, bỏ lời bot khác / dòng hệ thống / tin trống', () => {
    const out = compactEarlierMessages([
      khach('Nhà 3 tầng 57m2,\nngân sách 2-3 tỷ'),
      bot('Dạ em chào chị.'),
      bot('Chị dự kiến khi nào khởi công ạ?'),
      bot('Bên em có nhiều mẫu đẹp.'),
      { role: 'system', text: 'Mốc' },
      khach('👍'),
      khach(null),
      khach('Qua tết'),
      khach('hoặc tháng 5'),
      { role: 'agent', text: 'Chị cho em xin bản vẽ', agentName: 'Hương' },
      khach('Chưa có em'),
    ]);
    expect(out).toEqual([
      khach('Nhà 3 tầng 57m2, ngân sách 2-3 tỷ'),
      bot('Chị dự kiến khi nào khởi công ạ?'),
      khach('👍'),
      khach('Qua tết'),
      khach('hoặc tháng 5'),
      { role: 'agent', text: 'Chị cho em xin bản vẽ', agentName: 'Hương' },
      khach('Chưa có em'),
    ]);
  });

  it('giữ ảnh/tệp, biểu tượng trả lời câu hỏi, mọi câu hỏi của nhiều bong bóng, câu hỏi cuối chưa trả lời', () => {
    const out = compactEarlierMessages([
      bot('Chị gửi em bản vẽ được không ạ?'),
      { role: 'customer', text: null, attachmentCount: 2 },
      bot('Nhà mấy tầng ạ?'),
      bot('Ngân sách bao nhiêu ạ?'),
      khach('3 tầng, 2 tỷ'),
      bot('Đất có sổ chưa ạ?'),
      khach('👍'),
      bot('Khi nào khởi công ạ?'),
    ]);
    expect(out).toEqual([
      bot('Chị gửi em bản vẽ được không ạ?'),
      { role: 'customer', text: null, attachmentCount: 2 },
      bot('Nhà mấy tầng ạ? Ngân sách bao nhiêu ạ?'),
      khach('3 tầng, 2 tỷ'),
      bot('Đất có sổ chưa ạ?'),
      khach('👍'),
      bot('Khi nào khởi công ạ?'),
    ]);
  });

  it('sticker trả lời câu hỏi được giữ (không thành ảnh); sticker lẻ bị bỏ', () => {
    const sticker = { role: 'customer' as const, text: null, attachmentCount: 0, hasSticker: true };
    expect(compactEarlierMessages([bot('Chị ưng mẫu này không ạ?'), sticker, sticker])).toEqual([
      bot('Chị ưng mẫu này không ạ?'),
      { role: 'customer', text: null, hasSticker: true },
    ]);
  });

  it('vượt ngân sách ⇒ giữ đoạn mở đầu + phần mới nhất, đúng thứ tự', () => {
    const out = compactEarlierMessages(
      Array.from({ length: 300 }, (_, i) => khach(`tin ${i} ${'x'.repeat(100)}`)),
    );
    const texts = out.map((m) => m.text!);
    expect(texts.join('').length).toBeLessThanOrEqual(EARLIER_MAX_CHARS);
    expect(texts[0]).toMatch(/^tin 0 /);
    expect(texts.at(-1)).toMatch(/^tin 299 /);
    expect(texts.some((t) => t.startsWith('tin 100 '))).toBe(false);
    const order = texts.map((t) => Number(t.split(' ')[1]));
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it('tin quá dài bị cắt', () => {
    const [m] = compactEarlierMessages([khach('a'.repeat(5_000))]);
    expect(m!.text).toHaveLength(EARLIER_CUSTOMER_MAX_CHARS + 1);
  });
});

describe('knownCustomerFacts', () => {
  it('SĐT đứng đầu, bỏ giá trị trống, đánh dấu nguồn nhân viên', () => {
    expect(
      knownCustomerFacts({
        phone: '0900000001',
        phoneSource: 'ai',
        profileFields: {
          khu_vuc: {
            label: 'Khu vực',
            value: 'Tân Phú',
            source: 'user',
            updatedAt: '2026-01-02T00:00:00.000Z',
          },
          need: { label: 'Nhu cầu', value: '  ', source: 'ai', updatedAt: '2026-01-01T00:00:00.000Z' },
        },
      }),
    ).toEqual([
      { label: 'Số điện thoại', value: '0900000001' },
      { label: 'Khu vực', value: 'Tân Phú', byStaff: true },
    ]);
    // Mục hỏng trong jsonb không làm hỏng lượt.
    const broken = { a: null, b: { label: 'B', value: 5 } } as never;
    expect(knownCustomerFacts({ phone: null, phoneSource: null, profileFields: broken })).toEqual([]);
    expect(knownCustomerFacts({ phone: null, phoneSource: null, profileFields: {} })).toEqual([]);
  });
});

describe('askedQuestions', () => {
  it('không cắt số thập phân, bỏ link, nối sau danh sách cũ', () => {
    expect(
      askedQuestions([bot('Tầm 1.5 tỷ đúng không ạ? 😊 Xem https://dezon.vn/a?id=3 nha.')], ['Mấy tầng ạ?']),
    ).toEqual(['Mấy tầng ạ?', 'Tầm 1.5 tỷ đúng không ạ?']);
  });

  it('lấy câu hỏi của bot/nhân viên, bỏ câu kể + lời khách, trùng thì giữ lần mới nhất', () => {
    expect(
      askedQuestions([
        bot('Dạ nhà 3 tầng ạ. Anh dự kiến khi nào khởi công ạ? Em gửi mẫu nha.'),
        khach('Giá bao nhiêu?'),
        bot('Ngân sách khoảng bao nhiêu ạ?'),
        bot('Anh dự kiến khi nào khởi công ạ?'),
      ]),
    ).toEqual(['Ngân sách khoảng bao nhiêu ạ?', 'Anh dự kiến khi nào khởi công ạ?']);
  });
});
