// "Nhóm Lark theo chatbot": CRUD nhóm + chọn nơi gửi (getLarkTargets) + mọi chỗ gửi Lark của worker (chuyển người,
// nhắc lại, từ khóa báo nhân viên) + chặn thẻ tự động khi AI tạm ngừng + báo NHÓM NHẬN LỖI khi webhook nghiệp vụ hỏng.
// Postgres thật (Testcontainers), Redis/scheduler/LLM/Lark giả.
import {
  appSettings,
  auditLogs,
  chatbots,
  handoffs,
  larkGroupChatbots,
  larkGroups,
  type ChannelAccount,
  type Chatbot,
} from '@dezon/db';
import { LARK_GLOBAL_GROUP_LABEL, LARK_GROUP_LIMITS, SYSTEM_ERROR_TITLES } from '@dezon/shared';
import { eq, like, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { LarkNotifyError } from '../src/ai/errors';
import {
  conversationChatbotId,
  createLarkGroup,
  deleteLarkGroup,
  getLarkGroupConfig,
  getLarkTargets,
  LARK_GROUP_LIMIT_REACHED,
  LARK_GROUP_UNKNOWN_CHATBOT,
  listLarkGroups,
  notifyConversationLark,
  updateLarkGroup,
} from '../src/ai/lark-groups';
import { buildHandoffLarkCard } from '../src/ai/lark';
import { escalateConversation, processHandoffReminderJob } from '../src/ai/runtime';
import { notifyStaffKeyword } from '../src/ai/notify-staff';
import { deleteChatbot } from '../src/ai/service';
import { putLarkErrorSettings, putLarkSettings } from '../src/ai/settings';
import type { CredentialsCipher } from '../src/channels/service';
import { reportLarkWebhookFailure, reportLarkWebhookOk } from '../src/system-errors/adapters';
import { LEGACY_AI_OUTAGE_LARK_KEY_PREFIX, systemErrorKey } from '../src/system-errors/keys';
import { SYSTEM_ERROR_FLAP_WINDOW_MS } from '../src/system-errors/notifier';
import { InboxNotFoundError, InboxValidationError } from '../src/inbox/errors';
import { createAiKit, LARK_URL, silentLogger, type AiTestKit } from './helpers/ai-fakes';
import { createChannel, createConversation, makeCtx, startTestDb, type TestDb } from './inbox-fixtures';

// Theo dõi lời gọi báo lỗi webhook nhưng vẫn chạy hàm thật (notifier của nhóm nhận lỗi).
vi.mock('../src/system-errors/adapters', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/system-errors/adapters')>();
  return {
    ...actual,
    reportLarkWebhookFailure: vi.fn(actual.reportLarkWebhookFailure),
    reportLarkWebhookOk: vi.fn(actual.reportLarkWebhookOk),
  };
});
const failureSpy = vi.mocked(reportLarkWebhookFailure);
const okSpy = vi.mocked(reportLarkWebhookOk);

let t: TestDb;
let channel: ChannelAccount;
let kit: AiTestKit;
const ctx = makeCtx();

/** Cipher giả có tiền tố (để thấy secret không lưu dạng rõ); chuỗi không có tiền tố ⇒ giải mã lỗi. */
const cipher: CredentialsCipher = {
  encryptJson: (v) => `fake:${Buffer.from(JSON.stringify(v)).toString('base64')}`,
  decryptJson: <T>(p: string) => {
    if (!p.startsWith('fake:')) throw new Error('sai khóa');
    return JSON.parse(Buffer.from(p.slice(5), 'base64').toString()) as T;
  },
};

const HOOK_A = 'https://open.larksuite.com/open-apis/bot/v2/hook/nhom-a';
const HOOK_B = 'https://open.larksuite.com/open-apis/bot/v2/hook/nhom-b';
const HOOK_C = 'https://open.larksuite.com/open-apis/bot/v2/hook/nhom-c';

