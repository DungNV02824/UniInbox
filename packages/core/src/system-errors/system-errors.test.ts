// Phần thuần của notifier lỗi hệ thống: phân loại lỗi kho, khóa đợt, thẻ Lark (không cần DB).
import { SYSTEM_ERROR_TITLES } from '@dezon/shared';
import { describe, expect, it } from 'vitest';
import {
  buildSystemErrorResolvedCard,
  buildSystemErrorStartedCard,
  buildSystemErrorTestCard,
  formatSystemErrorDuration,
  formatSystemErrorTime,
  shortenSystemErrorText,
} from './cards';
import { isStorageBackendError } from './adapters';
import { systemErrorKey, systemErrorKindOfKey, systemErrorRecentKey } from './keys';

const APP = 'https://inbox.dezon.test/';

function s3Error(name: string, status: number, fault: 'client' | 'server', message = name) {
  return Object.assign(new Error(message), { name, $fault: fault, $metadata: { httpStatusCode: status } });
}

describe('isStorageBackendError', () => {
  it('lỗi kho ⇒ true', () => {
    expect(isStorageBackendError(new Error('No writable volumes in DataCenter:  Rack:  DataNode:'))).toBe(
      true,
    );
    expect(
      isStorageBackendError(s3Error('InternalError', 500, 'server', 'We encountered an internal error')),
    ).toBe(true);
    expect(isStorageBackendError(s3Error('ServiceUnavailable', 503, 'server'))).toBe(true);
    expect(isStorageBackendError(Object.assign(new Error('write'), { code: 'ENOSPC' }))).toBe(true);
    expect(isStorageBackendError(Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }))).toBe(true);
    expect(isStorageBackendError(Object.assign(new Error('x'), { $fault: 'server' }))).toBe(true);
    // Bọc trong AttachmentStoreError (pipeline) — xét cause.
    const wrapped = Object.assign(new Error('Lưu tệp vào kho thất bại: InternalError'), {
      name: 'AttachmentStoreError',
      cause: s3Error('InternalError', 500, 'server'),
    });
    expect(isStorageBackendError(wrapped)).toBe(true);
    // Ghi kho quá thời gian (không cause).
    const timeout = Object.assign(new Error('Lưu tệp vào kho quá thời gian (90s)'), {
      name: 'AttachmentStoreError',
    });
    expect(isStorageBackendError(timeout)).toBe(true);
    expect(isStorageBackendError(new Error('pwrite: No space left on device'))).toBe(true);
  });

  it('lỗi dữ liệu / 4xx / tải nền tảng ⇒ false', () => {
    expect(isStorageBackendError(s3Error('NoSuchKey', 404, 'client'))).toBe(false);
    expect(isStorageBackendError(s3Error('EntityTooLarge', 400, 'client'))).toBe(false);
    expect(isStorageBackendError(Object.assign(new Error('x'), { $fault: 'client' }))).toBe(false);
    const download = Object.assign(new Error('Tải tệp lỗi HTTP 503'), { name: 'DownloadError', status: 503 });
    expect(isStorageBackendError(download)).toBe(false);
    const wrapped4xx = Object.assign(new Error('Lưu tệp vào kho thất bại'), {
      name: 'AttachmentStoreError',
      cause: s3Error('AccessDenied', 403, 'client'),
    });
    expect(isStorageBackendError(wrapped4xx)).toBe(false);
    expect(isStorageBackendError(new Error('Input buffer contains unsupported image format'))).toBe(false);
    expect(isStorageBackendError(null)).toBe(false);
    expect(isStorageBackendError('chuỗi')).toBe(false);
    // cause vòng tròn không treo.
    const loop: Record<string, unknown> = { message: 'x' };
    loop.cause = loop;
    expect(isStorageBackendError(loop)).toBe(false);
  });
});

describe('khóa đợt lỗi', () => {
  it('systemErrorKey / systemErrorKindOfKey', () => {
    expect(systemErrorKey({ kind: 'ai_outage' })).toBe('system_error:ai_outage');
    expect(systemErrorKey({ kind: 'lark_webhook', larkGroupId: null })).toBe(
      'system_error:lark_webhook:global',
    );
    expect(systemErrorKey({ kind: 'lark_webhook', larkGroupId: 'g1' })).toBe('system_error:lark_webhook:g1');
    expect(systemErrorKey({ kind: 'storage' })).toBe('system_error:storage');
    expect(systemErrorKey({ kind: 'channel', channelAccountId: 'c1' })).toBe('system_error:channel:c1');
    expect(systemErrorKindOfKey('system_error:channel:c1')).toBe('channel');
    expect(systemErrorKindOfKey('ai_outage_lark:wh-1')).toBeNull();
    expect(systemErrorKindOfKey('system_error:khac')).toBeNull();
    // Dòng "vừa hết lỗi" (chống chập chờn) không phải đợt lỗi.
    expect(systemErrorRecentKey({ kind: 'lark_webhook', larkGroupId: null })).toBe(
      'system_error:recent:lark_webhook:global',
    );
    expect(systemErrorRecentKey({ kind: 'storage' })).toBe('system_error:recent:storage');
    expect(
      systemErrorKindOfKey(systemErrorRecentKey({ kind: 'channel', channelAccountId: 'c1' })),
    ).toBeNull();
  });
});

