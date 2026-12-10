// Thông báo lỗi hệ thống tới nhóm Lark NHẬN LỖI (app_settings 'lark_errors'): mỗi đợt đúng MỘT thẻ "lỗi" và MỘT thẻ
// "hết lỗi" — kể cả khi nhiều lời gọi chạy song song trên hai pool DB; chưa cấu hình ⇒ không gửi gì (chỉ log); nhóm lỗi
// hỏng ⇒ không ném, thử lại sau. Postgres thật (Testcontainers), Lark giả.
import { appSettings, createDb, type Db, type DbHandle } from '@dezon/db';
import { LARK_WEBHOOK_ERROR_REPEAT_MS, SYSTEM_ERROR_TITLES } from '@dezon/shared';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { LarkNotifyError } from '../src/ai/errors';
import { putLarkErrorSettings, putLarkSettings } from '../src/ai/settings';
import {
  getSystemErrorEpisode,
  isAiOutageActive,
  listSystemErrorEpisodes,
  reportChannelDisconnected,
  reportChannelReconnected,
  reportLarkWebhookFailure,
  reportLarkWebhookOk,
  reportStorageFailure,
  reportStorageOk,
  reportSystemError,
  resetSystemErrorActiveCache,
  resolveSystemError,
  sendLarkErrorTest,
  SYSTEM_ERROR_FLAP_HOLD_MS,
  SYSTEM_ERROR_FLAP_WINDOW_MS,
  SYSTEM_ERROR_NOTIFY_RETRY_MS,
  type SystemErrorDeps,
} from '../src/system-errors';
import { fakeCipher } from './helpers/ai-fakes';
import { startTestDb, type TestDb } from './inbox-fixtures';

const ERROR_HOOK = 'https://open.larksuite.com/open-apis/bot/v2/hook/nhom-loi';
const BUSINESS_HOOK = 'https://open.larksuite.com/open-apis/bot/v2/hook/nhom-chung';

let t: TestDb;
let db: Db;
let second: DbHandle;
let db2: Db;
let clock = Date.parse('2026-12-10T01:00:00.000Z');
let calls: { url: string; body: Record<string, unknown> }[] = [];
let warns: { obj: Record<string, unknown>; msg: string }[] = [];
/** HTTP status Lark giả trả (200 ⇒ { code: 0 }). */
let larkStatus = 200;

const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  calls.push({ url: String(input), body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
  // Chậm một chút để các lời gọi song song thật sự chồng lên nhau.
  await new Promise((r) => setTimeout(r, 5));
  return new Response(
    JSON.stringify(larkStatus === 200 ? { code: 0 } : { code: 19001, msg: 'token invalid' }),
    {
      status: larkStatus,
      headers: { 'content-type': 'application/json' },
    },
  );
}) as typeof fetch;

const deps: SystemErrorDeps = {
  cipher: fakeCipher,
  appUrl: 'https://inbox.dezon.test',
  fetch: fakeFetch,
  now: () => new Date(clock),
  logger: {
    info: () => undefined,
    warn: (obj, msg) => warns.push({ obj: obj as Record<string, unknown>, msg: msg ?? '' }),
  },
};

const titles = () =>
  calls.map((c) => {
    const card = c.body.card as { header: { title: { content: string } } };
    return card.header.title.content;
  });

async function configureErrorGroup(secret: string | null = null) {
  await putLarkErrorSettings(db, t.admin.id, { webhookUrl: ERROR_HOOK, secret }, fakeCipher);
}

async function unconfigureErrorGroup() {
  await putLarkErrorSettings(db, t.admin.id, { webhookUrl: null, secret: null }, fakeCipher);
}

async function rawValue(key: string): Promise<Record<string, unknown> | null> {
  const [row] = await db.select().from(appSettings).where(eq(appSettings.key, key));
  return (row?.value as Record<string, unknown> | undefined) ?? null;
}

