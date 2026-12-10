import { afterEach, describe, expect, it, vi } from 'vitest';
import { updateLarkErrorSettingsSchema } from '@dezon/shared';
import { api } from './api';
import {
  buildLarkRequest,
  isLarkDirty,
  larkTestButtonTitle,
  settingsApi,
  settingsKeys,
} from './settings-api';

describe('buildLarkRequest', () => {
  it('URL rỗng => null; giữ secret => không gửi trường secret', () => {
    expect(buildLarkRequest({ webhookUrl: '  ', secret: { mode: 'keep' } })).toEqual({ webhookUrl: null });
  });

  it('đặt secret mới (trim) / xóa secret / ô secret trống = giữ', () => {
    expect(
      buildLarkRequest({
        webhookUrl: ' https://open.larksuite.com/x ',
        secret: { mode: 'set', value: ' s ' },
      }),
    ).toEqual({ webhookUrl: 'https://open.larksuite.com/x', secret: 's' });
    expect(buildLarkRequest({ webhookUrl: '', secret: { mode: 'clear' } })).toEqual({
      webhookUrl: null,
      secret: null,
    });
    expect(buildLarkRequest({ webhookUrl: '', secret: { mode: 'set', value: '' } })).toEqual({
      webhookUrl: null,
    });
  });
});

describe('isLarkDirty', () => {
  const saved = { webhookUrl: 'https://a.example/hook', hasSecret: true };
  it('so với cấu hình đã lưu', () => {
    expect(isLarkDirty({ webhookUrl: 'https://a.example/hook', secret: { mode: 'keep' } }, saved)).toBe(
      false,
    );
    expect(isLarkDirty({ webhookUrl: 'https://b.example/hook', secret: { mode: 'keep' } }, saved)).toBe(true);
    expect(isLarkDirty({ webhookUrl: 'https://a.example/hook', secret: { mode: 'clear' } }, saved)).toBe(
      true,
    );
    expect(
      isLarkDirty({ webhookUrl: 'https://a.example/hook', secret: { mode: 'set', value: '' } }, saved),
    ).toBe(false);
    expect(
      isLarkDirty({ webhookUrl: 'https://a.example/hook', secret: { mode: 'set', value: 'x' } }, saved),
    ).toBe(true);
  });
});

describe('larkTestButtonTitle', () => {
  it('chưa lưu webhook / còn thay đổi chưa lưu / sẵn sàng', () => {
    expect(larkTestButtonTitle({ webhookUrl: null }, false, 'ok')).toBe('Lưu Webhook URL trước khi gửi thử');
    expect(larkTestButtonTitle({ webhookUrl: null }, true, 'ok')).toBe('Lưu Webhook URL trước khi gửi thử');
    expect(larkTestButtonTitle({ webhookUrl: 'https://a.example/hook' }, true, 'ok')).toBe(
      'Lưu thay đổi trước khi gửi thử',
    );
    expect(larkTestButtonTitle({ webhookUrl: 'https://a.example/hook' }, false, 'ok')).toBe('ok');
  });
});

describe('nhóm nhận thông báo lỗi', () => {
  afterEach(() => vi.restoreAllMocks());

  it('khóa cache tách khỏi ["settings","lark"] (invalidate cấu hình chung không đụng nhóm lỗi)', () => {
    expect(settingsKeys.larkErrors).toEqual(['settings', 'lark-errors']);
    expect(settingsKeys.larkErrors.slice(0, settingsKeys.lark.length)).not.toEqual(settingsKeys.lark);
  });

  it('gọi đúng endpoint GET/PUT/POST test', async () => {
    const request = vi.spyOn(api, 'request').mockResolvedValue({ webhookUrl: null, hasSecret: false });
    await settingsApi.getLarkErrors();
    await settingsApi.putLarkErrors({ webhookUrl: 'https://a.example/hook', secret: null });
    await settingsApi.testLarkErrors();
    expect(request.mock.calls).toEqual([
      ['/settings/lark/errors'],
      [
        '/settings/lark/errors',
        { method: 'PUT', body: { webhookUrl: 'https://a.example/hook', secret: null } },
      ],
      ['/settings/lark/errors/test', { method: 'POST' }],
    ]);
  });

  it('body từ form hợp lệ với updateLarkErrorSettingsSchema; URL http bị từ chối', () => {
    for (const secret of [{ mode: 'keep' }, { mode: 'clear' }, { mode: 'set', value: ' s ' }] as const) {
      const body = buildLarkRequest({ webhookUrl: 'https://open.larksuite.com/x', secret });
      expect(updateLarkErrorSettingsSchema.safeParse(body).success).toBe(true);
    }
    expect(
      updateLarkErrorSettingsSchema.safeParse(buildLarkRequest({ webhookUrl: '', secret: { mode: 'keep' } }))
        .success,
    ).toBe(true);
    expect(
      updateLarkErrorSettingsSchema.safeParse(
        buildLarkRequest({ webhookUrl: 'http://open.larksuite.com/x', secret: { mode: 'keep' } }),
      ).success,
    ).toBe(false);
  });

  it('isLarkDirty dùng được với LarkErrorSettingsDto', () => {
    const saved = { webhookUrl: null, hasSecret: true };
    expect(isLarkDirty({ webhookUrl: '', secret: { mode: 'keep' } }, saved)).toBe(false);
    expect(isLarkDirty({ webhookUrl: '', secret: { mode: 'clear' } }, saved)).toBe(true);
  });
});
