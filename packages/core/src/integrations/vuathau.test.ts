import { describe, expect, it, vi } from 'vitest';
import { createVuaThauNotifier, signVuaThau } from './vuathau';

const logger = () => ({ warn: vi.fn() });
const now = () => new Date('2026-11-25T08:00:00Z');

describe('createVuaThauNotifier', () => {
  it('gửi id nhật ký kèm chữ ký HMAC kiểm được', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
    const n = createVuaThauNotifier({
      url: 'http://vtnt-api:8080/x',
      secret: 's'.repeat(32),
      logger: logger(),
      fetch: fetchMock,
      now,
    });
    await n.notify(['a', 'b']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://vtnt-api:8080/x');
    const headers = init.headers as Record<string, string>;
    const ts = headers['x-uniinbox-timestamp'] ?? '';
    expect(ts).toBe(String(Date.parse('2026-11-25T08:00:00Z') / 1000));
    expect(JSON.parse(init.body as string)).toEqual({ event: 'project_logs.created', ids: ['a', 'b'] });
    expect(headers['x-uniinbox-signature']).toBe(
      `sha256=${signVuaThau('s'.repeat(32), ts, init.body as string)}`,
    );
  });

  it('lỗi mạng / 5xx thì thử lại, 4xx thì thôi, không bao giờ ném', async () => {
    const sleep = vi.fn().mockResolvedValue(undefined);
    const flaky = vi
      .fn()
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 202 }));
    await createVuaThauNotifier({
      url: 'http://x',
      secret: 'k'.repeat(32),
      logger: logger(),
      fetch: flaky,
      sleep,
      now,
    }).notify(['a']);
    expect(flaky).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);

    const rejected = vi.fn().mockResolvedValue(new Response(null, { status: 401 }));
    const log = logger();
    await createVuaThauNotifier({
      url: 'http://x',
      secret: 'k'.repeat(32),
      logger: log,
      fetch: rejected,
      sleep,
      now,
    }).notify(['a']);
    expect(rejected).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalled();

    const down = vi.fn().mockRejectedValue(new Error('down'));
    await expect(
      createVuaThauNotifier({
        url: 'http://x',
        secret: 'k'.repeat(32),
        logger: logger(),
        fetch: down,
        sleep,
        now,
      }).notify(['a']),
    ).resolves.toBeUndefined();
    expect(down).toHaveBeenCalledTimes(3);
  });

  it('không có id thì không gửi', async () => {
    const fetchMock = vi.fn();
    await createVuaThauNotifier({
      url: 'http://x',
      secret: 'k'.repeat(32),
      logger: logger(),
      fetch: fetchMock,
    }).notify([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
