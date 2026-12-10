// E2E "Nhóm nhận thông báo lỗi": /settings/lark/errors (GET/PUT + Gửi thử, chỉ admin, secret không trả ra) và các nơi
// API báo lỗi hệ thống — kho tệp lỗi khi tải tệp lên (POST /media/uploads), webhook Lark nghiệp vụ hỏng khi nhân viên
// bấm nút banner, Trang kết nối lại. Thẻ lỗi CHỈ tới webhook của nhóm nhận lỗi, không bao giờ tới nhóm nghiệp vụ.
import {
  type MediaStorage,
  type MessengerGraphApi,
  resetSystemErrorActiveCache,
  systemErrorKey,
} from '@dezon/core';
import { appSettings, channelAccounts, conversations, createDb, type Db, handoffs } from '@dezon/db';
import {
  type ChatbotDto,
  type LarkErrorSettingsDto,
  type LarkGroupDto,
  type LoginResponse,
  SYSTEM_ERROR_TITLES,
} from '@dezon/shared';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { eq, like } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.factory';
import { type InboxSeed, PAGE_ID, seedInbox } from './inbox-seed';
import { ADMIN, AGENT, startInfra, type TestInfra } from './test-env';

const ERROR_HOOK = 'https://open.larksuite.com/open-apis/bot/v2/hook/nhom-loi';
const ERROR_HOOK_2 = 'https://open.larksuite.com/open-apis/bot/v2/hook/nhom-loi-2';
const BUSINESS_HOOK = 'https://open.larksuite.com/open-apis/bot/v2/hook/nhom-nghiep-vu';
const ERROR_SECRET = 'bi-mat-nhom-loi';
/** PNG 1x1 hợp lệ. */
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

/** fetch giả cho webhook Lark: mặc định thành công; URL nằm trong `larkFailures` ⇒ Lark từ chối. */
const larkFailures = new Map<string, { status: number; body: unknown }>();
const larkCalls: { url: string; body: Record<string, unknown> }[] = [];
const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  larkCalls.push({ url, body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
  const reply = larkFailures.get(url) ?? { status: 200, body: { code: 0, msg: 'success' } };
  return new Response(JSON.stringify(reply.body), {
    status: reply.status,
    headers: { 'content-type': 'application/json' },
  });
}) as typeof fetch;
const callsTo = (url: string) => larkCalls.filter((c) => c.url === url);
const cardText = (call: { body: Record<string, unknown> }) => JSON.stringify(call.body);

/** MediaStorage trong bộ nhớ; `storageFailure` ≠ null ⇒ put ném lỗi đó (giả SeaweedFS/S3 hỏng). */
let storageFailure: unknown = null;
const files = new Map<string, Buffer>();
const storage: MediaStorage = {
  put: async (key, body) => {
    if (storageFailure) throw storageFailure;
    files.set(key, body);
  },
  get: async (key) => {
    const file = files.get(key);
    if (!file) throw new Error(`Không có ${key}`);
    return file;
  },
  getStream: async () => {
    throw new Error('không dùng trong test');
  },
  delete: async (key) => void files.delete(key),
  signedUrl: async (key) => `https://s3.test/${key}?sig=test`,
  ping: async () => undefined,
};

/** Lỗi giống SeaweedFS/S3 khi hết volume ghi được (S3ServiceException 500). */
function seaweedNoVolumes(): Error {
  return Object.assign(new Error('No writable volumes in volume layout'), {
    name: 'InternalError',
    $fault: 'server',
    $metadata: { httpStatusCode: 500 },
  });
}

const fakeGraph: MessengerGraphApi = {
  getPage: async () => ({ id: PAGE_ID, name: 'Trang thử nghiệm' }),
  subscribeApp: async () => undefined,
  unsubscribeApp: async () => undefined,
};

let infra: TestInfra;
let app: NestFastifyApplication;
let db: Db;
let closeDb: () => Promise<void>;
let seed: InboxSeed;
let adminToken: string;
let agentToken: string;

beforeAll(async () => {
  infra = await startInfra();
  seed = await seedInbox(infra.databaseUrl);
  ({ db, close: closeDb } = createDb(infra.databaseUrl, { max: 2 }));
  app = await createApp(undefined, {
    mediaStorage: storage,
    messengerGraph: fakeGraph,
    llm: null,
    geminiModels: null,
    fetch: fakeFetch,
  });
  adminToken = await login(ADMIN.email, ADMIN.password);
  agentToken = await login(AGENT.email, AGENT.password);
});

