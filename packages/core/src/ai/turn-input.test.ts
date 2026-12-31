import type { MessageAttachment } from '@dezon/shared';
import { describe, expect, it } from 'vitest';
import { historyContent, isReactionOnlyMessage, pendingImageRanges } from './turn-input';

const att = (type: MessageAttachment['type'], mime: string): MessageAttachment => ({
  type,
  storage_key: 'media/x',
  mime,
});
const sticker = att('sticker', 'image/png');
const gif = att('image', 'image/gif');
const photo = att('image', 'image/jpeg');
const pdf = att('file', 'application/pdf');

describe('historyContent: tách sticker / GIF khỏi ảnh khách gửi', () => {
  it('sticker và GIF không tính vào số ảnh/tệp', () => {
    expect(historyContent({ text: null, attachments: [sticker] })).toEqual({
      text: null,
      attachmentCount: 0,
      hasSticker: true,
    });
    expect(historyContent({ text: 'Mẫu này', attachments: [photo, gif, pdf] })).toEqual({
      text: 'Mẫu này',
      attachmentCount: 2,
      hasGif: true,
    });
    expect(historyContent({ text: 'Chào', attachments: [] })).toEqual({ text: 'Chào', attachmentCount: 0 });
  });

  it('sticker không có link ảnh (chỉ còn chữ "[Nhãn dán]") vẫn là sticker', () => {
    expect(historyContent({ text: '[Nhãn dán]', attachments: [] })).toEqual({
      text: null,
      attachmentCount: 0,
      hasSticker: true,
    });
  });
});

describe('isReactionOnlyMessage', () => {
  it.each([
    ['sticker', null, [sticker], true],
    ['GIF', '  ', [gif], true],
    ['sticker không link', '[Nhãn dán]', [], true],
    ['sticker kèm chữ', 'Đẹp quá', [sticker], false],
    ['sticker kèm ảnh thật', null, [sticker, photo], false],
    ['ảnh thật', null, [photo], false],
    ['ảnh tải hỏng', null, [{ ...photo, storage_key: '', mime: 'application/octet-stream' }], false],
    ['chỉ chữ', 'ok', [], false],
    ['tin trống', null, [], false],
  ] as [string, string | null, MessageAttachment[], boolean][])(
    '%s',
    (_name, text, attachments, expected) => {
      expect(isReactionOnlyMessage({ text, attachments })).toBe(expected);
    },
  );
});

it('đánh số "Ảnh k/N" bỏ qua sticker và GIF', () => {
  const ranges = pendingImageRanges([
    { id: 'a', text: null, attachments: [sticker] },
    { id: 'b', text: null, attachments: [gif, photo] },
    { id: 'c', text: null, attachments: [photo, photo] },
  ]);
  expect([...ranges]).toEqual([
    ['b', { first: 1, last: 1 }],
    ['c', { first: 2, last: 3 }],
  ]);
});
