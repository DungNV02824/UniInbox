// Test tích hợp: kênh mất kết nối / kết nối lại ⇒ báo nhóm Lark nhận lỗi (system-errors). Postgres thật
// (Testcontainers), Graph giả qua fetch; bộ chuyển system-errors được mock để kiểm lời gọi (notifier test riêng).
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import {
  appSettings,
  channelAccounts,
  contactIdentities,
  contacts,
  conversations,
  createDb,
  messages,
  runMigrations,
  seedUsers,
  type Db,
  type DbHandle,
} from '@dezon/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearChannelErrorEpisode, markChannelCredentialsInvalid } from '../src/channels/health';
import { deleteChannel } from '../src/channels/delete';
import { connectMessengerPage, disconnectChannel } from '../src/channels/service';
import { createMessengerConnector, type MessengerGraphApi } from '../src/connectors/messenger';
import { PermanentSendError, type ChannelConnector } from '../src/connectors/types';
import { processOutboundMessage } from '../src/pipeline/outbound';
import type { PipelineDeps } from '../src/pipeline/types';
import { syncMessengerAccount } from '../src/sync';
import { reportChannelDisconnected, reportChannelReconnected } from '../src/system-errors/adapters';
import { systemErrorKey } from '../src/system-errors/keys';
import type { SystemErrorDeps } from '../src/system-errors/types';
import { createMemoryStorage } from './helpers/memory-storage';

vi.mock('../src/system-errors/adapters', () => ({
  reportChannelDisconnected: vi.fn(async () => {}),
  reportChannelReconnected: vi.fn(async () => {}),
  reportStorageFailure: vi.fn(async () => false),
  reportStorageOk: vi.fn(async () => {}),
  reportLarkWebhookFailure: vi.fn(async () => {}),
  reportLarkWebhookOk: vi.fn(async () => {}),
  isStorageBackendError: vi.fn(() => false),
}));

const disconnected = vi.mocked(reportChannelDisconnected);
const reconnected = vi.mocked(reportChannelReconnected);

let container: StartedPostgreSqlContainer;
let handle: DbHandle;
let db: Db;
let agentId: string;
let adminId: string;

/** Graph giả: 'ok' | 'token' (190) | 'forbidden' (10, thiếu quyền đọc) | 'rate' (32). */
let graphMode: 'ok' | 'token' | 'forbidden' | 'rate';
let sendCounter: number;

const graphFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  const parts = url.pathname.split('/').filter(Boolean);
  const error = (code: number, extra: object = {}) =>
    new Response(JSON.stringify({ error: { code, type: 'OAuthException', ...extra } }), { status: 400 });
  if (graphMode === 'token') return error(190, { error_subcode: 463 });
  if (graphMode === 'forbidden') return error(10);
  if (graphMode === 'rate') return error(32);
  if (init?.method === 'POST' && parts[2] === 'messages') {
    sendCounter++;
    return new Response(JSON.stringify({ recipient_id: 'x', message_id: `m_sent_${sendCounter}` }));
  }
  if (parts[2] === 'conversations') return new Response(JSON.stringify({ data: [], paging: {} }));
  return new Response(JSON.stringify({}));
};

const cipher = {
  encryptJson: (v: unknown) => JSON.stringify(v),
  decryptJson: <T>(s: string) => JSON.parse(s) as T,
};
const silent = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const systemErrors: SystemErrorDeps = { cipher, logger: silent, appUrl: 'https://inbox.test' };

/** Zalo OA giả: gửi luôn thành công. */
const zaloConnector: ChannelConnector = {
  type: 'zalo_oa',
  verifyWebhook: () => true,
  parseWebhook: async () => [],
  send: async () => ({ externalMessageId: `zalo_${++sendCounter}` }),
};

