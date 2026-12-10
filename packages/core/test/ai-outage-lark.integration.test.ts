// "AI tạm ngừng" là MỘT đợt cho cả hệ thống: lượt lỗi phía AI (402 hết tiền…) ⇒ NHÓM NHẬN LỖI (Quản trị → Cài đặt → Lark
// → "Nhóm nhận thông báo lỗi") nhận đúng một thẻ "AI tạm ngừng", KHÔNG nhóm nghiệp vụ nào nhận; trong lúc đợt còn, mọi
// thông báo Lark tự động tới MỌI nhóm nghiệp vụ bị chặn; AI hoạt động lại (job tự trả lại) ⇒ một thẻ "AI hoạt động lại"
// tới nhóm nhận lỗi. Dòng cũ `ai_outage_lark:*` (trước khi có nhóm nhận lỗi) vẫn tính là đợt và được xóa khi AI chạy lại.
// Postgres thật (Testcontainers), LLM/Redis/Lark giả.
import { SYSTEM_ERROR_TITLES } from '@dezon/shared';
import {
  appSettings,
  chatbots,
  createDb,
  handoffs,
  larkGroups,
  type ChannelAccount,
  type Chatbot,
  type Conversation,
} from '@dezon/db';
import { asc, eq, isNull, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AI_OUTAGE_LARK_MIN_MS } from '../src/ai/ai-outage-claims';
import { notifyAiOutageLark } from '../src/ai/ai-outage-lark';
import { resumeAiOutageHandoffs } from '../src/ai/auto-resume';
import { createLarkGroup, notifyConversationLark } from '../src/ai/lark-groups';
import { buildHandoffActionLarkCard, LARK_AI_OUTAGE_NOTE } from '../src/ai/lark';
import { LlmError } from '../src/ai/llm';
import { notifyStaffKeyword } from '../src/ai/notify-staff';
import { escalateConversation, processAiReplyJob, processHandoffReminderJob } from '../src/ai/runtime';
import { putAiSettings, putLarkErrorSettings, SETTING_KEYS } from '../src/ai/settings';
import type { PipelineLogger } from '../src/pipeline/types';
import {
  LEGACY_AI_OUTAGE_LARK_KEY_PREFIX,
  SYSTEM_ERROR_KEY_PREFIX,
  systemErrorKey,
} from '../src/system-errors/keys';
import { getSystemErrorEpisode, isAiOutageActive } from '../src/system-errors/state';
import { createAiKit, type AiTestKit } from './helpers/ai-fakes';
import {
  addMessage,
  createChannel,
  createConversation,
  makeCtx,
  startTestDb,
  type TestDb,
} from './inbox-fixtures';

let t: TestDb;
let channel: ChannelAccount;
let kit: AiTestKit;
/** Đồng hồ của ctx (tua để qua AI_OUTAGE_LARK_MIN_MS). */
let clock = Date.now();
const ctx = makeCtx({ now: () => new Date(clock) });
let infos: { obj: Record<string, unknown>; msg: string }[] = [];
let warns: { obj: Record<string, unknown>; msg: string }[] = [];

const HOOK_A = 'https://open.larksuite.com/open-apis/bot/v2/hook/nhom-a';
const HOOK_B = 'https://open.larksuite.com/open-apis/bot/v2/hook/nhom-b';
/** Nhóm nhận thông báo lỗi (app_settings 'lark_errors'). */
const ERR_HOOK = 'https://open.larksuite.com/open-apis/bot/v2/hook/nhom-loi';
const BILLING =
  'Gemini HTTP 402: Your prepayment credits are depleted. Please go to AI Studio to manage your billing.';
const TIMEOUT = 'Hết thời gian chờ AI (30s)';
const STARTED = SYSTEM_ERROR_TITLES.ai_outage.started;
const RESOLVED = SYSTEM_ERROR_TITLES.ai_outage.resolved;
const noReply = () => ({
  functionCall: { name: 'no_reply', args: { reason: 'ok' } },
  text: null,
  usage: { inputTokens: 5, outputTokens: 1 },
  model: 'gemini-test',
});