beforeAll(async () => {
  t = await startTestDb();
  db = t.db;
  second = createDb(t.container.getConnectionUri(), { max: 4 });
  db2 = second.db;
});

afterAll(async () => {
  await second?.close();
  await t?.stop();
});

beforeEach(async () => {
  await db.execute(
    sql`delete from app_settings where left(key, 13) = 'system_error:' or left(key, 15) = 'ai_outage_lark:'`,
  );
  await configureErrorGroup();
  // Nhóm chung nghiệp vụ có cấu hình — không bao giờ được nhận thẻ lỗi.
  await putLarkSettings(db, t.admin.id, { webhookUrl: BUSINESS_HOOK, secret: null }, fakeCipher);
  resetSystemErrorActiveCache();
  calls = [];
  warns = [];
  larkStatus = 200;
  clock = Date.parse('2026-12-10T01:00:00.000Z');
});

describe('reportSystemError / resolveSystemError', () => {
  it('một thẻ "lỗi" mỗi đợt dù 20 lời gọi song song trên hai pool; một thẻ "hết lỗi" dù kết thúc song song', async () => {
    const event = {
      kind: 'storage' as const,
      source: 'inbound_attachment' as const,
      error: 'No writable volumes',
    };
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => reportSystemError(i % 2 ? db2 : db, deps, event)),
    );
    expect(results.filter((r) => r.status === 'started')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'active')).toHaveLength(19);
    expect(results.find((r) => r.status === 'started')?.notified).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(ERROR_HOOK);
    expect(titles()).toEqual([SYSTEM_ERROR_TITLES.storage.started]);
    expect(JSON.stringify(calls[0]!.body)).toContain('No writable volumes');

    const ep = await getSystemErrorEpisode(db, { kind: 'storage' });
    expect(ep?.lastNotifiedAt).toBe(new Date(clock).toISOString());
    expect(ep?.since).toBe(new Date(clock).toISOString());

    clock += 60_000;
    const resolved = await Promise.all(
      Array.from({ length: 10 }, (_, i) => resolveSystemError(i % 2 ? db2 : db, deps, { kind: 'storage' })),
    );
    expect(resolved.filter(Boolean)).toHaveLength(1);
    expect(titles()).toEqual([SYSTEM_ERROR_TITLES.storage.started, SYSTEM_ERROR_TITLES.storage.resolved]);
    expect(calls.every((c) => c.url === ERROR_HOOK)).toBe(true);
    expect(await getSystemErrorEpisode(db, { kind: 'storage' })).toBeNull();

    // Đợt mới ngay sau khi hết lỗi ⇒ chống chập chờn: chưa gửi; lỗi kéo dài quá thời gian hoãn ⇒ đúng một thẻ.
    calls = [];
    expect(await reportSystemError(db, deps, event)).toEqual({ status: 'started', notified: false });
    expect(calls).toHaveLength(0);
    clock += SYSTEM_ERROR_FLAP_HOLD_MS.storage;
    const late = await Promise.all(
      Array.from({ length: 6 }, (_, i) => reportSystemError(i % 2 ? db2 : db, deps, event)),
    );
    expect(late.filter((r) => r.notified)).toHaveLength(1);
    expect(titles()).toEqual([SYSTEM_ERROR_TITLES.storage.started]);

    // Hết lỗi rồi lỗi lại SAU cửa sổ chống chập chờn ⇒ thẻ ngay.
    await resolveSystemError(db, deps, { kind: 'storage' });
    calls = [];
    clock += SYSTEM_ERROR_FLAP_WINDOW_MS.storage;
    expect(await reportSystemError(db, deps, event)).toEqual({ status: 'started', notified: true });
    expect(titles()).toEqual([SYSTEM_ERROR_TITLES.storage.started]);
  });

  it('chập chờn (lỗi / được / lỗi / được …) ⇒ tối đa một cặp thẻ mỗi cửa sổ; dòng "vừa hết lỗi" không phải đợt lỗi', async () => {
    const webhook = {
      kind: 'lark_webhook' as const,
      larkGroupId: 'g-flap',
      groupName: 'Nhóm Kho',
      error: 'Lark trả lỗi HTTP 429',
    };
    const storage = { kind: 'storage' as const, source: 'inbound_attachment' as const, error: 'SlowDown' };
    const resolveWebhook = () =>
      resolveSystemError(db, deps, { kind: 'lark_webhook', larkGroupId: 'g-flap', groupName: 'Nhóm Kho' });
    for (let i = 0; i < 5; i++) {
      await reportSystemError(db, deps, webhook);
      await reportSystemError(db2, deps, storage);
      clock += 60_000;
      expect(await resolveWebhook()).toBe(true);
      expect(await resolveSystemError(db2, deps, { kind: 'storage' })).toBe(true);
      clock += 60_000;
    }
    expect(titles()).toEqual([
      SYSTEM_ERROR_TITLES.lark_webhook.started,
      SYSTEM_ERROR_TITLES.storage.started,
      SYSTEM_ERROR_TITLES.lark_webhook.resolved,
      SYSTEM_ERROR_TITLES.storage.resolved,
    ]);
    // Dòng "vừa hết lỗi" không bị coi là đợt lỗi.
    expect(await listSystemErrorEpisodes(db)).toEqual([]);
    expect((await rawValue('system_error:recent:lark_webhook:g-flap'))?.resolvedAt).toEqual(
      expect.any(String),
    );

    // Lỗi thật sự tái phát trong cửa sổ (kéo dài quá thời gian hoãn) ⇒ một thẻ; webhook nhắc lại vẫn theo 24 giờ.
    calls = [];
    expect((await reportSystemError(db, deps, webhook)).notified).toBe(false);
    clock += SYSTEM_ERROR_FLAP_HOLD_MS.lark_webhook - 1000;
    expect((await reportSystemError(db, deps, webhook)).status).toBe('active');
    expect(calls).toHaveLength(0);
    clock += 2000;
    expect(await reportSystemError(db, deps, webhook)).toEqual({ status: 'started', notified: true });
    clock += 60_000;
    expect((await reportSystemError(db, deps, webhook)).status).toBe('active');
    expect(titles()).toEqual([SYSTEM_ERROR_TITLES.lark_webhook.started]);
    expect(await resolveWebhook()).toBe(true);
    expect(titles()).toEqual([
      SYSTEM_ERROR_TITLES.lark_webhook.started,
      SYSTEM_ERROR_TITLES.lark_webhook.resolved,
    ]);

    // Ra khỏi cửa sổ (24 giờ kể từ thẻ "hết lỗi" gần nhất) ⇒ lỗi mới báo ngay.
    calls = [];
    clock += SYSTEM_ERROR_FLAP_WINDOW_MS.lark_webhook;
    expect(await reportSystemError(db, deps, webhook)).toEqual({ status: 'started', notified: true });
    expect(titles()).toEqual([SYSTEM_ERROR_TITLES.lark_webhook.started]);
  });

  it('chập chờn qua bộ chuyển (gửi lỗi / gửi được liên tục) ⇒ một cặp thẻ', async () => {
    const err = new LarkNotifyError('Lark từ chối tin (mã 11232): frequency limited');
    for (let i = 0; i < 6; i++) {
      await reportLarkWebhookFailure(db, deps, { larkGroupId: 'g-ad', groupName: 'Nhóm A', error: err });
      clock += 30_000;
      await reportLarkWebhookOk(db, deps, { larkGroupId: 'g-ad', groupName: 'Nhóm A' });
      clock += 30_000;
    }
    expect(titles()).toEqual([
      SYSTEM_ERROR_TITLES.lark_webhook.started,
      SYSTEM_ERROR_TITLES.lark_webhook.resolved,
    ]);
    expect(await listSystemErrorEpisodes(db, 'lark_webhook')).toEqual([]);
  });

  it('chưa cấu hình nhóm lỗi ⇒ không gửi gì (không rơi về nhóm nghiệp vụ), chỉ log; cấu hình xong ⇒ lần báo sau gửi', async () => {
    await unconfigureErrorGroup();
    const event = {
      kind: 'channel' as const,
      channelAccountId: 'kenh-1',
      channelName: 'Dezon Nội thất',
      channelType: 'messenger' as const,
      error: 'Token trang hết hạn',
    };
    const r = await Promise.all([reportSystemError(db, deps, event), reportSystemError(db2, deps, event)]);
    expect(r.map((x) => x.status).sort()).toEqual(['active', 'started']);
    expect(r.every((x) => !x.notified)).toBe(true);
    expect(calls).toHaveLength(0);
    expect(warns.some((w) => w.msg.includes('chưa cấu hình nhóm Lark nhận thông báo lỗi'))).toBe(true);
    const ep = await getSystemErrorEpisode(db, { kind: 'channel', channelAccountId: 'kenh-1' });
    expect(ep?.lastNotifiedAt).toBeNull();
    expect(ep?.label).toBe('Dezon Nội thất');

    // Kết thúc đợt chưa từng báo ⇒ không thẻ.
    expect(
      await resolveSystemError(db, deps, { kind: 'channel', channelAccountId: 'kenh-1', channelName: 'X' }),
    ).toBe(true);
    expect(calls).toHaveLength(0);

    // Đợt mới khi chưa cấu hình, rồi cấu hình ⇒ lần báo tiếp theo gửi đúng một thẻ (song song).
    await reportSystemError(db, deps, event);
    await configureErrorGroup('bi-mat');
    clock += 1000;
    const again = await Promise.all(
      Array.from({ length: 6 }, (_, i) => reportSystemError(i % 2 ? db2 : db, deps, event)),
    );
    expect(again.filter((x) => x.notified)).toHaveLength(1);
    expect(titles()).toEqual([SYSTEM_ERROR_TITLES.channel.started]);
    // Có secret ⇒ ký.
    expect(calls[0]!.body.sign).toEqual(expect.any(String));
    const body = JSON.stringify(calls[0]!.body);
    expect(body).toContain('Dezon Nội thất');
    expect(body).toContain('Facebook Messenger');
    // Giờ bắt đầu = lúc đợt bắt đầu (không phải lúc gửi).
    expect(body).toContain('08:00 10/12/2026');
  });

  it('nhóm lỗi trả lỗi ⇒ không ném, dòng giữ (lastNotifiedAt null), chỉ thử lại sau SYSTEM_ERROR_NOTIFY_RETRY_MS', async () => {
    larkStatus = 500;
    const event = { kind: 'storage' as const, source: 'api_upload' as const, error: 'ENOSPC' };
    const first = await reportSystemError(db, deps, event);
    expect(first).toEqual({ status: 'started', notified: false });
    expect(calls).toHaveLength(1);
    expect((await getSystemErrorEpisode(db, { kind: 'storage' }))?.lastNotifiedAt).toBeNull();
    expect(warns.some((w) => w.msg.includes('nhóm Lark nhận thông báo lỗi'))).toBe(true);

    // Chưa tới hạn thử lại ⇒ không gửi.
    clock += SYSTEM_ERROR_NOTIFY_RETRY_MS - 1000;
    expect((await reportSystemError(db, deps, event)).status).toBe('active');
    expect(calls).toHaveLength(1);

    // Tới hạn, Lark hoạt động lại ⇒ đúng một thẻ dù song song.
    larkStatus = 200;
    clock += 2000;
    const r = await Promise.all(
      Array.from({ length: 5 }, (_, i) => reportSystemError(i % 2 ? db2 : db, deps, event)),
    );
    expect(r.filter((x) => x.notified)).toHaveLength(1);
    expect(calls).toHaveLength(2);
    expect((await getSystemErrorEpisode(db, { kind: 'storage' }))?.lastNotifiedAt).toBe(
      new Date(clock).toISOString(),
    );

    // Thẻ "hết lỗi" gửi hỏng ⇒ không ném, vẫn trả true (đã xóa dòng).
    larkStatus = 500;
    expect(await resolveSystemError(db, deps, { kind: 'storage' })).toBe(true);
    expect(calls).toHaveLength(3);
  });

  it('lark_webhook: nhắc lại tối đa một lần mỗi 24 giờ (song song), thẻ "đã gửi lại được" khi hết lỗi', async () => {
    const event = {
      kind: 'lark_webhook' as const,
      larkGroupId: null,
      groupName: 'Nhóm chung',
      error: 'Lark từ chối tin (mã 19001): incoming webhook access token invalid',
    };
    expect((await reportSystemError(db, deps, event)).status).toBe('started');
    clock += LARK_WEBHOOK_ERROR_REPEAT_MS - 60_000;
    expect((await reportSystemError(db, deps, event)).status).toBe('active');
    clock += 120_000;
    const r = await Promise.all(
      Array.from({ length: 8 }, (_, i) => reportSystemError(i % 2 ? db2 : db, deps, event)),
    );
    expect(r.filter((x) => x.status === 'repeated')).toHaveLength(1);
    expect(r.find((x) => x.status === 'repeated')?.notified).toBe(true);
    expect(titles()).toEqual([
      SYSTEM_ERROR_TITLES.lark_webhook.started,
      '⏰ Nhắc lại: Không gửi được thông báo vào nhóm Lark',
    ]);
    expect(calls.every((c) => c.url === ERROR_HOOK)).toBe(true);
    // since giữ nguyên lúc bắt đầu đợt.
    const ep = await getSystemErrorEpisode(db, { kind: 'lark_webhook', larkGroupId: null });
    expect(ep?.since).toBe('2026-12-10T01:00:00.000Z');

    expect(
      await resolveSystemError(db, deps, {
        kind: 'lark_webhook',
        larkGroupId: null,
        groupName: 'Nhóm chung',
      }),
    ).toBe(true);
    expect(titles().at(-1)).toBe(SYSTEM_ERROR_TITLES.lark_webhook.resolved);
    expect(JSON.stringify(calls.at(-1)!.body)).toContain('Nhóm chung');
    // Không xóa được gì ⇒ false, không thẻ.
    expect(
      await resolveSystemError(db, deps, {
        kind: 'lark_webhook',
        larkGroupId: null,
        groupName: 'Nhóm chung',
      }),
    ).toBe(false);
    expect(calls).toHaveLength(3);
  });

  it('ai_outage: ghi thêm model, kết thúc theo okModels/minAgeMs, xóa cả dòng cũ ai_outage_lark:*', async () => {
    const results = await Promise.all([
      reportSystemError(db, deps, { kind: 'ai_outage', reason: 'Hết tiền Gemini', model: 'gemini-a' }),
      reportSystemError(db2, deps, { kind: 'ai_outage', reason: 'Hết tiền Gemini', model: 'gemini-b' }),
      reportSystemError(db, deps, { kind: 'ai_outage', reason: 'Hết tiền Gemini', model: 'gemini-a' }),
    ]);
    expect(results.filter((r) => r.status === 'started')).toHaveLength(1);
    expect(titles()).toEqual([SYSTEM_ERROR_TITLES.ai_outage.started]);
    expect(await isAiOutageActive(db)).toBe(true);
    const ep = await getSystemErrorEpisode(db, { kind: 'ai_outage' });
    expect([...(ep?.models ?? [])].sort()).toEqual(['gemini-a', 'gemini-b']);

    // Thiếu model ⇒ chưa kết thúc.
    clock += 10 * 60_000;
    expect(
      await resolveSystemError(db, deps, { kind: 'ai_outage', okModels: ['gemini-a'], minAgeMs: 300_000 }),
    ).toBe(false);
    // Chưa đủ lâu ⇒ chưa kết thúc.
    expect(
      await resolveSystemError(db, deps, {
        kind: 'ai_outage',
        okModels: ['gemini-a', 'gemini-b'],
        minAgeMs: 60 * 60_000,
      }),
    ).toBe(false);
    expect(calls).toHaveLength(1);

    // Dòng cũ (trước khi có nhóm lỗi) — vẫn tính là AI đang ngừng.
    await db.insert(appSettings).values({
      key: 'ai_outage_lark:wh-cu',
      value: {
        larkGroupId: null,
        since: new Date(clock - 20 * 60_000).toISOString(),
        reason: 'x',
        models: ['gemini-a'],
        claimId: 'c',
      },
    });
    const ok = await Promise.all(
      Array.from({ length: 4 }, (_, i) =>
        resolveSystemError(i % 2 ? db2 : db, deps, {
          kind: 'ai_outage',
          okModels: ['gemini-a', 'gemini-b'],
          minAgeMs: 300_000,
        }),
      ),
    );
    expect(ok.filter(Boolean)).toHaveLength(1);
    expect(titles()).toEqual([SYSTEM_ERROR_TITLES.ai_outage.started, SYSTEM_ERROR_TITLES.ai_outage.resolved]);
    expect(await isAiOutageActive(db)).toBe(false);
    // since trên thẻ hết lỗi = dòng sớm nhất (dòng cũ, 20 phút trước) ⇒ kéo dài 20 phút.
    expect(JSON.stringify(calls[1]!.body)).toContain('20 phút');
  });

  it('ai_outage chỉ còn dòng cũ ⇒ coi như đang ngừng; kết thúc ⇒ xóa hết + một thẻ hết lỗi', async () => {
    await db.insert(appSettings).values([
      {
        key: 'ai_outage_lark:wh-1',
        value: { since: new Date(clock - 3_600_000).toISOString(), models: ['m'] },
      },
      {
        key: 'ai_outage_lark:wh-2',
        value: { since: new Date(clock - 3_600_000).toISOString(), models: ['m'] },
      },
    ]);
    expect(await isAiOutageActive(db)).toBe(true);
    expect(await listSystemErrorEpisodes(db, 'ai_outage')).toEqual([]);
    expect(await resolveSystemError(db, deps, { kind: 'ai_outage', okModels: ['m'], minAgeMs: 0 })).toBe(
      true,
    );
    expect(await isAiOutageActive(db)).toBe(false);
    expect(titles()).toEqual([SYSTEM_ERROR_TITLES.ai_outage.resolved]);
  });

  it('`always` gửi thẻ hết lỗi cho đợt chưa từng báo; không xóa được dòng ⇒ không thẻ', async () => {
    await unconfigureErrorGroup();
    await reportSystemError(db, deps, { kind: 'storage', source: 'attachment_retry', error: 'ENOSPC' });
    await configureErrorGroup();
    expect(await resolveSystemError(db, deps, { kind: 'storage' }, { always: true })).toBe(true);
    expect(titles()).toEqual([SYSTEM_ERROR_TITLES.storage.resolved]);
    expect(await resolveSystemError(db, deps, { kind: 'storage' }, { always: true })).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it('lỗi DB ⇒ không ném (failed / false)', async () => {
    const broken = {
      select: () => {
        throw new Error('db hỏng');
      },
      insert: () => {
        throw new Error('db hỏng');
      },
      execute: () => Promise.reject(new Error('db hỏng')),
    } as unknown as Db;
    expect(
      await reportSystemError(broken, deps, { kind: 'storage', source: 'api_upload', error: 'x' }),
    ).toEqual({
      status: 'failed',
      notified: false,
    });
    expect(await resolveSystemError(broken, deps, { kind: 'storage' })).toBe(false);
    await expect(reportStorageOk(broken, deps)).resolves.toBeUndefined();
    await expect(
      reportStorageFailure(broken, deps, {
        error: Object.assign(new Error('x'), { code: 'ENOSPC' }),
        source: 'api_upload',
      }),
    ).resolves.toBe(true);
    expect(calls).toHaveLength(0);
  });
});