afterEach(() => {
  larkCalls.length = 0;
  larkFailures.clear();
  storageFailure = null;
});

afterAll(async () => {
  await app?.close();
  await closeDb?.();
  await infra?.stop();
});

async function login(email: string, password: string): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/auth/login', payload: { email, password } });
  expect(res.statusCode).toBe(200);
  return res.json<LoginResponse>().accessToken;
}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
const call = (token: string | null, method: Method, url: string, payload?: unknown) =>
  app.inject({
    method,
    url,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}),
  });
const asAdmin = (method: Method, url: string, payload?: unknown) => call(adminToken, method, url, payload);
const asAgent = (method: Method, url: string, payload?: unknown) => call(agentToken, method, url, payload);

/** Cấu hình nhóm nhận lỗi (webhook không secret cho gọn). */
async function configureErrorGroup(webhookUrl: string | null = ERROR_HOOK): Promise<void> {
  const res = await asAdmin('PUT', '/settings/lark/errors', { webhookUrl, secret: null });
  expect(res.statusCode).toBe(200);
}

/** Xóa mọi dòng trạng thái đợt lỗi giữa các test. */
async function clearEpisodes(): Promise<void> {
  await db.delete(appSettings).where(like(appSettings.key, 'system_error:%'));
  // Bộ nhớ "đợt đang diễn ra" trong tiến trình (app Nest chạy chung tiến trình) phải nạp lại từ DB.
  resetSystemErrorActiveCache();
}