const recordingLogger: PipelineLogger = {
  info: (obj, msg) => infos.push({ obj: obj as Record<string, unknown>, msg: msg ?? '' }),
  warn: (obj, msg) => warns.push({ obj: obj as Record<string, unknown>, msg: msg ?? '' }),
  error: () => undefined,
  debug: () => undefined,
};

async function createBot(values: Partial<typeof chatbots.$inferInsert> = {}): Promise<Chatbot> {
  const [bot] = await t.db
    .insert(chatbots)
    .values({ name: `Bot ${Math.random().toString(36).slice(2, 8)}`, ...values })
    .returning();
  return bot!;
}

async function group(name: string, webhookUrl: string, bots: Chatbot[]) {
  return createLarkGroup(
    t.db,
    t.admin.id,
    { name, webhookUrl, chatbotIds: bots.map((b) => b.id) },
    kit.deps.cipher,
  );
}

const configureErrorGroup = () =>
  putLarkErrorSettings(t.db, t.admin.id, { webhookUrl: ERR_HOOK, secret: null }, kit.deps.cipher);

const botConversation = (bot: Chatbot, contactName = 'Anh Tú') =>
  createConversation(t.db, {
    channel,
    contactName,
    chatbotId: bot.id,
    aiMode: 'auto',
    lastCustomerMessageAt: new Date(),
  });

/** AI lỗi phía AI (mặc định 402) ⇒ chuyển người auto_resume (như runtime làm sau lượt lỗi). */
const outage = (conv: Conversation, error = BILLING) =>
  escalateConversation(t.db, kit.deps, conv.id, {
    reasonCode: 'other',
    summary: `Lỗi gọi AI: ${error}`,
    createdBy: 'ai',
    autoResume: true,
  });
/** AI tự chuyển vì nội dung (thẻ tự động thường). */
const contentEscalation = (conv: Conversation) =>
  escalateConversation(t.db, kit.deps, conv.id, {
    reasonCode: 'discount',
    summary: 'Khách xin giảm giá',
    createdBy: 'ai',
  });

const bodyOf = (i: number) => JSON.stringify(kit.lark.calls[i]!.body);
const sentTo = () => kit.lark.calls.map((c) => c.url).sort();
const toErrorGroup = () => kit.lark.calls.filter((c) => c.url === ERR_HOOK);
const toBusiness = () => kit.lark.calls.filter((c) => c.url !== ERR_HOOK);
const episode = () => getSystemErrorEpisode(t.db, { kind: 'ai_outage' });
const legacyRows = () =>
  t.db
    .select()
    .from(appSettings)
    .where(
      sql`left(${appSettings.key}, ${LEGACY_AI_OUTAGE_LARK_KEY_PREFIX.length}) = ${LEGACY_AI_OUTAGE_LARK_KEY_PREFIX}`,
    )
    .orderBy(asc(appSettings.key));
/** Dòng cũ (trước khi có nhóm nhận lỗi): mỗi webhook nghiệp vụ một dòng `ai_outage_lark:<targetKey>`. */
const insertLegacyRow = (targetKey: string, models: string[], sinceMs = clock - 60 * 60_000) =>
  t.db.insert(appSettings).values({
    key: `${LEGACY_AI_OUTAGE_LARK_KEY_PREFIX}${targetKey}`,
    value: {
      larkGroupId: null,
      since: new Date(sinceMs).toISOString(),
      reason: 'Hết tiền Gemini',
      models,
      claimId: 'cu',
    },
  });
const openHandoff = async (conversationId: string) =>
  (
    await t.db
      .select()
      .from(handoffs)
      .where(eq(handoffs.conversationId, conversationId))
      .orderBy(asc(handoffs.createdAt))
  ).at(-1);