function makeDeps(withSystemErrors = true): PipelineDeps {
  const deps: PipelineDeps & { systemErrors?: SystemErrorDeps | null } = {
    connectors: {
      messenger: createMessengerConnector({
        appId: 'own-app',
        appSecret: 'app-secret',
        graphBaseUrl: 'https://graph.test',
        graphVersion: 'v26.0',
        fetch: graphFetch,
      }),
      zalo_oa: zaloConnector,
    },
    storage: createMemoryStorage(),
    cipher,
    publisher: { emit: () => {} },
    ctx: {
      signUrl: async (key) => `signed:${key}`,
      now: () => new Date(),
      policy: { metaHumanAgentEnabled: false, zaloOaAllowPaidBot: false },
    },
    logger: silent,
    maxMediaBytes: 25 * 1024 * 1024,
    ownAppIds: { messenger: 'own-app' },
    fetch: graphFetch,
    ...(withSystemErrors ? { systemErrors } : {}),
  };
  return deps;
}

let seq = 0;
async function makeChannel(type: 'messenger' | 'zalo_oa' = 'messenger') {
  seq++;
  const [row] = await db
    .insert(channelAccounts)
    .values({
      type,
      displayName: `Trang ${seq}`,
      externalId: `ext-${seq}`,
      status: 'connected',
      credentials: { enc: JSON.stringify({ pageAccessToken: 'page-token', accessToken: 'oa-token' }) },
      settings: {},
    })
    .returning({ id: channelAccounts.id, displayName: channelAccounts.displayName });
  return row!;
}

/** Hội thoại + một tin nhân viên đang chờ gửi trên kênh. */
async function queuedMessage(channelAccountId: string) {
  const [contact] = await db.insert(contacts).values({ displayName: 'Khách' }).returning({ id: contacts.id });
  const [identity] = await db
    .insert(contactIdentities)
    .values({ contactId: contact!.id, channelAccountId, externalUserId: `psid-${seq}` })
    .returning({ id: contactIdentities.id });
  const now = Date.now();
  const [conv] = await db
    .insert(conversations)
    .values({
      contactId: contact!.id,
      channelAccountId,
      contactIdentityId: identity!.id,
      lastCustomerMessageAt: new Date(now - 60_000),
      lastMessageAt: new Date(now - 60_000),
    })
    .returning({ id: conversations.id });
  const [msg] = await db
    .insert(messages)
    .values({
      conversationId: conv!.id,
      channelAccountId,
      senderType: 'agent',
      senderUserId: agentId,
      text: 'Dạ em chào anh/chị',
      status: 'queued',
      raw: { outbound: {} },
      sentAt: new Date(now - 1_000),
    })
    .returning({ id: messages.id });
  return msg!.id;
}

const channelOf = async (id: string) =>
  (await db.select().from(channelAccounts).where(eq(channelAccounts.id, id)))[0]!;

beforeAll(async () => {
  container = await new PostgreSqlContainer('pgvector/pgvector:pg16').start();
  const url = container.getConnectionUri();
  await runMigrations(url);
  handle = createDb(url, { max: 5 });
  db = handle.db;
  const users = await seedUsers(db, {
    admin: { email: 'admin@test.vn', password: 'matkhau123' },
    agent: { email: 'agent@test.vn', password: 'matkhau123' },
  });
  agentId = users.find((u) => u.role === 'agent')!.id;
  adminId = users.find((u) => u.role === 'admin')!.id;
});

afterAll(async () => {
  await handle?.close();
  await container?.stop();
});

beforeEach(() => {
  graphMode = 'ok';
  sendCounter = 0;
  disconnected.mockClear();
  reconnected.mockClear();
});