function upload(token: string) {
  const boundary = '----dezon-test-boundary';
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="anh.png"\r\n` +
      'Content-Type: image/png\r\n\r\n',
  );
  return app.inject({
    method: 'POST',
    url: '/media/uploads',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': `multipart/form-data; boundary=${boundary}`,
    },
    payload: Buffer.concat([head, PNG_1X1, Buffer.from(`\r\n--${boundary}--\r\n`)]),
  });
}

describe('phân quyền /settings/lark/errors', () => {
  const ROUTES: [Method, string, unknown?][] = [
    ['GET', '/settings/lark/errors'],
    ['PUT', '/settings/lark/errors', { webhookUrl: null }],
    ['POST', '/settings/lark/errors/test'],
  ];

  it.each(ROUTES)('chưa đăng nhập gọi %s %s => 401', async (method, url, payload) => {
    expect((await call(null, method, url, payload)).statusCode).toBe(401);
  });

  it.each(ROUTES)('agent gọi %s %s => 403', async (method, url, payload) => {
    expect((await asAgent(method, url, payload)).statusCode).toBe(403);
  });
});

describe('GET/PUT /settings/lark/errors + Gửi thử', () => {
  it('lưu / đọc; secret không trả ra; giữ / xóa secret; tách biệt nhóm chung; 400 / 502', async () => {
    expect((await asAdmin('GET', '/settings/lark/errors')).json()).toEqual({
      webhookUrl: null,
      hasSecret: false,
    });

    // Chưa cấu hình ⇒ Gửi thử 400 (không gọi Lark).
    const notConfigured = await asAdmin('POST', '/settings/lark/errors/test');
    expect(notConfigured.statusCode).toBe(400);
    expect(notConfigured.json<{ message: string }>().message).toContain('nhóm nhận thông báo lỗi');
    expect(larkCalls).toHaveLength(0);

    const saved = await asAdmin('PUT', '/settings/lark/errors', {
      webhookUrl: ERROR_HOOK,
      secret: ERROR_SECRET,
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json<LarkErrorSettingsDto>()).toEqual({ webhookUrl: ERROR_HOOK, hasSecret: true });
    expect(saved.body).not.toContain(ERROR_SECRET);

    const read = await asAdmin('GET', '/settings/lark/errors');
    expect(read.json<LarkErrorSettingsDto>()).toEqual({ webhookUrl: ERROR_HOOK, hasSecret: true });
    expect(read.body).not.toContain(ERROR_SECRET);
    // Secret lưu mã hóa; nhóm chung (app_settings 'lark') không đổi.
    const [row] = await db.select().from(appSettings).where(eq(appSettings.key, 'lark_errors'));
    expect(JSON.stringify(row?.value)).not.toContain(ERROR_SECRET);
    expect((await asAdmin('GET', '/settings/lark')).json()).toEqual({ webhookUrl: null, hasSecret: false });

    // Gửi thử: đúng webhook nhóm lỗi, có ký (secret), không tới nhóm nào khác.
    const tested = await asAdmin('POST', '/settings/lark/errors/test');
    expect(tested.statusCode).toBe(200);
    expect(tested.json()).toEqual({ ok: true });
    expect(larkCalls.map((c) => c.url)).toEqual([ERROR_HOOK]);
    expect(larkCalls[0]!.body.sign).toEqual(expect.any(String));

    // Lark từ chối ⇒ 502 với câu tiếng Việt rõ ràng (kèm mã lỗi của Lark).
    larkFailures.set(ERROR_HOOK, {
      status: 200,
      body: { code: 19001, msg: 'param invalid: incoming webhook access token invalid' },
    });
    const rejected = await asAdmin('POST', '/settings/lark/errors/test');
    expect(rejected.statusCode).toBe(502);
    const message = rejected.json<{ message: string }>().message;
    expect(message).toContain('Không gửi được thẻ thử tới nhóm nhận thông báo lỗi');
    expect(message).toContain('19001');
    expect(message).not.toContain(ERROR_SECRET);
    larkFailures.clear();

    // Bỏ qua secret ⇒ giữ; đổi webhook.
    const kept = await asAdmin('PUT', '/settings/lark/errors', { webhookUrl: ERROR_HOOK_2 });
    expect(kept.json<LarkErrorSettingsDto>()).toEqual({ webhookUrl: ERROR_HOOK_2, hasSecret: true });
    // null ⇒ xóa secret; '' cũng xóa.
    const cleared = await asAdmin('PUT', '/settings/lark/errors', { webhookUrl: ERROR_HOOK_2, secret: null });
    expect(cleared.json<LarkErrorSettingsDto>()).toEqual({ webhookUrl: ERROR_HOOK_2, hasSecret: false });
    await asAdmin('PUT', '/settings/lark/errors', { webhookUrl: ERROR_HOOK_2, secret: 'x' });
    const emptied = await asAdmin('PUT', '/settings/lark/errors', { webhookUrl: ERROR_HOOK_2, secret: '' });
    expect(emptied.json<LarkErrorSettingsDto>().hasSecret).toBe(false);

    // 400: không phải https / thiếu webhookUrl / secret quá dài.
    expect(
      (await asAdmin('PUT', '/settings/lark/errors', { webhookUrl: 'http://x.test/hook' })).statusCode,
    ).toBe(400);
    expect((await asAdmin('PUT', '/settings/lark/errors', {})).statusCode).toBe(400);
    expect(
      (await asAdmin('PUT', '/settings/lark/errors', { webhookUrl: ERROR_HOOK, secret: 'x'.repeat(201) }))
        .statusCode,
    ).toBe(400);

    // webhookUrl null ⇒ tắt (Gửi thử lại 400).
    const off = await asAdmin('PUT', '/settings/lark/errors', { webhookUrl: null });
    expect(off.json<LarkErrorSettingsDto>()).toEqual({ webhookUrl: null, hasSecret: false });
    expect((await asAdmin('POST', '/settings/lark/errors/test')).statusCode).toBe(400);
  });
});

describe('POST /media/uploads: kho tệp lỗi ⇒ báo nhóm nhận lỗi', () => {
  it('lỗi kho tệp ⇒ một thẻ "Kho ảnh lỗi" mỗi đợt, phản hồi như cũ; lưu lại được ⇒ thẻ "hoạt động lại"', async () => {
    await clearEpisodes();
    await configureErrorGroup();
    storageFailure = seaweedNoVolumes();

    const failed = await upload(agentToken);
    expect(failed.statusCode).toBe(500);
    expect(failed.body).not.toContain('No writable volumes');
    expect(callsTo(ERROR_HOOK)).toHaveLength(1);
    expect(cardText(callsTo(ERROR_HOOK)[0]!)).toContain(SYSTEM_ERROR_TITLES.storage.started);
    const [episode] = await db
      .select()
      .from(appSettings)
      .where(eq(appSettings.key, systemErrorKey({ kind: 'storage' })));
    expect(episode).toBeDefined();

    // Lỗi tiếp trong cùng đợt ⇒ không gửi thêm.
    expect((await upload(agentToken)).statusCode).toBe(500);
    expect(callsTo(ERROR_HOOK)).toHaveLength(1);

    // Lưu được ⇒ đúng một thẻ "Kho ảnh hoạt động lại"; phản hồi upload giữ nguyên hợp đồng.
    storageFailure = null;
    const ok = await upload(agentToken);
    expect(ok.statusCode).toBe(201);
    expect(ok.json()).toMatchObject({ type: 'image', width: 1, height: 1 });
    expect(callsTo(ERROR_HOOK)).toHaveLength(2);
    expect(cardText(callsTo(ERROR_HOOK)[1]!)).toContain(SYSTEM_ERROR_TITLES.storage.resolved);
    expect(
      await db
        .select()
        .from(appSettings)
        .where(eq(appSettings.key, systemErrorKey({ kind: 'storage' }))),
    ).toEqual([]);

    expect((await upload(agentToken)).statusCode).toBe(201);
    expect(callsTo(ERROR_HOOK)).toHaveLength(2);
    // Không có thẻ nào tới nơi khác ngoài nhóm nhận lỗi.
    expect(larkCalls.every((c) => c.url === ERROR_HOOK)).toBe(true);
  });

  it('lỗi 4xx của kho (không phải lỗi máy chủ kho) ⇒ không báo', async () => {
    await clearEpisodes();
    await configureErrorGroup();
    storageFailure = Object.assign(new Error('Access Denied'), {
      name: 'AccessDenied',
      $fault: 'client',
      $metadata: { httpStatusCode: 403 },
    });
    expect((await upload(agentToken)).statusCode).toBe(500);
    expect(larkCalls).toHaveLength(0);
  });

  it('chưa cấu hình nhóm nhận lỗi ⇒ chỉ ghi log, phản hồi như cũ', async () => {
    await clearEpisodes();
    await configureErrorGroup(null);
    storageFailure = seaweedNoVolumes();
    expect((await upload(agentToken)).statusCode).toBe(500);
    expect(larkCalls).toHaveLength(0);
    storageFailure = null;
    expect((await upload(agentToken)).statusCode).toBe(201);
    expect(larkCalls).toHaveLength(0);
  });
});

describe('nhân viên bấm nút banner: webhook nhóm nghiệp vụ hỏng ⇒ báo nhóm nhận lỗi', () => {
  async function makePendingHuman(conversationId: string, chatbotId: string): Promise<void> {
    await db.delete(handoffs).where(eq(handoffs.conversationId, conversationId));
    await db
      .update(conversations)
      .set({
        chatbotId,
        aiMode: 'off',
        status: 'pending_human',
        handoffReason: 'other',
        handoffAt: new Date(),
        assignedUserId: null,
      })
      .where(eq(conversations.id, conversationId));
    await db
      .insert(handoffs)
      .values({ conversationId, reasonCode: 'other', summary: 'Công trình thử', createdBy: 'ai' });
  }

  it('Lark 19001 ⇒ một thẻ lỗi (tên nhóm) tới nhóm nhận lỗi; gửi lại được ⇒ thẻ "đã gửi lại được"', async () => {
    await clearEpisodes();
    await configureErrorGroup();
    const botRes = await asAdmin('POST', '/chatbots', { name: 'Bot báo nút', handoffActionLark: true });
    expect(botRes.statusCode).toBe(201);
    const bot = botRes.json<ChatbotDto>();
    const groupRes = await asAdmin('POST', '/settings/lark/groups', {
      name: 'Nhóm thợ hỏng',
      webhookUrl: BUSINESS_HOOK,
      chatbotIds: [bot.id],
    });
    expect(groupRes.statusCode).toBe(201);
    const group = groupRes.json<LarkGroupDto>();
    const conversationId = seed.unassignedConversationId;

    larkFailures.set(BUSINESS_HOOK, {
      status: 200,
      body: { code: 19001, msg: 'param invalid: incoming webhook access token invalid' },
    });
    await makePendingHuman(conversationId, bot.id);
    // Thao tác của nhân viên vẫn thành công dù Lark lỗi.
    expect((await asAgent('POST', `/conversations/${conversationId}/handoff/ack`)).statusCode).toBe(200);
    expect(callsTo(BUSINESS_HOOK)).toHaveLength(1);
    expect(callsTo(ERROR_HOOK)).toHaveLength(1);
    const errorCard = cardText(callsTo(ERROR_HOOK)[0]!);
    expect(errorCard).toContain(SYSTEM_ERROR_TITLES.lark_webhook.started);
    expect(errorCard).toContain('Nhóm thợ hỏng');
    expect(errorCard).not.toContain('Công trình thử');

    // Vẫn hỏng trong vòng 24 giờ ⇒ không báo lại.
    await makePendingHuman(conversationId, bot.id);
    expect((await asAgent('POST', `/conversations/${conversationId}/handoff/ack`)).statusCode).toBe(200);
    expect(callsTo(ERROR_HOOK)).toHaveLength(1);

    // Admin dán webhook mới ⇒ lần gửi sau được ⇒ đúng một thẻ "đã gửi lại được".
    larkFailures.clear();
    await makePendingHuman(conversationId, bot.id);
    expect((await asAgent('POST', `/conversations/${conversationId}/handoff/ack`)).statusCode).toBe(200);
    expect(callsTo(ERROR_HOOK)).toHaveLength(2);
    expect(cardText(callsTo(ERROR_HOOK)[1]!)).toContain(SYSTEM_ERROR_TITLES.lark_webhook.resolved);
    expect(
      await db
        .select()
        .from(appSettings)
        .where(eq(appSettings.key, systemErrorKey({ kind: 'lark_webhook', larkGroupId: group.id }))),
    ).toEqual([]);

    await asAdmin('DELETE', `/settings/lark/groups/${group.id}`);
  });

  it('chính nhóm nhận lỗi cũng hỏng ⇒ chỉ log, không đệ quy, thao tác vẫn thành công', async () => {
    await clearEpisodes();
    await configureErrorGroup();
    const bot = (
      await asAdmin('POST', '/chatbots', { name: 'Bot báo nút 2', handoffActionLark: true })
    ).json<ChatbotDto>();
    const group = (
      await asAdmin('POST', '/settings/lark/groups', {
        name: 'Nhóm hỏng 2',
        webhookUrl: BUSINESS_HOOK,
        chatbotIds: [bot.id],
      })
    ).json<LarkGroupDto>();
    const conversationId = seed.unassignedConversationId;
    larkFailures.set(BUSINESS_HOOK, { status: 500, body: {} });
    larkFailures.set(ERROR_HOOK, { status: 500, body: {} });
    await makePendingHuman(conversationId, bot.id);
    expect((await asAgent('POST', `/conversations/${conversationId}/handoff/ack`)).statusCode).toBe(200);
    expect(callsTo(BUSINESS_HOOK)).toHaveLength(1);
    expect(callsTo(ERROR_HOOK)).toHaveLength(1);
    await asAdmin('DELETE', `/settings/lark/groups/${group.id}`);
  });
});

describe('Trang kết nối lại ⇒ kết thúc đợt "mất kết nối"', () => {
  it('kết nối lại Trang đang có đợt lỗi ⇒ đúng một thẻ "Trang đã kết nối lại" tới nhóm nhận lỗi', async () => {
    await clearEpisodes();
    await configureErrorGroup();
    await db
      .update(channelAccounts)
      .set({ status: 'expired', lastError: 'Token hết hạn' })
      .where(eq(channelAccounts.id, seed.channelId));
    const now = new Date().toISOString();
    await db.insert(appSettings).values({
      key: systemErrorKey({ kind: 'channel', channelAccountId: seed.channelId }),
      value: {
        kind: 'channel',
        episodeId: 'e2e',
        since: now,
        lastNotifiedAt: now,
        error: 'Token hết hạn',
        label: 'Trang thử nghiệm',
      },
    });
    // Dòng đợt lỗi được chèn thẳng vào DB ⇒ bỏ bộ nhớ đệm để lần kết nối lại đọc đúng.
    resetSystemErrorActiveCache();

    const res = await asAdmin('POST', '/channels/messenger', {
      pageAccessToken: 'EAAG-page-token-moi-1234567890',
    });
    expect(res.statusCode).toBe(201);
    expect(callsTo(ERROR_HOOK)).toHaveLength(1);
    expect(cardText(callsTo(ERROR_HOOK)[0]!)).toContain(SYSTEM_ERROR_TITLES.channel.resolved);
    expect(
      await db
        .select()
        .from(appSettings)
        .where(eq(appSettings.key, systemErrorKey({ kind: 'channel', channelAccountId: seed.channelId }))),
    ).toEqual([]);

    // Kết nối lại lần nữa (không có đợt) ⇒ không gửi gì.
    expect(
      (await asAdmin('POST', '/channels/messenger', { pageAccessToken: 'EAAG-page-token-moi-1234567890' }))
        .statusCode,
    ).toBe(201);
    expect(callsTo(ERROR_HOOK)).toHaveLength(1);
  });
});