beforeAll(async () => {
  t = await startTestDb();
  channel = await createChannel(t.db, { displayName: 'Fanpage Nội Thất' });
});

afterAll(async () => {
  await t?.stop();
});

beforeEach(async () => {
  clock = Date.now();
  infos = [];
  warns = [];
  kit = createAiKit(ctx);
  kit.deps.logger = recordingLogger;
  await t.db.delete(larkGroups);
  await t.db.delete(appSettings).where(
    sql`left(${appSettings.key}, ${LEGACY_AI_OUTAGE_LARK_KEY_PREFIX.length}) = ${LEGACY_AI_OUTAGE_LARK_KEY_PREFIX}
        or left(${appSettings.key}, ${SYSTEM_ERROR_KEY_PREFIX.length}) = ${SYSTEM_ERROR_KEY_PREFIX}
        or ${appSettings.key} = ${SETTING_KEYS.larkErrors}`,
  );
  // Job tự trả lại quét toàn bảng: đóng handoff còn mở của test trước.
  await t.db.update(handoffs).set({ resolvedAt: new Date() }).where(isNull(handoffs.resolvedAt));
  await putAiSettings(t.db, t.admin.id, { enabled: true });
});

describe('AI tạm ngừng ⇒ một thẻ tới nhóm nhận lỗi, không nhóm nghiệp vụ nào', () => {
  it('hai nhóm riêng + nhóm chung, nhiều lượt lỗi cùng lúc ⇒ đúng MỘT thẻ, chỉ ở nhóm nhận lỗi; handoff vẫn tạo đủ', async () => {
    await configureErrorGroup();
    const grouped = await createBot();
    const free = await createBot();
    await group('Nhóm A', HOOK_A, [grouped]);
    await group('Nhóm B', HOOK_B, [grouped]);
    const convs = [
      ...(await Promise.all(Array.from({ length: 6 }, () => botConversation(grouped)))),
      ...(await Promise.all(Array.from({ length: 4 }, () => botConversation(free)))),
    ];

    const results = await Promise.all(convs.map((c) => outage(c)));
    expect(results.every((r) => r.created && r.staffNotified)).toBe(true);
    // Bot không nhóm ⇒ nhóm chung (env LARK_URL) cũng không nhận gì.
    expect(sentTo()).toEqual([ERR_HOOK]);
    const card = bodyOf(0);
    expect(card).toContain(STARTED);
    expect(card).toContain('Hết tiền Gemini (HTTP 402)');
    expect(card).not.toContain('Anh Tú');
    // Hội thoại vẫn chuyển "Cần người" (banner trong app), handoff tự trả lại.
    for (const c of convs) {
      expect(await openHandoff(c.id)).toMatchObject({ autoResume: true, resolvedAt: null });
    }
    expect(kit.publisher.events.filter((e) => e.event === 'handoff.created')).toHaveLength(10);
    // Một dòng đợt duy nhất (không còn dòng theo từng webhook).
    expect(await episode()).toMatchObject({
      key: systemErrorKey({ kind: 'ai_outage' }),
      kind: 'ai_outage',
      models: ['gemini-default'],
    });
    expect((await episode())!.lastNotifiedAt).not.toBeNull();
    expect(await legacyRows()).toEqual([]);
    // Lỗi tài khoản (402) chắc chắn ⇒ không tốn lời gọi thử AI.
    expect(kit.llm.calls).toHaveLength(0);
  });

  it('nhiều tiến trình (hai pool riêng) cùng báo ⇒ đúng một thẻ; model của các bên được ghi thêm (không trùng)', async () => {
    await configureErrorGroup();
    const other = createDb(t.container.getConnectionUri(), { max: 4 });
    try {
      await Promise.all(
        Array.from({ length: 12 }, (_, i) =>
          notifyAiOutageLark(i % 2 ? t.db : other.db, kit.deps, {
            conversationId: `c${i}`,
            summary: `Lỗi gọi AI: ${BILLING}`,
            model: i % 2 ? 'gemini-a' : 'gemini-b',
          }),
        ),
      );
      expect(sentTo()).toEqual([ERR_HOOK]);
      expect([...((await episode())!.models ?? [])].sort()).toEqual(['gemini-a', 'gemini-b']);
    } finally {
      await other.close();
    }
  });

  it('chưa cấu hình nhóm nhận lỗi ⇒ chỉ log, KHÔNG gửi vào nhóm nghiệp vụ; đợt vẫn ghi và vẫn chặn thẻ tự động', async () => {
    const bot = await createBot();
    await group('Nhóm A', HOOK_A, [bot]);
    expect((await outage(await botConversation(bot))).created).toBe(true);
    expect(kit.lark.calls).toEqual([]);
    expect(await episode()).toMatchObject({ lastNotifiedAt: null });
    await contentEscalation(await botConversation(bot));
    expect(kit.lark.calls).toEqual([]);

    // AI chạy lại ⇒ đợt kết thúc (không thẻ nào: nhóm nhận lỗi chưa từng được báo), thông báo thường trở lại.
    clock += AI_OUTAGE_LARK_MIN_MS + 60_000;
    kit.llm.impl = async () => noReply();
    expect((await resumeAiOutageHandoffs(t.db, kit.deps)).larkRecovered).toBe(1);
    expect(kit.lark.calls).toEqual([]);
    expect(await isAiOutageActive(t.db)).toBe(false);
    await contentEscalation(await botConversation(bot));
    expect(sentTo()).toEqual([HOOK_A]);
  });

  it('gửi thẻ tới nhóm nhận lỗi hỏng ⇒ chuyển người không hỏng, không gửi vào nhóm nghiệp vụ, đợt vẫn chặn thẻ tự động', async () => {
    await configureErrorGroup();
    const bot = await createBot();
    await group('Nhóm A', HOOK_A, [bot]);
    kit.lark.status = 500;
    const first = await outage(await botConversation(bot));
    expect(first.created).toBe(true);
    expect(sentTo()).toEqual([ERR_HOOK]);
    expect(await episode()).toMatchObject({ lastNotifiedAt: null });
    expect(warns.length).toBeGreaterThan(0);
    kit.lark.status = 200;
    await outage(await botConversation(bot));
    await contentEscalation(await botConversation(bot));
    expect(toBusiness()).toEqual([]);
  });
});

