import { describe, expect, it } from 'vitest';
import { SYSTEM_ERROR_KINDS } from '@dezon/shared';
import { LARK_ERROR_KIND_LABELS, LARK_ERRORS_COPY, larkErrorKindItems } from './lark-errors';

describe('larkErrorKindItems', () => {
  it('đủ 4 loại lỗi, đúng thứ tự SYSTEM_ERROR_KINDS, mỗi loại có mô tả', () => {
    const items = larkErrorKindItems();
    expect(items.map((i) => i.kind)).toEqual([...SYSTEM_ERROR_KINDS]);
    expect(items).toHaveLength(4);
    for (const item of items) {
      expect(item.label.trim().length).toBeGreaterThan(0);
      expect(item.label).toBe(LARK_ERROR_KIND_LABELS[item.kind]);
    }
  });
});

describe('LARK_ERRORS_COPY', () => {
  it('nêu rõ nhóm nghiệp vụ không còn nhận thẻ lỗi và chưa cấu hình thì chỉ ghi log', () => {
    expect(LARK_ERRORS_COPY.title).toBe('Nhóm nhận thông báo lỗi');
    expect(LARK_ERRORS_COPY.description).toMatch(/không còn nhận thẻ báo lỗi/);
    expect(LARK_ERRORS_COPY.notConfigured).toMatch(/chỉ được ghi log/);
  });
});