describe('gửi tin — token hỏng', () => {
  it('kênh expired + báo nhóm nhận lỗi một lần với tên trang', async () => {
    const ch = await makeChannel();
    const messageId = await queuedMessage(ch.id);
    graphMode = 'token';
    await processOutboundMessage(db, makeDeps(), messageId);

    const row = await channelOf(ch.id);
    expect(row.status).toBe('expired');
    expect(row.lastError).toContain('Token Fanpage');
    expect(disconnected).toHaveBeenCalledTimes(1);
    expect(disconnected.mock.calls[0]![1]).toBe(systemErrors);
    expect(disconnected.mock.calls[0]![2]).toEqual({
      channelAccountId: ch.id,
      channelName: ch.displayName,
      channelType: 'messenger',
      error: expect.stringContaining('Token Fanpage'),
    });
    expect(reconnected).not.toHaveBeenCalled();
  });

  it('chưa nối systemErrors: vẫn expired như cũ, không báo', async () => {
    const ch = await makeChannel();
    const messageId = await queuedMessage(ch.id);
    graphMode = 'token';
    await processOutboundMessage(db, makeDeps(false), messageId);
    expect((await channelOf(ch.id)).status).toBe('expired');
    expect(disconnected).not.toHaveBeenCalled();
  });

  it('gửi thành công trên Messenger: không gọi kết nối lại (Messenger kết thúc đợt qua đồng bộ)', async () => {
    const ch = await makeChannel();
    await processOutboundMessage(db, makeDeps(), await queuedMessage(ch.id));
    expect((await db.select().from(messages).where(eq(messages.channelAccountId, ch.id)))[0]!.status).toBe(
      'sent',
    );
    expect(reconnected).not.toHaveBeenCalled();
  });

  it('gửi thành công trên kênh không đồng bộ (Zalo OA) ⇒ báo kênh hoạt động', async () => {
    const ch = await makeChannel('zalo_oa');
    await processOutboundMessage(db, makeDeps(), await queuedMessage(ch.id));
    expect(reconnected).toHaveBeenCalledTimes(1);
    expect(reconnected.mock.calls[0]![2]).toEqual({ channelAccountId: ch.id, channelName: ch.displayName });
  });
});

describe('markChannelCredentialsInvalid', () => {
  it('kênh nhân viên đã tự ngắt kết nối: giữ disconnected, không báo', async () => {
    const ch = await makeChannel();
    await db.update(channelAccounts).set({ status: 'disconnected' }).where(eq(channelAccounts.id, ch.id));
    await markChannelCredentialsInvalid(
      db,
      { systemErrors, logger: silent },
      {
        channelAccountId: ch.id,
        error: 'Token hỏng',
      },
    );
    const row = await channelOf(ch.id);
    expect(row.status).toBe('disconnected');
    expect(row.lastError).toBeNull();
    expect(disconnected).not.toHaveBeenCalled();
  });

  it('notifier lỗi (không mong đợi) không ném ra bên gọi', async () => {
    const ch = await makeChannel();
    disconnected.mockRejectedValueOnce(new Error('boom'));
    await expect(
      markChannelCredentialsInvalid(
        db,
        { systemErrors, logger: silent },
        {
          channelAccountId: ch.id,
          error: 'Token hỏng',
        },
      ),
    ).resolves.toBeUndefined();
    expect((await channelOf(ch.id)).status).toBe('expired');
  });
});

describe('đồng bộ Messenger', () => {
  it('token hỏng ⇒ expired + báo lỗi', async () => {
    const ch = await makeChannel();
    graphMode = 'token';
    await expect(syncMessengerAccount(db, makeDeps(), ch.id, { mode: 'incremental' })).rejects.toBeInstanceOf(
      PermanentSendError,
    );
    expect((await channelOf(ch.id)).status).toBe('expired');
    expect(disconnected).toHaveBeenCalledTimes(1);
    expect(disconnected.mock.calls[0]![2]).toMatchObject({
      channelAccountId: ch.id,
      channelName: ch.displayName,
    });
  });

  it('thiếu quyền đọc hội thoại (lỗi vĩnh viễn không do token) ⇒ vẫn connected nhưng báo lỗi', async () => {
    const ch = await makeChannel();
    graphMode = 'forbidden';
    await expect(syncMessengerAccount(db, makeDeps(), ch.id, { mode: 'incremental' })).rejects.toBeInstanceOf(
      PermanentSendError,
    );
    expect((await channelOf(ch.id)).status).toBe('connected');
    expect(disconnected).toHaveBeenCalledTimes(1);
    expect(disconnected.mock.calls[0]![2]).toEqual({
      channelAccountId: ch.id,
      channelName: ch.displayName,
      channelType: 'messenger',
      error: expect.stringContaining('chưa có quyền đọc hội thoại'),
    });
    expect(reconnected).not.toHaveBeenCalled();
  });

  it('giới hạn tần suất (lỗi tạm thời): chỉ log, không báo', async () => {
    const ch = await makeChannel();
    graphMode = 'rate';
    await expect(syncMessengerAccount(db, makeDeps(), ch.id, { mode: 'incremental' })).rejects.toThrow();
    expect(disconnected).not.toHaveBeenCalled();
    expect(reconnected).not.toHaveBeenCalled();
  });

  it('đồng bộ thành công ⇒ báo kênh hoạt động (kết thúc đợt nếu có)', async () => {
    const ch = await makeChannel();
    await syncMessengerAccount(db, makeDeps(), ch.id, { mode: 'incremental' });
    expect(reconnected).toHaveBeenCalledTimes(1);
    expect(reconnected.mock.calls[0]![1]).toBe(systemErrors);
    expect(reconnected.mock.calls[0]![2]).toEqual({ channelAccountId: ch.id, channelName: ch.displayName });
  });

  it('kênh đã ngắt kết nối: không gọi Graph, không báo gì', async () => {
    const ch = await makeChannel();
    await db.update(channelAccounts).set({ status: 'disconnected' }).where(eq(channelAccounts.id, ch.id));
    await syncMessengerAccount(db, makeDeps(), ch.id, { mode: 'incremental' });
    expect(disconnected).not.toHaveBeenCalled();
    expect(reconnected).not.toHaveBeenCalled();
  });
});