describe('lỗi chập chờn (hết thời gian chờ, mạng, 429, 5xx) phải gọi thử AI hỏng tiếp mới là "AI tạm ngừng"', () => {
  it('một lượt lẻ hết giờ nhưng gọi thử AI được ⇒ không mở đợt: thẻ "Cần người" thường cho hội thoại đó', async () => {
    await configureErrorGroup();
    const bot = await createBot();
    await group('Nhóm A', HOOK_A, [bot]);
    kit.llm.impl = async () => noReply();
    const conv = await botConversation(bot);
    expect((await outage(conv, TIMEOUT)).created).toBe(true);
    expect(kit.llm.calls).toHaveLength(1);
    expect(kit.llm.calls[0]!.tools.map((x) => x.name)).toEqual(['no_reply']);
    expect(await episode()).toBeNull();
    expect(sentTo()).toEqual([HOOK_A]);
    expect(bodyOf(0)).toContain('🔔 Cần người xử lý');
    expect(bodyOf(0)).toContain(LARK_AI_OUTAGE_NOTE);
    expect(await openHandoff(conv.id)).toMatchObject({ autoResume: true, resolvedAt: null });
    // Thông báo tự động khác vẫn tới nhóm.
    await contentEscalation(await botConversation(bot));
    expect(toBusiness()).toHaveLength(2);
    expect(toErrorGroup()).toEqual([]);
  });

  it('nhiều lượt hết giờ cùng lúc và gọi thử cũng hỏng ⇒ một lời gọi thử, một thẻ "AI tạm ngừng", rồi im lặng', async () => {
    await configureErrorGroup();
    const bot = await createBot();
    await group('Nhóm A', HOOK_A, [bot]);
    kit.llm.impl = async () => {
      throw new LlmError('Gemini HTTP 503: The model is overloaded', true, 503);
    };
    const convs = await Promise.all(Array.from({ length: 5 }, () => botConversation(bot)));
    await Promise.all(convs.map((c) => outage(c, TIMEOUT)));
    expect(kit.llm.calls).toHaveLength(1);
    expect(sentTo()).toEqual([ERR_HOOK]);
    expect(bodyOf(0)).toContain(STARTED);
    expect(bodyOf(0)).toContain('Gemini phản hồi quá chậm');
    // Đợt đang có ⇒ lỗi chập chờn sau đó không gọi thử nữa, không thẻ.
    clock += AI_OUTAGE_LARK_MIN_MS;
    await outage(await botConversation(bot), 'Gemini HTTP 503: overloaded');
    expect(kit.llm.calls).toHaveLength(1);
    expect(kit.lark.calls).toHaveLength(1);
  });
});