describe('bộ chuyển (adapters)', () => {
  it('kho tệp: lỗi 4xx bỏ qua; lỗi kho ⇒ một thẻ; lưu được ⇒ một thẻ hết lỗi; lưu được tiếp ⇒ không đụng DB', async () => {
    const clientErr = Object.assign(new Error('NoSuchKey'), { $metadata: { httpStatusCode: 404 } });
    expect(await reportStorageFailure(db, deps, { error: clientErr, source: 'api_upload' })).toBe(false);
    expect(await getSystemErrorEpisode(db, { kind: 'storage' })).toBeNull();

    // Chưa có đợt: "Ok" chỉ đọc DB một lần rồi dùng bộ nhớ.
    await reportStorageOk(db, deps);
    const backend = new Error('No writable volumes');
    const handled = await Promise.all([
      reportStorageFailure(db, deps, { error: backend, source: 'inbound_attachment' }),
      reportStorageFailure(db2, deps, { error: backend, source: 'attachment_retry' }),
    ]);
    expect(handled).toEqual([true, true]);
    expect(titles()).toEqual([SYSTEM_ERROR_TITLES.storage.started]);

    await Promise.all([reportStorageOk(db, deps), reportStorageOk(db, deps), reportStorageOk(db2, deps)]);
    expect(titles()).toEqual([SYSTEM_ERROR_TITLES.storage.started, SYSTEM_ERROR_TITLES.storage.resolved]);
    expect(await getSystemErrorEpisode(db, { kind: 'storage' })).toBeNull();

    // Không còn đợt ⇒ "Ok" không đụng DB (bộ nhớ trong tiến trình).
    const select = vi.spyOn(db, 'select');
    const execute = vi.spyOn(db, 'execute');
    try {
      await Promise.all(Array.from({ length: 5 }, () => reportStorageOk(db, deps)));
      expect(select).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
    } finally {
      select.mockRestore();
      execute.mockRestore();
    }
    expect(calls).toHaveLength(2);
  });

  it('kho tệp: đợt do tiến trình khác bắt đầu ⇒ "Ok" biết sau khi làm mới bộ nhớ', async () => {
    await reportStorageOk(db, deps); // nạp bộ nhớ: không có đợt
    // Tiến trình khác (pool 2 = bộ nhớ riêng) báo lỗi.
    await reportStorageFailure(db2, deps, {
      error: Object.assign(new Error('x'), { code: 'ENOSPC' }),
      source: 'api_upload',
    });
    await reportStorageOk(db, deps);
    expect(titles()).toEqual([SYSTEM_ERROR_TITLES.storage.started]); // bộ nhớ còn hạn ⇒ chưa biết
    resetSystemErrorActiveCache(db);
    await reportStorageOk(db, deps);
    expect(titles()).toEqual([SYSTEM_ERROR_TITLES.storage.started, SYSTEM_ERROR_TITLES.storage.resolved]);
  });

  it('webhook nhóm nghiệp vụ: lỗi ⇒ thẻ tới NHÓM LỖI (không tới nhóm hỏng); gửi được ⇒ "đã gửi lại được"', async () => {
    const err = new LarkNotifyError('Lark từ chối tin (mã 19001): incoming webhook access token invalid');
    await Promise.all([
      reportLarkWebhookFailure(db, deps, { larkGroupId: 'g-1', groupName: 'Nhóm Kinh doanh', error: err }),
      reportLarkWebhookFailure(db2, deps, { larkGroupId: 'g-1', groupName: 'Nhóm Kinh doanh', error: err }),
      reportLarkWebhookFailure(db, deps, { larkGroupId: null, groupName: 'Nhóm chung', error: err }),
    ]);
    expect(calls).toHaveLength(2);
    expect(calls.every((c) => c.url === ERROR_HOOK)).toBe(true);
    const bodies = calls.map((c) => JSON.stringify(c.body)).join('\n');
    expect(bodies).toContain('Nhóm Kinh doanh');
    expect(bodies).toContain('Nhóm chung');
    expect(bodies).toContain('19001');

    // Nhóm khác gửi được ⇒ không gì.
    await reportLarkWebhookOk(db, deps, { larkGroupId: 'g-2', groupName: 'Nhóm khác' });
    expect(calls).toHaveLength(2);
    await reportLarkWebhookOk(db, deps, { larkGroupId: 'g-1', groupName: 'Nhóm Kinh doanh (mới)' });
    await reportLarkWebhookOk(db, deps, { larkGroupId: 'g-1', groupName: 'Nhóm Kinh doanh (mới)' });
    expect(titles().slice(2)).toEqual([SYSTEM_ERROR_TITLES.lark_webhook.resolved]);
    expect(JSON.stringify(calls[2]!.body)).toContain('Nhóm Kinh doanh (mới)');
    expect(await getSystemErrorEpisode(db, { kind: 'lark_webhook', larkGroupId: null })).not.toBeNull();
  });

  it('nhóm lỗi trùng webhook với nhóm nghiệp vụ hỏng ⇒ gửi hỏng chỉ log, không đệ quy', async () => {
    larkStatus = 400;
    await reportLarkWebhookFailure(db, deps, {
      larkGroupId: null,
      groupName: 'Nhóm chung',
      error: new LarkNotifyError('Lark trả lỗi HTTP 400'),
    });
    expect(calls).toHaveLength(1);
    expect(await listSystemErrorEpisodes(db, 'lark_webhook')).toHaveLength(1);
  });

  it('kênh: mất kết nối ⇒ một thẻ mỗi kênh; kết nối lại ⇒ một thẻ', async () => {
    const input = {
      channelAccountId: 'kenh-a',
      channelName: 'Dezon Nội thất',
      channelType: 'messenger' as const,
      error: 'Token trang hết hạn — cần kết nối lại',
    };
    await Promise.all([
      reportChannelDisconnected(db, deps, input),
      reportChannelDisconnected(db2, deps, input),
      reportChannelDisconnected(db, deps, { ...input, channelAccountId: 'kenh-b', channelName: 'Trang B' }),
    ]);
    expect(titles()).toEqual([SYSTEM_ERROR_TITLES.channel.started, SYSTEM_ERROR_TITLES.channel.started]);
    expect(calls.some((c) => JSON.stringify(c.body).includes('/admin/channels'))).toBe(true);

    await reportChannelReconnected(db, deps, { channelAccountId: 'kenh-a', channelName: 'Dezon Nội thất' });
    await reportChannelReconnected(db2, deps, { channelAccountId: 'kenh-a', channelName: 'Dezon Nội thất' });
    expect(titles().filter((x) => x === SYSTEM_ERROR_TITLES.channel.resolved)).toHaveLength(1);
    expect((await listSystemErrorEpisodes(db, 'channel')).map((e) => e.key)).toEqual([
      'system_error:channel:kenh-b',
    ]);
  });
});

describe('sendLarkErrorTest', () => {
  it('chưa cấu hình ⇒ not_configured; cấu hình ⇒ sent (tới nhóm lỗi, có ký); Lark từ chối ⇒ ném LarkNotifyError', async () => {
    await unconfigureErrorGroup();
    expect(await sendLarkErrorTest(db, deps)).toBe('not_configured');
    expect(calls).toHaveLength(0);
    await configureErrorGroup('bi-mat');
    expect(await sendLarkErrorTest(db, deps)).toBe('sent');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(ERROR_HOOK);
    expect(calls[0]!.body.sign).toEqual(expect.any(String));
    larkStatus = 400;
    await expect(sendLarkErrorTest(db, deps)).rejects.toBeInstanceOf(LarkNotifyError);
    // Cấu hình nhóm lỗi không ảnh hưởng dòng 'lark' nghiệp vụ.
    expect((await rawValue('lark'))?.webhookUrl).toBe(BUSINESS_HOOK);
  });
});