describe('thẻ Lark nhóm nhận lỗi', () => {
  const since = '2026-12-10T01:05:00.000Z'; // 08:05 giờ VN

  it('giờ Việt Nam + khoảng thời gian + rút gọn lỗi', () => {
    expect(formatSystemErrorTime(since)).toBe('08:05 10/12/2026');
    expect(formatSystemErrorTime('sai')).toBe('—');
    expect(formatSystemErrorDuration(30_000)).toBe('30 giây');
    expect(formatSystemErrorDuration(12 * 60_000)).toBe('12 phút');
    expect(formatSystemErrorDuration(125 * 60_000)).toBe('2 giờ 5 phút');
    expect(formatSystemErrorDuration(3 * 86_400_000)).toBe('3 ngày');
    expect(shortenSystemErrorText('  a \n  b ')).toBe('a b');
    expect(shortenSystemErrorText('x'.repeat(400))).toHaveLength(300);
    expect(shortenSystemErrorText('')).toBe('Lỗi không rõ');
  });

  it('thẻ "lỗi" mỗi loại: tiêu đề chung, escape lark_md, nút đúng trang', () => {
    const lark = buildSystemErrorStartedCard({
      kind: 'lark_webhook',
      error: 'Lark từ chối tin (mã 19001): incoming webhook access token invalid',
      since,
      appUrl: APP,
      label: 'Nhóm *bán hàng*',
    });
    const json = JSON.stringify(lark);
    expect(json).toContain(SYSTEM_ERROR_TITLES.lark_webhook.started);
    expect(json).toContain('&#42;bán hàng&#42;');
    expect(json).toContain('19001');
    expect(json).toContain('https://inbox.dezon.test/admin/settings');
    expect(json).toContain('dán webhook mới');
    expect((lark.card.header as { template: string }).template).toBe('carmine');

    const storage = JSON.stringify(
      buildSystemErrorStartedCard({
        kind: 'storage',
        error: 'No writable volumes',
        since,
        appUrl: APP,
        source: 'inbound_attachment',
      }),
    );
    expect(storage).toContain(SYSTEM_ERROR_TITLES.storage.started);
    expect(storage).toContain('Ổ đĩa máy chủ có thể đã đầy');
    expect(storage).toContain('Lưu tệp khách gửi');
    expect(storage).toContain('/inbox');

    const channel = JSON.stringify(
      buildSystemErrorStartedCard({
        kind: 'channel',
        error: 'Token hết hạn',
        since,
        appUrl: APP,
        label: 'Dezon Nội thất',
        channelType: 'messenger',
      }),
    );
    expect(channel).toContain(SYSTEM_ERROR_TITLES.channel.started);
    expect(channel).toContain('Dezon Nội thất');
    expect(channel).toContain('Facebook Messenger');
    expect(channel).toContain('/admin/channels');
    expect(channel).toContain('kết nối lại');

    const ai = JSON.stringify(
      buildSystemErrorStartedCard({
        kind: 'ai_outage',
        error: 'Hết tiền Gemini (HTTP 402) — cần nạp tiền tại AI Studio',
        since,
        appUrl: APP,
        models: ['gemini-a', 'gemini-b'],
      }),
    );
    expect(ai).toContain(SYSTEM_ERROR_TITLES.ai_outage.started);
    expect(ai).toContain('gemini-a, gemini-b');
    expect(ai).toContain('08:05 10/12/2026');
  });

  it('thẻ nhắc lại (cam) và thẻ "hết lỗi" (xanh, kéo dài)', () => {
    const repeat = buildSystemErrorStartedCard({
      kind: 'lark_webhook',
      error: 'HTTP 404',
      since,
      appUrl: APP,
      label: 'Nhóm chung',
      repeat: true,
    });
    expect((repeat.card.header as { template: string }).template).toBe('orange');
    expect(JSON.stringify(repeat)).toContain('⏰ Nhắc lại: Không gửi được thông báo vào nhóm Lark');

    const resolved = buildSystemErrorResolvedCard({
      kind: 'channel',
      since,
      at: new Date('2026-12-10T03:10:00.000Z'),
      appUrl: APP,
      label: 'Dezon Nội thất',
    });
    const json = JSON.stringify(resolved);
    expect((resolved.card.header as { template: string }).template).toBe('green');
    expect(json).toContain(SYSTEM_ERROR_TITLES.channel.resolved);
    expect(json).toContain('2 giờ 5 phút');
    expect(json).toContain('10:10 10/12/2026');

    const noSince = JSON.stringify(
      buildSystemErrorResolvedCard({ kind: 'storage', since: '', at: new Date(since), appUrl: APP }),
    );
    expect(noSince).toContain(SYSTEM_ERROR_TITLES.storage.resolved);
    expect(noSince).not.toContain('Kéo dài');

    const test = JSON.stringify(buildSystemErrorTestCard({ appUrl: APP, at: new Date(since) }));
    expect(test).toContain('Thử kết nối nhóm nhận thông báo lỗi');
  });
});