describe('trong lúc AI tạm ngừng: MỌI nhóm nghiệp vụ không nhận thông báo tự động nào', () => {
  it('không thẻ lỗi AI, không nhắc lại, không từ khóa chuyển người / báo nhân viên / AI tự chuyển — kể cả nhóm của bot chưa từng lỗi', async () => {
    await configureErrorGroup();
    const bot = await createBot({
      handoffReminderMin: 10,
      handoffKeywords: ['gặp nhân viên'],
      notifyKeywords: ['gọi lại'],
    });
    const loneBot = await createBot();
    await group('Nhóm A', HOOK_A, [bot]);
    await group('Nhóm B', HOOK_B, [loneBot]);

    const first = await botConversation(bot);
    const firstOut = await outage(first);
    expect(sentTo()).toEqual([ERR_HOOK]);
    kit.lark.calls.length = 0;

    // Lỗi AI tiếp theo ⇒ không thẻ.
    expect((await outage(await botConversation(bot))).created).toBe(true);
    // Nhắc lại của handoff lỗi AI ⇒ không Lark.
    expect(
      await processHandoffReminderJob(t.db, kit.deps, {
        conversationId: first.id,
        handoffId: firstOut.handoffId,
      }),
    ).toBe(true);

    // Khách nhắn từ khóa chuyển người (lượt thật qua runtime) ⇒ handoff + banner nhưng không Lark.
    const keywordConv = await botConversation(bot, 'Chị Mai');
    await addMessage(t.db, keywordConv, { text: 'cho em gặp nhân viên', sentAt: new Date(clock - 5_000) });
    expect(await processAiReplyJob(t.db, kit.deps, keywordConv.id)).toMatchObject({ decision: 'escalate' });
    const keywordHandoff = await openHandoff(keywordConv.id);
    expect(keywordHandoff).toMatchObject({ autoResume: false, resolvedAt: null });
    expect(
      await processHandoffReminderJob(t.db, kit.deps, {
        conversationId: keywordConv.id,
        handoffId: keywordHandoff!.id,
      }),
    ).toBe(true);

    // AI tự chuyển vì nội dung (giảm giá) ⇒ không Lark.
    expect((await contentEscalation(await botConversation(bot, 'Anh Nam'))).created).toBe(true);
    // Từ khóa "báo nhân viên, bot vẫn trả lời" ⇒ tin system trong app, không Lark.
    expect(
      await notifyStaffKeyword(t.db, kit.deps, (await botConversation(bot, 'Cô Lan')).id, {
        keyword: 'gọi lại',
      }),
    ).toBe(true);
    // Bot khác (nhóm B) chưa từng lỗi AI: yêu cầu thật cũng bị chặn (đợt là của cả hệ thống).
    await contentEscalation(await botConversation(loneBot));

    expect(kit.lark.calls).toEqual([]);
    // Trong app vẫn đủ: handoff.created cho mọi lượt (kể cả nhắc lại).
    expect(kit.publisher.events.filter((e) => e.event === 'handoff.created').length).toBeGreaterThanOrEqual(
      6,
    );
  });

  it('thẻ nhân viên bấm (nút trên banner — API gửi không có `automatic`) vẫn gửi tới nhóm nghiệp vụ', async () => {
    await configureErrorGroup();
    const bot = await createBot();
    await group('Nhóm A', HOOK_A, [bot]);
    const conv = await botConversation(bot);
    await outage(conv);
    kit.lark.calls.length = 0;
    const card = buildHandoffActionLarkCard({
      action: 'ack',
      buttonLabel: 'Nghiệm thu',
      contactName: 'Anh Tú',
      channelName: 'Fanpage',
      chatbotName: bot.name,
      actorName: 'Admin',
      at: '10:00 09/12/2026',
      summaries: ['CT A'],
      conversationUrl: `https://inbox.test/inbox/${conv.id}`,
    });
    const out = await notifyConversationLark(t.db, kit.deps.cipher, { conversationId: conv.id }, card, {
      fetch: kit.lark.fetch,
      logger: recordingLogger,
    });
    expect(out).toEqual({ sent: 1, targets: 1, suppressed: 0 });
    expect(sentTo()).toEqual([HOOK_A]);
    // Cùng thẻ nhưng tự động ⇒ bị bỏ.
    expect(
      await notifyConversationLark(t.db, kit.deps.cipher, { conversationId: conv.id }, card, {
        fetch: kit.lark.fetch,
        logger: recordingLogger,
        automatic: true,
      }),
    ).toEqual({ sent: 0, targets: 0, suppressed: 1 });
  });
});