describe('trang admin Kênh', () => {
  const graph: MessengerGraphApi = {
    getPage: async () => ({ id: 'page-reconnect', name: 'Dezon Nội Thất' }),
    subscribeApp: async () => {},
    unsubscribeApp: async () => {},
  };

  it('kết nối lại Fanpage: core chỉ đưa kênh về connected, không tự báo (API afterConnect báo một chỗ)', async () => {
    const first = await connectMessengerPage(
      db,
      { graph, cipher, actorUserId: adminId },
      { pageAccessToken: 'tok-1' },
    );
    await db
      .update(channelAccounts)
      .set({ status: 'expired', lastError: 'token hết hạn' })
      .where(eq(channelAccounts.id, first.id));

    const again = await connectMessengerPage(
      db,
      { graph, cipher, actorUserId: adminId },
      { pageAccessToken: 'tok-2' },
    );
    expect(again.id).toBe(first.id);
    expect(again.status).toBe('connected');
    expect(again.lastError).toBeNull();
    expect(reconnected).not.toHaveBeenCalled();
  });

  it('nhân viên tự ngắt kết nối: không báo lỗi; xóa kênh ⇒ xóa im lặng đợt lỗi của kênh', async () => {
    const ch = await makeChannel();
    const key = systemErrorKey({ kind: 'channel', channelAccountId: ch.id });
    await db.insert(appSettings).values({ key, value: { kind: 'channel', episodeId: 'x' } });

    await disconnectChannel(db, { graph, cipher, actorUserId: adminId }, ch.id);
    expect(disconnected).not.toHaveBeenCalled();
    expect(reconnected).not.toHaveBeenCalled();
    // Ngắt kết nối giữ đợt (kết nối lại vẫn có thẻ "đã kết nối lại").
    expect(await db.select().from(appSettings).where(eq(appSettings.key, key))).toHaveLength(1);

    await deleteChannel(db, { storage: null, actorUserId: adminId }, ch.id, { confirmName: ch.displayName });
    expect(await db.select().from(appSettings).where(eq(appSettings.key, key))).toHaveLength(0);
    expect(reconnected).not.toHaveBeenCalled();
  });

  it('clearChannelErrorEpisode chỉ xóa dòng của đúng kênh', async () => {
    const a = await makeChannel();
    const b = await makeChannel();
    const keyA = systemErrorKey({ kind: 'channel', channelAccountId: a.id });
    const keyB = systemErrorKey({ kind: 'channel', channelAccountId: b.id });
    await db.insert(appSettings).values([
      { key: keyA, value: {} },
      { key: keyB, value: {} },
    ]);
    await clearChannelErrorEpisode(db, a.id);
    const keys = (await db.select({ key: appSettings.key }).from(appSettings)).map((r) => r.key);
    expect(keys).not.toContain(keyA);
    expect(keys).toContain(keyB);
  });
});