async function createBot(
  name?: string,
  values: Partial<typeof chatbots.$inferInsert> = {},
): Promise<Chatbot> {
  const [bot] = await t.db
    .insert(chatbots)
    .values({ name: name ?? `Bot ${Math.random().toString(36).slice(2, 8)}`, ...values })
    .returning();
  return bot!;
}

async function clearGroups() {
  await t.db.delete(larkGroups);
}

beforeAll(async () => {
  t = await startTestDb();
  channel = await createChannel(t.db, { displayName: 'Fanpage Nội Thất' });
});

afterAll(async () => {
  await t?.stop();
});

beforeEach(async () => {
  kit = createAiKit(ctx);
  kit.deps.cipher = cipher;
  await clearGroups();
  await t.db.delete(appSettings);
  failureSpy.mockClear();
  okSpy.mockClear();
});

describe('CRUD nhóm Lark', () => {
  it('tạo / liệt kê (theo tên) / sửa / xóa; secret mã hóa, không bao giờ trả ra; audit không có secret', async () => {
    const botB = await createBot('Bot Bình');
    const botA = await createBot('Bot An');
    const g = await createLarkGroup(
      t.db,
      t.admin.id,
      {
        name: '  Nhóm thợ  ',
        webhookUrl: HOOK_A,
        secret: ' bi-mat-nhom ',
        chatbotIds: [botB.id, botA.id, botB.id],
      },
      cipher,
    );
    expect(g).toMatchObject({
      name: 'Nhóm thợ',
      webhookUrl: HOOK_A,
      hasSecret: true,
      chatbotIds: [botA.id, botB.id],
    });
    expect(JSON.stringify(g)).not.toContain('bi-mat');
    const [row] = await t.db.select().from(larkGroups).where(eq(larkGroups.id, g.id));
    expect(row!.secretEnc).toMatch(/^fake:/);
    expect(row!.secretEnc).not.toContain('bi-mat');
    expect(await getLarkGroupConfig(t.db, cipher, g.id)).toEqual({
      webhookUrl: HOOK_A,
      secret: 'bi-mat-nhom',
    });

    const g2 = await createLarkGroup(t.db, t.admin.id, { name: 'An toàn', webhookUrl: HOOK_B }, cipher);
    expect(g2).toMatchObject({ hasSecret: false, chatbotIds: [] });
    expect((await listLarkGroups(t.db)).map((x) => x.name)).toEqual(['An toàn', 'Nhóm thợ']);

    // secret bỏ qua ⇒ giữ; chatbotIds ⇒ thay toàn bộ.
    const u1 = await updateLarkGroup(
      t.db,
      t.admin.id,
      g.id,
      { name: 'Nhóm thợ 2', chatbotIds: [botA.id] },
      cipher,
    );
    expect(u1).toMatchObject({
      name: 'Nhóm thợ 2',
      webhookUrl: HOOK_A,
      hasSecret: true,
      chatbotIds: [botA.id],
    });
    // không có chatbotIds ⇒ giữ danh sách bot.
    const u2 = await updateLarkGroup(t.db, t.admin.id, g.id, { webhookUrl: HOOK_C, secret: 'moi' }, cipher);
    expect(u2).toMatchObject({ webhookUrl: HOOK_C, hasSecret: true, chatbotIds: [botA.id] });
    expect((await getLarkGroupConfig(t.db, cipher, g.id)).secret).toBe('moi');
    // '' ⇒ xóa secret; [] ⇒ gỡ hết bot.
    const u3 = await updateLarkGroup(t.db, t.admin.id, g.id, { secret: '', chatbotIds: [] }, cipher);
    expect(u3).toMatchObject({ hasSecret: false, chatbotIds: [] });
    expect(await getLarkGroupConfig(t.db, cipher, g.id)).toEqual({ webhookUrl: HOOK_C, secret: null });
    const u4 = await updateLarkGroup(t.db, t.admin.id, g.id, { secret: 'lai' }, cipher);
    expect((await updateLarkGroup(t.db, t.admin.id, g.id, { secret: null }, cipher)).hasSecret).toBe(false);
    expect(u4.hasSecret).toBe(true);

    await deleteLarkGroup(t.db, t.admin.id, g.id);
    expect((await listLarkGroups(t.db)).map((x) => x.id)).toEqual([g2.id]);
    expect(
      await t.db.select().from(larkGroupChatbots).where(eq(larkGroupChatbots.larkGroupId, g.id)),
    ).toEqual([]);

    const audits = await t.db.select().from(auditLogs).where(like(auditLogs.action, 'settings.lark_group.%'));
    expect(audits.map((a) => a.action).sort()).toEqual([
      'settings.lark_group.create',
      'settings.lark_group.create',
      'settings.lark_group.delete',
      'settings.lark_group.update',
      'settings.lark_group.update',
      'settings.lark_group.update',
      'settings.lark_group.update',
      'settings.lark_group.update',
    ]);
    const auditText = JSON.stringify(audits.map((a) => a.data));
    expect(auditText).not.toContain('bi-mat');
    expect(auditText).not.toContain('moi');
    expect(auditText).not.toContain('nhom-a');
    expect(audits.map((a) => a.data)).toContainEqual(
      expect.objectContaining({ fields: ['name', 'chatbotIds'], hasSecret: true, chatbotIds: [botA.id] }),
    );
  });

  it('không có nhóm ⇒ 404; chatbot không tồn tại ⇒ 400; quá số nhóm ⇒ 400', async () => {
    const missing = '7f1c2a9e-3b4d-4c5e-8f60-112233445566';
    await expect(updateLarkGroup(t.db, t.admin.id, missing, { name: 'X' }, cipher)).rejects.toBeInstanceOf(
      InboxNotFoundError,
    );
    await expect(deleteLarkGroup(t.db, t.admin.id, missing)).rejects.toBeInstanceOf(InboxNotFoundError);
    await expect(getLarkGroupConfig(t.db, cipher, missing)).rejects.toBeInstanceOf(InboxNotFoundError);

    await expect(
      createLarkGroup(t.db, t.admin.id, { name: 'X', webhookUrl: HOOK_A, chatbotIds: [missing] }, cipher),
    ).rejects.toThrow(new InboxValidationError(LARK_GROUP_UNKNOWN_CHATBOT));
    expect(await listLarkGroups(t.db)).toEqual([]);
    const g = await createLarkGroup(t.db, t.admin.id, { name: 'X', webhookUrl: HOOK_A }, cipher);
    await expect(updateLarkGroup(t.db, t.admin.id, g.id, { chatbotIds: [missing] }, cipher)).rejects.toThrow(
      LARK_GROUP_UNKNOWN_CHATBOT,
    );
    // Dữ liệu sai (qua thẳng core) ⇒ InboxValidationError.
    await expect(
      createLarkGroup(t.db, t.admin.id, { name: ' ', webhookUrl: 'http://x.test' }, cipher),
    ).rejects.toBeInstanceOf(InboxValidationError);

    await t.db.insert(larkGroups).values(
      Array.from({ length: LARK_GROUP_LIMITS.maxGroups - 1 }, (_, i) => ({
        name: `G${i}`,
        webhookUrl: HOOK_B,
      })),
    );
    await expect(
      createLarkGroup(t.db, t.admin.id, { name: 'Thừa', webhookUrl: HOOK_C }, cipher),
    ).rejects.toThrow(LARK_GROUP_LIMIT_REACHED);
  });

  it('xóa chatbot ⇒ tự gỡ khỏi nhóm (cascade); secret hỏng ⇒ Gửi thử báo 400', async () => {
    const bot = await createBot();
    const keep = await createBot();
    const g = await createLarkGroup(
      t.db,
      t.admin.id,
      { name: 'Nhóm', webhookUrl: HOOK_A, chatbotIds: [bot.id, keep.id] },
      cipher,
    );
    await deleteChatbot(t.db, t.admin.id, bot.id);
    expect((await listLarkGroups(t.db))[0]!.chatbotIds).toEqual([keep.id]);
    expect(await t.db.select().from(larkGroups).where(eq(larkGroups.id, g.id))).toHaveLength(1);

    await t.db.update(larkGroups).set({ secretEnc: 'hong:abc' }).where(eq(larkGroups.id, g.id));
    await expect(getLarkGroupConfig(t.db, cipher, g.id)).rejects.toBeInstanceOf(InboxValidationError);
  });

  it('bot bị xóa đúng lúc đang lưu nhóm ⇒ 400 LARK_GROUP_UNKNOWN_CHATBOT (không vỡ FK ⇒ 500)', async () => {
    const existing = await createLarkGroup(t.db, t.admin.id, { name: 'Có sẵn', webhookUrl: HOOK_A }, cipher);
    const saves: ((botId: string) => Promise<unknown>)[] = [
      (botId) =>
        createLarkGroup(t.db, t.admin.id, { name: 'Mới', webhookUrl: HOOK_B, chatbotIds: [botId] }, cipher),
      (botId) => updateLarkGroup(t.db, t.admin.id, existing.id, { chatbotIds: [botId] }, cipher),
    ];
    for (const save of saves) {
      const bot = await createBot();
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let markDeleted!: () => void;
      const deleted = new Promise<void>((r) => (markDeleted = r));
      // Admin B: xóa bot nhưng chưa commit.
      const deleting = t.db.transaction(async (tx) => {
        await tx.delete(chatbots).where(eq(chatbots.id, bot.id));
        markDeleted();
        await gate;
      });
      await deleted;
      // Admin A: lưu nhóm có bot đó — phải chờ khóa dòng của B.
      const saving = save(bot.id).then(
        () => null,
        (e: unknown) => e,
      );
      for (let i = 0; i < 100; i++) {
        const res = await t.db.execute<{ n: number }>(
          sql`select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database()`,
        );
        if ((res.rows[0]?.n ?? 0) > 0) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      release();
      await deleting;
      const err = await saving;
      expect(err).toBeInstanceOf(InboxValidationError);
      expect((err as Error).message).toBe(LARK_GROUP_UNKNOWN_CHATBOT);
    }
    expect((await listLarkGroups(t.db)).map((g) => [g.name, g.chatbotIds])).toEqual([['Có sẵn', []]]);
  });
});

describe('getLarkTargets', () => {
  const ENV = { webhookUrl: LARK_URL, secret: null };

  it('bot trong nhóm ⇒ chỉ các nhóm đó; bot không trong nhóm / không có bot ⇒ nhóm chung; không có nhóm chung ⇒ []', async () => {
    const inGroups = await createBot();
    const free = await createBot();
    const a = await createLarkGroup(
      t.db,
      t.admin.id,
      { name: 'A', webhookUrl: HOOK_A, secret: 'sa', chatbotIds: [inGroups.id] },
      cipher,
    );
    const b = await createLarkGroup(
      t.db,
      t.admin.id,
      { name: 'B', webhookUrl: HOOK_B, chatbotIds: [inGroups.id] },
      cipher,
    );
    await createLarkGroup(t.db, t.admin.id, { name: 'C', webhookUrl: HOOK_C }, cipher);

    expect(await getLarkTargets(t.db, cipher, { chatbotId: inGroups.id }, ENV)).toEqual([
      { larkGroupId: a.id, name: 'A', webhookUrl: HOOK_A, secret: 'sa' },
      { larkGroupId: b.id, name: 'B', webhookUrl: HOOK_B, secret: null },
    ]);
    expect(await getLarkTargets(t.db, cipher, { chatbotId: free.id }, ENV)).toEqual([
      { larkGroupId: null, name: null, ...ENV },
    ]);
    expect(await getLarkTargets(t.db, cipher, { chatbotId: null }, ENV)).toEqual([
      { larkGroupId: null, name: null, ...ENV },
    ]);
    expect(await getLarkTargets(t.db, cipher, { chatbotId: free.id })).toEqual([]);
    // Bot trong nhóm KHÔNG cần nhóm chung.
    expect(await getLarkTargets(t.db, cipher, { chatbotId: inGroups.id })).toHaveLength(2);
  });

  it('hai nhóm cùng webhook ⇒ một nơi; nhóm secret hỏng ⇒ bỏ qua (log), không rơi về nhóm chung', async () => {
    const bot = await createBot();
    const a = await createLarkGroup(
      t.db,
      t.admin.id,
      { name: 'A', webhookUrl: HOOK_A, chatbotIds: [bot.id] },
      cipher,
    );
    await createLarkGroup(t.db, t.admin.id, { name: 'A2', webhookUrl: HOOK_A, chatbotIds: [bot.id] }, cipher);
    const broken = await createLarkGroup(
      t.db,
      t.admin.id,
      { name: 'Z', webhookUrl: HOOK_B, secret: 'x', chatbotIds: [bot.id] },
      cipher,
    );
    await t.db.update(larkGroups).set({ secretEnc: 'hong' }).where(eq(larkGroups.id, broken.id));
    const warns: unknown[] = [];
    const logger = { warn: (obj: object) => void warns.push(obj) };
    expect(await getLarkTargets(t.db, cipher, { chatbotId: bot.id }, ENV, logger)).toEqual([
      { larkGroupId: a.id, name: 'A', webhookUrl: HOOK_A, secret: null },
    ]);
    expect(warns).toEqual([{ larkGroupId: broken.id, chatbotId: bot.id }]);

    await t.db.update(larkGroups).set({ webhookUrl: HOOK_C }).where(eq(larkGroups.id, a.id));
    await t.db.delete(larkGroups).where(eq(larkGroups.webhookUrl, HOOK_A));
    expect(await getLarkTargets(t.db, cipher, { chatbotId: bot.id }, ENV, logger)).toEqual([
      { larkGroupId: a.id, name: 'A', webhookUrl: HOOK_C, secret: null },
    ]);
  });

  it('notifyConversationLark: đọc bot từ hội thoại; một nhóm lỗi không chặn nhóm khác', async () => {
    const bot = await createBot();
    await createLarkGroup(t.db, t.admin.id, { name: 'A', webhookUrl: HOOK_A, chatbotIds: [bot.id] }, cipher);
    await createLarkGroup(t.db, t.admin.id, { name: 'B', webhookUrl: HOOK_B, chatbotIds: [bot.id] }, cipher);
    const conv = await createConversation(t.db, { channel, contactName: 'Chị Mai', chatbotId: bot.id });
    expect(await conversationChatbotId(t.db, conv.id)).toBe(bot.id);

    const calls: string[] = [];
    const fetchFn = (async (input: string | URL | Request) => {
      calls.push(String(input));
      const ok = String(input) !== HOOK_A;
      return new Response(JSON.stringify(ok ? { code: 0 } : { code: 9499, msg: 'sai' }), { status: 200 });
    }) as typeof fetch;
    const card = buildHandoffLarkCard({
      contactName: 'Chị Mai',
      channelName: 'Fanpage',
      reasonLabel: 'Khác',
      summary: 'Thử',
      conversationUrl: 'https://inbox.test/inbox/x',
    });
    expect(
      await notifyConversationLark(t.db, cipher, { conversationId: conv.id }, card, {
        fetch: fetchFn,
        fallback: { webhookUrl: LARK_URL },
        logger: silentLogger,
      }),
    ).toEqual({ sent: 1, targets: 2, suppressed: 0 });
    expect(calls.sort()).toEqual([HOOK_A, HOOK_B]);
  });
});

describe('các chỗ gửi Lark của worker', () => {
  it('chuyển người + nhắc lại + từ khóa báo nhân viên ⇒ gửi webhook của nhóm (không gửi nhóm chung)', async () => {
    const bot = await createBot(undefined, { handoffReminderMin: 5, notifyKeywords: ['gọi lại'] });
    await createLarkGroup(
      t.db,
      t.admin.id,
      { name: 'Nhóm riêng', webhookUrl: HOOK_A, chatbotIds: [bot.id] },
      kit.deps.cipher,
    );
    const conv = await createConversation(t.db, {
      channel,
      contactName: 'Chị Mai',
      chatbotId: bot.id,
      aiMode: 'auto',
      lastCustomerMessageAt: new Date(),
    });

    const res = await escalateConversation(t.db, kit.deps, conv.id, {
      reasonCode: 'other',
      summary: 'Khách cần báo giá',
      createdBy: 'ai',
    });
    expect(res.created).toBe(true);
    expect(kit.lark.calls.map((c) => c.url)).toEqual([HOOK_A]);

    const [h] = await t.db.select().from(handoffs).where(eq(handoffs.conversationId, conv.id));
    expect(
      await processHandoffReminderJob(t.db, kit.deps, { conversationId: conv.id, handoffId: h!.id }),
    ).toBe(true);
    expect(kit.lark.calls.map((c) => c.url)).toEqual([HOOK_A, HOOK_A]);

    const conv2 = await createConversation(t.db, {
      channel,
      contactName: 'Anh Nam',
      chatbotId: bot.id,
      aiMode: 'auto',
      lastCustomerMessageAt: new Date(),
    });
    expect(await notifyStaffKeyword(t.db, kit.deps, conv2.id, { keyword: 'gọi lại' })).toBe(true);
    expect(kit.lark.calls.map((c) => c.url)).toEqual([HOOK_A, HOOK_A, HOOK_A]);
  });

  it('bot không thuộc nhóm nào ⇒ vẫn gửi nhóm chung như trước', async () => {
    const bot = await createBot();
    const other = await createBot();
    await createLarkGroup(
      t.db,
      t.admin.id,
      { name: 'Khác', webhookUrl: HOOK_A, chatbotIds: [other.id] },
      cipher,
    );
    const conv = await createConversation(t.db, {
      channel,
      contactName: 'Chị Lan',
      chatbotId: bot.id,
      aiMode: 'auto',
      lastCustomerMessageAt: new Date(),
    });
    await escalateConversation(t.db, kit.deps, conv.id, {
      reasonCode: 'other',
      summary: 'x',
      createdBy: 'ai',
    });
    expect(kit.lark.calls.map((c) => c.url)).toEqual([LARK_URL]);
  });
});

describe('notifyConversationLark — AI tạm ngừng / nhóm nhận lỗi', () => {
  const ERR_HOOK = 'https://open.larksuite.com/open-apis/bot/v2/hook/nhom-loi';
  const APP_URL = 'https://inbox.test';
  const card = buildHandoffLarkCard({
    contactName: 'Chị Mai',
    channelName: 'Fanpage',
    reasonLabel: 'Khác',
    summary: 'Thử',
    conversationUrl: 'https://inbox.test/inbox/x',
  });

  /** fetch giả: webhook trong `failing` ⇒ Lark 19001 (token webhook hết hạn); còn lại ⇒ code 0. */
  function larkFetch(failing: Set<string>) {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const fn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
      const body = failing.has(url)
        ? { code: 19001, msg: 'param invalid: incoming webhook access token invalid' }
        : { code: 0 };
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch;
    return { fn, calls };
  }

  async function twoGroupConversation() {
    const bot = await createBot();
    const a = await createLarkGroup(
      t.db,
      t.admin.id,
      { name: 'A', webhookUrl: HOOK_A, chatbotIds: [bot.id] },
      cipher,
    );
    const b = await createLarkGroup(
      t.db,
      t.admin.id,
      { name: 'B', webhookUrl: HOOK_B, chatbotIds: [bot.id] },
      cipher,
    );
    const conv = await createConversation(t.db, { channel, contactName: 'Chị Mai', chatbotId: bot.id });
    return { a, b, conv };
  }

  it('AI tạm ngừng (đợt mới hoặc dòng cũ ai_outage_lark:*) ⇒ thẻ TỰ ĐỘNG bị bỏ ở MỌI nhóm; thẻ nhân viên vẫn gửi', async () => {
    const { conv } = await twoGroupConversation();
    const lark = larkFetch(new Set());
    const infos: object[] = [];
    const logger = { warn: () => undefined, info: (obj: object) => void infos.push(obj) };
    const send = (automatic: boolean) =>
      notifyConversationLark(t.db, cipher, { conversationId: conv.id }, card, {
        fetch: lark.fn,
        logger,
        automatic,
        appUrl: APP_URL,
      });

    // Chưa có đợt ⇒ gửi bình thường.
    expect(await send(true)).toEqual({ sent: 2, targets: 2, suppressed: 0 });

    for (const key of [systemErrorKey({ kind: 'ai_outage' }), `${LEGACY_AI_OUTAGE_LARK_KEY_PREFIX}abc123`]) {
      await t.db.insert(appSettings).values({ key, value: { since: new Date().toISOString() } });
      lark.calls.length = 0;
      infos.length = 0;
      expect(await send(true)).toEqual({ sent: 0, targets: 0, suppressed: 2 });
      expect(lark.calls).toEqual([]);
      expect(infos).toHaveLength(2);
      expect(infos[0]).toMatchObject({ conversationId: conv.id, reason: 'ai_outage' });
      // Thẻ do nhân viên bấm (API) ⇒ không bị chặn.
      expect(await send(false)).toEqual({ sent: 2, targets: 2, suppressed: 0 });
      expect(lark.calls.map((c) => c.url).sort()).toEqual([HOOK_A, HOOK_B]);
      await t.db.delete(appSettings).where(eq(appSettings.key, key));
    }
    // Hết đợt ⇒ gửi lại bình thường.
    expect(await send(true)).toEqual({ sent: 2, targets: 2, suppressed: 0 });
  });

  it('nhóm nghiệp vụ hỏng (LarkNotifyError) ⇒ reportLarkWebhookFailure theo nhóm; gửi được ⇒ reportLarkWebhookOk', async () => {
    const { a, b, conv } = await twoGroupConversation();
    const lark = larkFetch(new Set([HOOK_A]));
    const now = () => new Date('2026-12-10T03:00:00Z');
    const res = await notifyConversationLark(t.db, cipher, { conversationId: conv.id }, card, {
      fetch: lark.fn,
      now,
      logger: silentLogger,
      appUrl: APP_URL,
    });
    expect(res).toEqual({ sent: 1, targets: 2, suppressed: 0 });
    expect(failureSpy).toHaveBeenCalledTimes(1);
    const [, deps, input] = failureSpy.mock.calls[0]!;
    expect(input).toMatchObject({ larkGroupId: a.id, groupName: 'A' });
    expect(input.error).toBeInstanceOf(LarkNotifyError);
    expect((input.error as Error).message).toContain('19001');
    expect(deps).toMatchObject({ cipher, appUrl: APP_URL, fetch: lark.fn, now });
    expect(okSpy).toHaveBeenCalledTimes(1);
    expect(okSpy.mock.calls[0]![2]).toEqual({ larkGroupId: b.id, groupName: 'B' });
  });

  it('nhóm chung hỏng ⇒ groupName "Nhóm chung", larkGroupId null; không có appUrl ⇒ chỉ log (không báo)', async () => {
    const bot = await createBot();
    const conv = await createConversation(t.db, { channel, contactName: 'Chị Lan', chatbotId: bot.id });
    const lark = larkFetch(new Set([LARK_URL]));
    const opts = { fetch: lark.fn, fallback: { webhookUrl: LARK_URL }, logger: silentLogger };
    expect(await notifyConversationLark(t.db, cipher, { conversationId: conv.id }, card, opts)).toEqual({
      sent: 0,
      targets: 1,
      suppressed: 0,
    });
    expect(failureSpy).not.toHaveBeenCalled();
    expect(okSpy).not.toHaveBeenCalled();

    await notifyConversationLark(t.db, cipher, { conversationId: conv.id }, card, {
      ...opts,
      appUrl: APP_URL,
    });
    expect(failureSpy).toHaveBeenCalledTimes(1);
    expect(failureSpy.mock.calls[0]![2]).toMatchObject({
      larkGroupId: null,
      groupName: LARK_GLOBAL_GROUP_LABEL,
    });
  });

  it('báo lỗi hỏng (ném) ⇒ lượt gửi vẫn trả kết quả bình thường', async () => {
    const { conv } = await twoGroupConversation();
    const lark = larkFetch(new Set([HOOK_A]));
    failureSpy.mockRejectedValueOnce(new Error('DB hỏng'));
    okSpy.mockRejectedValueOnce(new Error('DB hỏng'));
    expect(
      await notifyConversationLark(t.db, cipher, { conversationId: conv.id }, card, {
        fetch: lark.fn,
        logger: silentLogger,
        appUrl: APP_URL,
      }),
    ).toEqual({ sent: 1, targets: 2, suppressed: 0 });
  });

  it('đầu-cuối: thẻ lỗi CHỈ tới nhóm nhận lỗi (một thẻ trong 24 giờ), gửi lại được ⇒ thẻ "đã gửi lại được"; nhóm lỗi hỏng ⇒ không đệ quy', async () => {
    const { conv } = await twoGroupConversation();
    // Nhóm chung nghiệp vụ cũng cấu hình — KHÔNG được nhận thẻ lỗi.
    await putLarkSettings(t.db, t.admin.id, { webhookUrl: LARK_URL }, cipher);
    await putLarkErrorSettings(t.db, t.admin.id, { webhookUrl: ERR_HOOK }, cipher);
    const failing = new Set([HOOK_A]);
    const lark = larkFetch(failing);
    const send = (now?: () => Date) =>
      notifyConversationLark(t.db, cipher, { conversationId: conv.id }, card, {
        fetch: lark.fn,
        logger: silentLogger,
        appUrl: APP_URL,
        ...(now ? { now } : {}),
      });
    const titles = (url: string) =>
      lark.calls
        .filter((c) => c.url === url)
        .map((c) => (c.body.card as { header: { title: { content: string } } }).header.title.content);

    await send();
    await send();
    expect(titles(ERR_HOOK)).toEqual([SYSTEM_ERROR_TITLES.lark_webhook.started]);
    // Thẻ lỗi không lộ webhook của nhóm nghiệp vụ.
    expect(JSON.stringify(lark.calls.find((c) => c.url === ERR_HOOK)!.body)).not.toContain('nhom-a');
    expect(lark.calls.filter((c) => c.url === LARK_URL)).toEqual([]);
    expect(lark.calls.filter((c) => c.url === HOOK_B)).toHaveLength(2);

    failing.delete(HOOK_A);
    await send();
    expect(titles(ERR_HOOK)).toEqual([
      SYSTEM_ERROR_TITLES.lark_webhook.started,
      SYSTEM_ERROR_TITLES.lark_webhook.resolved,
    ]);

    // Nhóm nhận lỗi cũng hỏng ⇒ chỉ log: không gửi thêm vào nhóm nghiệp vụ nào, không lặp. Lỗi lại SAU cửa sổ chống
    // chập chờn (vừa hết lỗi mà lỗi lại ngay ⇒ notifier hoãn thẻ, không gửi gì) ⇒ đợt mới thử gửi đúng một lần tới nhóm lỗi.
    failing.add(HOOK_A);
    failing.add(ERR_HOOK);
    lark.calls.length = 0;
    const later = new Date(Date.now() + SYSTEM_ERROR_FLAP_WINDOW_MS.lark_webhook + 60_000);
    expect(await send(() => later)).toEqual({ sent: 1, targets: 2, suppressed: 0 });
    expect(lark.calls.map((c) => c.url).sort()).toEqual([HOOK_A, HOOK_B, ERR_HOOK].sort());
  });
});