describe('AI hoạt động lại ⇒ MỘT thẻ "AI hoạt động lại" tới nhóm nhận lỗi', () => {
  it('job tự trả lại: đợt quá ngắn ⇒ chưa báo; AI vẫn lỗi ⇒ chưa; AI chạy lại ⇒ một thẻ, hết chặn; đợt hai báo lại một lần', async () => {
    await configureErrorGroup();
    const grouped = await createBot();
    const free = await createBot();
    await group('Nhóm A', HOOK_A, [grouped]);
    await group('Nhóm B', HOOK_B, [grouped]);
    await Promise.all([
      outage(await botConversation(grouped)),
      outage(await botConversation(free)),
      outage(await botConversation(grouped)),
    ]);
    expect(sentTo()).toEqual([ERR_HOOK]);
    kit.lark.calls.length = 0;

    // AI gọi thử được nhưng đợt mới 1 phút ⇒ chưa báo "hoạt động lại" (hội thoại vẫn được trả lại cho bot).
    kit.llm.impl = async () => noReply();
    clock += 60_000;
    const early = await resumeAiOutageHandoffs(t.db, kit.deps);
    expect(early.resumed).toBe(3);
    expect(early.larkRecovered).toBeUndefined();
    expect(kit.lark.calls).toEqual([]);
    expect(await episode()).not.toBeNull();

    // AI vẫn lỗi lúc đủ lâu ⇒ không báo.
    clock += AI_OUTAGE_LARK_MIN_MS;
    kit.llm.impl = async () => {
      throw new LlmError(BILLING, false, 402);
    };
    expect((await resumeAiOutageHandoffs(t.db, kit.deps)).probeFailed).toEqual(['gemini-default']);
    expect(kit.lark.calls).toEqual([]);
    expect(await episode()).not.toBeNull();

    // AI chạy lại ⇒ đúng một thẻ tới nhóm nhận lỗi, không nhóm nghiệp vụ nào; đợt kết thúc.
    kit.llm.impl = async () => noReply();
    const ok = await resumeAiOutageHandoffs(t.db, kit.deps);
    expect(ok).toMatchObject({ candidates: 0, larkRecovered: 1, probedOk: ['gemini-default'] });
    expect(sentTo()).toEqual([ERR_HOOK]);
    expect(bodyOf(0)).toContain(RESOLVED);
    expect(await episode()).toBeNull();
    expect(await isAiOutageActive(t.db)).toBe(false);
    // Chạy lại ⇒ không gửi thêm.
    kit.lark.calls.length = 0;
    expect((await resumeAiOutageHandoffs(t.db, kit.deps)).larkRecovered).toBeUndefined();
    expect(kit.lark.calls).toEqual([]);

    // Thông báo thường trở lại.
    await escalateConversation(t.db, kit.deps, (await botConversation(grouped)).id, {
      reasonCode: 'other',
      summary: 'Khách cần báo giá',
      createdBy: 'ai',
    });
    expect(sentTo()).toEqual([HOOK_A, HOOK_B]);
    kit.lark.calls.length = 0;

    // Đợt lỗi thứ hai ⇒ lại đúng một thẻ tới nhóm nhận lỗi.
    await Promise.all([outage(await botConversation(grouped)), outage(await botConversation(free))]);
    expect(sentTo()).toEqual([ERR_HOOK]);
    expect(bodyOf(0)).toContain(STARTED);
  });

  it('nút "Bật lại AI" (manual) ⇒ báo ngay, không chờ AI_OUTAGE_LARK_MIN_MS', async () => {
    await configureErrorGroup();
    const bot = await createBot();
    await group('Nhóm A', HOOK_A, [bot]);
    await outage(await botConversation(bot));
    kit.lark.calls.length = 0;
    kit.llm.impl = async () => noReply();
    const r = await resumeAiOutageHandoffs(t.db, kit.deps, { manual: true, probeGapMs: 0 });
    expect(r.larkRecovered).toBe(1);
    expect(sentTo()).toEqual([ERR_HOOK]);
    expect(bodyOf(0)).toContain(RESOLVED);
    expect(await isAiOutageActive(t.db)).toBe(false);
  });

  it('nhiều model lỗi trong đợt: chỉ báo "hoạt động lại" khi MỌI model đã lỗi gọi thử được', async () => {
    await configureErrorGroup();
    const def = await createBot();
    const other = await createBot({ model: 'gemini-khac' });
    await outage(await botConversation(def));
    await outage(await botConversation(other));
    expect(kit.lark.calls).toHaveLength(1);
    expect([...((await episode())!.models ?? [])].sort()).toEqual(['gemini-default', 'gemini-khac']);
    kit.lark.calls.length = 0;
    clock += AI_OUTAGE_LARK_MIN_MS + 60_000;
    kit.llm.impl = async (req) => {
      if (req.model === 'gemini-khac') throw new LlmError('Gemini HTTP 503: overloaded', true, 503);
      return noReply();
    };
    expect((await resumeAiOutageHandoffs(t.db, kit.deps)).larkRecovered).toBeUndefined();
    expect(kit.lark.calls).toEqual([]);
    expect(await episode()).not.toBeNull();
    kit.llm.impl = async () => noReply();
    expect((await resumeAiOutageHandoffs(t.db, kit.deps)).larkRecovered).toBe(1);
    expect(sentTo()).toEqual([ERR_HOOK]);
  });

  it('model đã lỗi giờ hỏng vì lỗi KHÔNG phải AI ngừng (404 sai tên model) ⇒ coi như hết đợt, không im lặng mãi', async () => {
    await configureErrorGroup();
    const bot = await createBot({ model: 'gemini-cu' });
    await outage(await botConversation(bot));
    kit.lark.calls.length = 0;
    clock += AI_OUTAGE_LARK_MIN_MS + 60_000;
    kit.llm.impl = async () => {
      throw new LlmError('Gemini HTTP 404: models/gemini-cu is not found', false, 404);
    };
    const r = await resumeAiOutageHandoffs(t.db, kit.deps);
    expect(r).toMatchObject({ resumed: 0, probeFailed: ['gemini-cu'], larkRecovered: 1 });
    expect(sentTo()).toEqual([ERR_HOOK]);
    expect(bodyOf(0)).toContain(RESOLVED);
  });
});

describe('dòng cũ ai_outage_lark:* (đợt bắt đầu trước khi có nhóm nhận lỗi)', () => {
  it('còn dòng cũ ⇒ coi là đợt đang diễn ra: chặn thẻ tự động tới MỌI nhóm nghiệp vụ', async () => {
    await configureErrorGroup();
    const bot = await createBot();
    await group('Nhóm A', HOOK_A, [bot]);
    await insertLegacyRow('wh-abc', ['gemini-default']);
    expect(await isAiOutageActive(t.db)).toBe(true);
    await contentEscalation(await botConversation(bot));
    expect(kit.lark.calls).toEqual([]);
  });

  it('chỉ còn dòng cũ, AI chạy lại ⇒ xóa hết dòng cũ, MỘT thẻ "AI hoạt động lại" tới nhóm nhận lỗi, thông báo thường trở lại', async () => {
    await configureErrorGroup();
    const bot = await createBot();
    await group('Nhóm A', HOOK_A, [bot]);
    await insertLegacyRow('wh-aaa', ['gemini-default']);
    await insertLegacyRow('wh-bbb', ['gemini-default', 'gemini-khac']);

    // Một model của dòng cũ vẫn lỗi ⇒ chưa xóa gì.
    kit.llm.impl = async (req) => {
      if (req.model === 'gemini-khac') throw new LlmError(BILLING, false, 402);
      return noReply();
    };
    expect((await resumeAiOutageHandoffs(t.db, kit.deps)).larkRecovered).toBeUndefined();
    expect(await legacyRows()).toHaveLength(2);
    expect(kit.lark.calls).toEqual([]);

    kit.llm.impl = async () => noReply();
    expect((await resumeAiOutageHandoffs(t.db, kit.deps)).larkRecovered).toBe(1);
    expect(await legacyRows()).toEqual([]);
    expect(await isAiOutageActive(t.db)).toBe(false);
    expect(sentTo()).toEqual([ERR_HOOK]);
    expect(bodyOf(0)).toContain(RESOLVED);
    kit.lark.calls.length = 0;
    expect((await resumeAiOutageHandoffs(t.db, kit.deps)).larkRecovered).toBeUndefined();
    await contentEscalation(await botConversation(bot));
    expect(sentTo()).toEqual([HOOK_A]);
  });

  it('dòng cũ còn mà AI lỗi tiếp ⇒ không gọi thử, nhóm nhận lỗi nhận MỘT thẻ "AI tạm ngừng"; AI chạy lại xóa cả hai loại dòng', async () => {
    await configureErrorGroup();
    const bot = await createBot();
    await insertLegacyRow('wh-ccc', ['gemini-default']);
    await outage(await botConversation(bot), TIMEOUT);
    await outage(await botConversation(bot), TIMEOUT);
    // Đợt đã có (dòng cũ) ⇒ lỗi chập chờn không cần gọi thử xác nhận.
    expect(kit.llm.calls).toHaveLength(0);
    expect(sentTo()).toEqual([ERR_HOOK]);
    expect(bodyOf(0)).toContain(STARTED);
    kit.lark.calls.length = 0;

    clock += AI_OUTAGE_LARK_MIN_MS + 60_000;
    kit.llm.impl = async () => noReply();
    expect((await resumeAiOutageHandoffs(t.db, kit.deps)).larkRecovered).toBe(1);
    expect(await legacyRows()).toEqual([]);
    expect(await episode()).toBeNull();
    expect(sentTo()).toEqual([ERR_HOOK]);
    expect(bodyOf(0)).toContain(RESOLVED);
  });
});
