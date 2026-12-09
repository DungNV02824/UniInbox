// "AI tạm ngừng" chỉ báo Lark MỘT lần mỗi nhóm: lượt lỗi phía AI (402 hết tiền…) ⇒ mỗi nhóm Lark nhận đúng một thẻ
// "AI tạm ngừng"; sau đó nhóm không nhận thêm thông báo tự động nào (kể cả yêu cầu thật của khách) cho tới khi AI hoạt
// động lại (job tự trả lại) ⇒ một thẻ "AI hoạt động lại". Postgres thật (Testcontainers), LLM/Redis/Lark giả.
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
import {
  AI_OUTAGE_LARK_KEY_PREFIX,
  AI_OUTAGE_LARK_MIN_MS,
  aiOutageTargetKey,
  claimAiOutageTarget,
} from '../src/ai/ai-outage-claims';
import { resumeAiOutageHandoffs } from '../src/ai/auto-resume';
import { createLarkGroup, notifyConversationLark } from '../src/ai/lark-groups';
import {
  buildHandoffActionLarkCard,
  LARK_AI_OUTAGE_NOTE,
  LARK_AI_OUTAGE_TITLE,
  LARK_AI_RECOVERED_TITLE,
} from '../src/ai/lark';
import { LlmError } from '../src/ai/llm';
import { notifyStaffKeyword } from '../src/ai/notify-staff';
import { escalateConversation, processAiReplyJob, processHandoffReminderJob } from '../src/ai/runtime';
import { putAiSettings } from '../src/ai/settings';
import type { PipelineLogger } from '../src/pipeline/types';
import { createAiKit, LARK_URL, type AiTestKit } from './helpers/ai-fakes';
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
const HOOK_C = 'https://open.larksuite.com/open-apis/bot/v2/hook/nhom-c';
const BILLING =
  'Gemini HTTP 402: Your prepayment credits are depleted. Please go to AI Studio to manage your billing.';
const TIMEOUT = 'Hết thời gian chờ AI (30s)';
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

const titleOf = (i: number) =>
  (kit.lark.calls[i]!.body.card as { header: { title: { content: string } } }).header.title.content;
const sentTo = () => kit.lark.calls.map((c) => c.url).sort();
const claimRows = () =>
  t.db
    .select()
    .from(appSettings)
    .where(sql`left(${appSettings.key}, ${AI_OUTAGE_LARK_KEY_PREFIX.length}) = ${AI_OUTAGE_LARK_KEY_PREFIX}`)
    .orderBy(asc(appSettings.key));
const openHandoff = async (conversationId: string) =>
  (
    await t.db
      .select()
      .from(handoffs)
      .where(eq(handoffs.conversationId, conversationId))
      .orderBy(asc(handoffs.createdAt))
  ).at(-1);
const suppressedLogs = () => infos.filter((x) => x.obj.reason === 'ai_outage');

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
  await t.db
    .delete(appSettings)
    .where(sql`left(${appSettings.key}, ${AI_OUTAGE_LARK_KEY_PREFIX.length}) = ${AI_OUTAGE_LARK_KEY_PREFIX}`);
  // Job tự trả lại quét toàn bảng: đóng handoff còn mở của test trước.
  await t.db.update(handoffs).set({ resolvedAt: new Date() }).where(isNull(handoffs.resolvedAt));
  await putAiSettings(t.db, t.admin.id, { enabled: true });
});

describe('AI tạm ngừng ⇒ mỗi nhóm Lark một thẻ', () => {
  it('hai nhóm riêng + nhóm chung, nhiều lượt lỗi cùng lúc ⇒ đúng một thẻ mỗi nhóm; handoff vẫn tạo đủ', async () => {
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
    expect(sentTo()).toEqual([HOOK_A, HOOK_B, LARK_URL].sort());
    kit.lark.calls.forEach((_, i) => expect(titleOf(i)).toBe(LARK_AI_OUTAGE_TITLE));
    const card = JSON.stringify(kit.lark.calls[0]!.body);
    expect(card).toContain('Hết tiền Gemini (HTTP 402) — cần nạp tiền tại AI Studio');
    expect(card).toContain('https://inbox.test/inbox');
    expect(card).not.toContain('Anh Tú');
    // Hội thoại vẫn chuyển "Cần người" (banner trong app), handoff tự trả lại.
    for (const c of convs) {
      expect(await openHandoff(c.id)).toMatchObject({ autoResume: true, resolvedAt: null });
    }
    expect(kit.publisher.events.filter((e) => e.event === 'handoff.created')).toHaveLength(10);
    const rows = await claimRows();
    // Khóa theo webhook (băm), giá trị ghi nhóm đã nhận (gợi ý), không chứa webhook/secret.
    expect(rows.map((r) => r.key.slice(AI_OUTAGE_LARK_KEY_PREFIX.length)).sort()).toEqual(
      [HOOK_A, HOOK_B, LARK_URL].map(aiOutageTargetKey).sort(),
    );
    const groupIds = (await t.db.select({ id: larkGroups.id }).from(larkGroups)).map((g) => g.id);
    expect(rows.map((r) => (r.value as { larkGroupId: string | null }).larkGroupId).sort()).toEqual(
      [...groupIds, null].sort(),
    );
    expect(JSON.stringify(rows)).not.toContain('hook');
    // Lỗi tài khoản (402) chắc chắn ⇒ không tốn lời gọi thử AI.
    expect(kit.llm.calls).toHaveLength(0);
  });

  it('nhận quyền báo nguyên tử giữa nhiều tiến trình (hai pool riêng): đúng một bên nhận', async () => {
    const other = createDb(t.container.getConnectionUri(), { max: 4 });
    try {
      const claim = (i: number) => ({
        larkGroupId: null,
        since: new Date(clock).toISOString(),
        reason: 'x',
        models: [i % 2 ? 'gemini-a' : 'gemini-b'],
        claimId: `c${i}`,
      });
      const won = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          claimAiOutageTarget(i % 2 ? t.db : other.db, 'global', claim(i)),
        ),
      );
      expect(won.filter(Boolean)).toHaveLength(1);
      const [row] = await claimRows();
      // Model của các bên đến sau được ghi thêm (không trùng).
      expect([...(row!.value as { models: string[] }).models].sort()).toEqual(['gemini-a', 'gemini-b']);
    } finally {
      await other.close();
    }
  });
});

describe('nhiều nhóm Lark dùng chung một webhook (một đoạn chat thật)', () => {
  it('hai nhóm cùng webhook: một thẻ "AI tạm ngừng" cho đoạn chat đó, thẻ tự động qua nhóm kia cũng bị chặn', async () => {
    const both = await createBot();
    const onlyB = await createBot({ handoffReminderMin: 10 });
    await group('A', HOOK_A, [both]);
    const gB = await group('B', HOOK_A, [both, onlyB]);

    await outage(await botConversation(both));
    expect(sentTo()).toEqual([HOOK_A]);
    expect(await claimRows()).toHaveLength(1);
    kit.lark.calls.length = 0;

    // Bot chỉ thuộc nhóm B (cùng webhook): yêu cầu thật + nhắc lại ⇒ không Lark; lỗi AI ⇒ không thẻ thứ hai.
    const real = await botConversation(onlyB, 'Chị Mai');
    const realOut = await contentEscalation(real);
    expect(realOut.created).toBe(true);
    expect(
      await processHandoffReminderJob(t.db, kit.deps, {
        conversationId: real.id,
        handoffId: realOut.handoffId,
      }),
    ).toBe(true);
    expect((await outage(await botConversation(onlyB))).created).toBe(true);
    expect(kit.lark.calls).toEqual([]);
    expect(await claimRows()).toHaveLength(1);
    expect(
      suppressedLogs().filter(
        (x) => x.obj.larkGroupId === gB.id && x.obj.targetKey === aiOutageTargetKey(HOOK_A),
      ),
    ).toHaveLength(3);

    // Đổi tên để nhóm B đứng trước (getLarkTargets chọn B cho bot `both`) ⇒ vẫn im lặng.
    await t.db.update(larkGroups).set({ name: '0 B' }).where(eq(larkGroups.id, gB.id));
    await contentEscalation(await botConversation(both));
    await outage(await botConversation(both));
    expect(kit.lark.calls).toEqual([]);

    // AI chạy lại ⇒ đúng một thẻ "hoạt động lại" cho đoạn chat đó; thông báo thường trở lại.
    clock += AI_OUTAGE_LARK_MIN_MS + 60_000;
    kit.llm.impl = async () => noReply();
    expect((await resumeAiOutageHandoffs(t.db, kit.deps)).larkRecovered).toBe(1);
    expect(sentTo()).toEqual([HOOK_A]);
    expect(titleOf(0)).toBe(LARK_AI_RECOVERED_TITLE);
    kit.lark.calls.length = 0;
    await contentEscalation(await botConversation(onlyB));
    expect(sentTo()).toEqual([HOOK_A]);
  });

  it('nhóm riêng dùng chính webhook nhóm chung: bot không nhóm báo lỗi AI ⇒ nhóm riêng đó cũng im lặng', async () => {
    const free = await createBot();
    const grouped = await createBot();
    await group('Trùng nhóm chung', LARK_URL, [grouped]);
    await outage(await botConversation(free));
    expect(sentTo()).toEqual([LARK_URL]);
    kit.lark.calls.length = 0;
    await contentEscalation(await botConversation(grouped));
    await outage(await botConversation(grouped));
    expect(kit.lark.calls).toEqual([]);
    expect(await claimRows()).toHaveLength(1);
  });

  it('nhóm đã nhận quyền bị xóa nhưng nhóm khác còn dùng webhook ⇒ thẻ "hoạt động lại" vẫn tới đoạn chat đó', async () => {
    const bot = await createBot();
    const other = await createBot();
    const gA = await group('A', HOOK_A, [bot]);
    await group('B', `${HOOK_A}/`, [other]);
    await outage(await botConversation(bot));
    const [row] = await claimRows();
    expect((row!.value as { larkGroupId: string }).larkGroupId).toBe(gA.id);
    await t.db.delete(larkGroups).where(eq(larkGroups.id, gA.id));
    kit.lark.calls.length = 0;
    kit.llm.impl = async () => noReply();
    const r = await resumeAiOutageHandoffs(t.db, kit.deps, { manual: true, probeGapMs: 0 });
    expect(r.larkRecovered).toBe(1);
    expect(sentTo()).toEqual([`${HOOK_A}/`]);
    expect(titleOf(0)).toBe(LARK_AI_RECOVERED_TITLE);
  });
});

describe('lỗi chập chờn (hết thời gian chờ, mạng, 429, 5xx) phải gọi thử AI hỏng tiếp mới là "AI tạm ngừng"', () => {
  it('một lượt lẻ hết giờ nhưng gọi thử AI được ⇒ không im lặng nhóm nào: thẻ "Cần người" thường cho hội thoại đó', async () => {
    const bot = await createBot();
    await group('Nhóm A', HOOK_A, [bot]);
    kit.llm.impl = async () => noReply();
    const conv = await botConversation(bot);
    expect((await outage(conv, TIMEOUT)).created).toBe(true);
    expect(kit.llm.calls).toHaveLength(1);
    expect(kit.llm.calls[0]!.tools.map((x) => x.name)).toEqual(['no_reply']);
    expect(await claimRows()).toEqual([]);
    expect(sentTo()).toEqual([HOOK_A]);
    expect(titleOf(0)).toBe('🔔 Cần người xử lý');
    expect(JSON.stringify(kit.lark.calls[0]!.body)).toContain(LARK_AI_OUTAGE_NOTE);
    expect(await openHandoff(conv.id)).toMatchObject({ autoResume: true, resolvedAt: null });
    // Thông báo tự động khác vẫn tới nhóm.
    await contentEscalation(await botConversation(bot));
    expect(kit.lark.calls).toHaveLength(2);
  });

  it('nhiều lượt hết giờ cùng lúc và gọi thử cũng hỏng ⇒ một lời gọi thử, một thẻ "AI tạm ngừng", rồi im lặng', async () => {
    const bot = await createBot();
    await group('Nhóm A', HOOK_A, [bot]);
    kit.llm.impl = async () => {
      throw new LlmError('Gemini HTTP 503: The model is overloaded', true, 503);
    };
    const convs = await Promise.all(Array.from({ length: 5 }, () => botConversation(bot)));
    await Promise.all(convs.map((c) => outage(c, TIMEOUT)));
    expect(kit.llm.calls).toHaveLength(1);
    expect(sentTo()).toEqual([HOOK_A]);
    expect(titleOf(0)).toBe(LARK_AI_OUTAGE_TITLE);
    expect(JSON.stringify(kit.lark.calls[0]!.body)).toContain('Gemini phản hồi quá chậm');
    expect(await claimRows()).toHaveLength(1);
    // Đã báo ⇒ lỗi chập chờn sau đó không gọi thử nữa, không thẻ.
    clock += AI_OUTAGE_LARK_MIN_MS;
    await outage(await botConversation(bot), 'Gemini HTTP 503: overloaded');
    expect(kit.llm.calls).toHaveLength(1);
    expect(kit.lark.calls).toHaveLength(1);
  });
});

describe('trong lúc AI tạm ngừng: nhóm đã báo không nhận thêm thông báo tự động nào', () => {
  it('không thẻ lỗi AI từng hội thoại, không nhắc lại, không từ khóa chuyển người / báo nhân viên / AI tự chuyển — handoff trong app vẫn có', async () => {
    const bot = await createBot({
      handoffReminderMin: 10,
      handoffKeywords: ['gặp nhân viên'],
      notifyKeywords: ['gọi lại'],
    });
    const loneBot = await createBot();
    const g = await group('Nhóm A', HOOK_A, [bot]);
    await group('Nhóm B', HOOK_B, [loneBot]);

    const first = await botConversation(bot);
    const firstOut = await outage(first);
    expect(sentTo()).toEqual([HOOK_A]);
    kit.lark.calls.length = 0;

    // Lỗi AI tiếp theo ⇒ không thẻ.
    const second = await botConversation(bot);
    expect((await outage(second)).created).toBe(true);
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
    expect(kit.llm.calls).toHaveLength(0);
    const keywordHandoff = await openHandoff(keywordConv.id);
    expect(keywordHandoff).toMatchObject({ autoResume: false, resolvedAt: null });
    // Nhắc lại của yêu cầu thật (kể cả lịch đã đặt từ trước) ⇒ không Lark.
    expect(kit.scheduler.reminders.map((r) => r.data.handoffId)).toContain(keywordHandoff!.id);
    expect(
      await processHandoffReminderJob(t.db, kit.deps, {
        conversationId: keywordConv.id,
        handoffId: keywordHandoff!.id,
      }),
    ).toBe(true);

    // AI tự chuyển vì nội dung (giảm giá) ⇒ không Lark.
    const contentConv = await botConversation(bot, 'Anh Nam');
    expect(
      (
        await escalateConversation(t.db, kit.deps, contentConv.id, {
          reasonCode: 'discount',
          summary: 'Khách xin giảm giá',
          createdBy: 'ai',
        })
      ).created,
    ).toBe(true);

    // Từ khóa "báo nhân viên, bot vẫn trả lời" ⇒ tin system trong app, không Lark.
    const notifyConv = await botConversation(bot, 'Cô Lan');
    expect(await notifyStaffKeyword(t.db, kit.deps, notifyConv.id, { keyword: 'gọi lại' })).toBe(true);

    expect(kit.lark.calls).toEqual([]);
    // Mỗi lần bỏ qua đều log (info) kèm nhóm + lý do: lỗi AI lần hai, từ khóa chuyển người + nhắc lại, AI tự chuyển,
    // từ khóa báo nhân viên; nhắc lại của handoff lỗi AI log riêng (không gửi nhóm nào).
    const groupLogs = suppressedLogs().filter((x) => 'larkGroupId' in x.obj);
    expect(groupLogs).toHaveLength(5);
    expect(groupLogs.every((x) => x.obj.larkGroupId === g.id)).toBe(true);
    expect(suppressedLogs().some((x) => x.obj.handoffId === firstOut.handoffId)).toBe(true);
    // Trong app vẫn đủ: handoff.created cho mọi lượt (kể cả nhắc lại).
    const created = kit.publisher.events.filter((e) => e.event === 'handoff.created').length;
    expect(created).toBeGreaterThanOrEqual(6);

    // Nhóm CHƯA báo (bot khác) vẫn nhận thẻ thường; lỗi AI đầu tiên tới nhóm đó ⇒ nhóm đó nhận một thẻ "AI tạm ngừng".
    const loneConv = await botConversation(loneBot);
    await escalateConversation(t.db, kit.deps, loneConv.id, {
      reasonCode: 'other',
      summary: 'Khách cần báo giá',
      createdBy: 'ai',
    });
    expect(sentTo()).toEqual([HOOK_B]);
    expect(titleOf(0)).toBe('🔔 Cần người xử lý');
    await outage(await botConversation(loneBot));
    await outage(await botConversation(loneBot));
    expect(kit.lark.calls).toHaveLength(2);
    expect(titleOf(1)).toBe(LARK_AI_OUTAGE_TITLE);
    expect(kit.lark.calls[1]!.url).toBe(HOOK_B);
  });

  it('bot "continue" (handoff đang mở, bot vẫn trả lời): lỗi AI / yêu cầu thật báo thêm ⇒ không Lark cho nhóm đã báo', async () => {
    const bot = await createBot({ aiHandoffMode: 'continue' });
    await group('Nhóm A', HOOK_A, [bot]);
    const conv = await botConversation(bot);
    await outage(conv);
    expect(kit.lark.calls).toHaveLength(1);
    const real = await escalateConversation(t.db, kit.deps, conv.id, {
      reasonCode: 'discount',
      summary: 'Khách xin giảm giá',
      createdBy: 'ai',
    });
    expect(real).toMatchObject({ created: false, staffNotified: true });
    await outage(conv);
    expect(kit.lark.calls).toHaveLength(1);
  });

  it('thẻ nhân viên bấm (nút trên banner — API gửi không có `automatic`) vẫn gửi tới nhóm đã báo', async () => {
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

describe('AI hoạt động lại ⇒ một thẻ "AI hoạt động lại" mỗi nhóm đã báo', () => {
  it('job tự trả lại: đợt quá ngắn ⇒ chưa báo; đủ lâu ⇒ một thẻ mỗi nhóm, xóa trạng thái, thông báo thường trở lại; lỗi lần hai báo lại một lần', async () => {
    const grouped = await createBot();
    const free = await createBot();
    const untouched = await createBot();
    await group('Nhóm A', HOOK_A, [grouped]);
    await group('Nhóm B', HOOK_B, [grouped]);
    await group('Nhóm C', HOOK_C, [untouched]);
    const a = await botConversation(grouped);
    const b = await botConversation(free);
    await Promise.all([outage(a), outage(b), outage(await botConversation(grouped))]);
    expect(sentTo()).toEqual([HOOK_A, HOOK_B, LARK_URL].sort());
    kit.lark.calls.length = 0;

    // AI gọi thử được nhưng đợt tạm ngừng mới 1 phút ⇒ chưa báo "hoạt động lại" (hội thoại vẫn được trả lại cho bot).
    kit.llm.impl = async () => noReply();
    clock += 60_000;
    const early = await resumeAiOutageHandoffs(t.db, kit.deps);
    expect(early.resumed).toBe(3);
    expect(early.larkRecovered).toBeUndefined();
    expect(kit.lark.calls).toEqual([]);
    expect(await claimRows()).toHaveLength(3);

    // AI vẫn lỗi lúc đủ lâu ⇒ không báo.
    clock += AI_OUTAGE_LARK_MIN_MS;
    kit.llm.impl = async () => {
      throw new LlmError(BILLING, false, 402);
    };
    expect((await resumeAiOutageHandoffs(t.db, kit.deps)).probeFailed).toEqual(['gemini-default']);
    expect(kit.lark.calls).toEqual([]);
    expect(await claimRows()).toHaveLength(3);

    // AI chạy lại ⇒ đúng một thẻ cho mỗi nhóm đã báo (không gửi nhóm C chưa từng báo), trạng thái xóa.
    kit.llm.impl = async () => noReply();
    const ok = await resumeAiOutageHandoffs(t.db, kit.deps);
    expect(ok).toMatchObject({ candidates: 0, larkRecovered: 3, probedOk: ['gemini-default'] });
    expect(sentTo()).toEqual([HOOK_A, HOOK_B, LARK_URL].sort());
    kit.lark.calls.forEach((_, i) => expect(titleOf(i)).toBe(LARK_AI_RECOVERED_TITLE));
    expect(await claimRows()).toEqual([]);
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

    // Đợt lỗi thứ hai ⇒ lại đúng một thẻ mỗi nhóm.
    await Promise.all([outage(await botConversation(grouped)), outage(await botConversation(grouped))]);
    expect(sentTo()).toEqual([HOOK_A, HOOK_B]);
    kit.lark.calls.forEach((_, i) => expect(titleOf(i)).toBe(LARK_AI_OUTAGE_TITLE));
  });

  it('nút "Bật lại AI" (manual) ⇒ báo ngay, không chờ AI_OUTAGE_LARK_MIN_MS', async () => {
    const bot = await createBot();
    await group('Nhóm A', HOOK_A, [bot]);
    await outage(await botConversation(bot));
    kit.lark.calls.length = 0;
    kit.llm.impl = async () => noReply();
    const r = await resumeAiOutageHandoffs(t.db, kit.deps, { manual: true, probeGapMs: 0 });
    expect(r.larkRecovered).toBe(1);
    expect(sentTo()).toEqual([HOOK_A]);
    expect(titleOf(0)).toBe(LARK_AI_RECOVERED_TITLE);
    expect(await claimRows()).toEqual([]);
  });

  it('nhóm có nhiều model lỗi: chỉ báo "hoạt động lại" khi MỌI model đã lỗi gọi thử được', async () => {
    const def = await createBot();
    const other = await createBot({ model: 'gemini-khac' });
    await group('Nhóm A', HOOK_A, [def, other]);
    await outage(await botConversation(def));
    await outage(await botConversation(other));
    expect(kit.lark.calls).toHaveLength(1);
    kit.lark.calls.length = 0;
    clock += AI_OUTAGE_LARK_MIN_MS + 60_000;
    kit.llm.impl = async (req) => {
      if (req.model === 'gemini-khac') throw new LlmError('Gemini HTTP 503: overloaded', true, 503);
      return noReply();
    };
    expect((await resumeAiOutageHandoffs(t.db, kit.deps)).larkRecovered).toBeUndefined();
    expect(kit.lark.calls).toEqual([]);
    kit.llm.impl = async () => noReply();
    expect((await resumeAiOutageHandoffs(t.db, kit.deps)).larkRecovered).toBe(1);
    expect(sentTo()).toEqual([HOOK_A]);
  });

  it('model đã lỗi giờ hỏng vì lỗi KHÔNG phải AI ngừng (404 sai tên model) ⇒ coi như hết đợt, nhóm không im lặng mãi', async () => {
    const bot = await createBot({ model: 'gemini-cu' });
    await group('Nhóm A', HOOK_A, [bot]);
    await outage(await botConversation(bot));
    kit.lark.calls.length = 0;
    clock += AI_OUTAGE_LARK_MIN_MS + 60_000;
    kit.llm.impl = async () => {
      throw new LlmError('Gemini HTTP 404: models/gemini-cu is not found', false, 404);
    };
    const r = await resumeAiOutageHandoffs(t.db, kit.deps);
    expect(r).toMatchObject({ resumed: 0, probeFailed: ['gemini-cu'], larkRecovered: 1 });
    expect(sentTo()).toEqual([HOOK_A]);
    expect(titleOf(0)).toBe(LARK_AI_RECOVERED_TITLE);
  });
});

describe('gửi thẻ "AI tạm ngừng" lỗi', () => {
  it('Lark lỗi sau khi nhận quyền ⇒ gỡ trạng thái (không im lặng), lần lỗi AI sau báo lại; chuyển người không hỏng', async () => {
    const bot = await createBot();
    await group('Nhóm A', HOOK_A, [bot]);
    kit.lark.status = 500;
    const first = await outage(await botConversation(bot));
    expect(first.created).toBe(true);
    expect(kit.lark.calls).toHaveLength(1);
    expect(await claimRows()).toEqual([]);
    expect(warns.map((w) => w.msg)).toContain('Không gửi được thẻ Lark "AI tạm ngừng"');

    kit.lark.status = 200;
    await outage(await botConversation(bot));
    expect(kit.lark.calls).toHaveLength(2);
    expect(titleOf(1)).toBe(LARK_AI_OUTAGE_TITLE);
    expect(await claimRows()).toHaveLength(1);
    // Đã báo được ⇒ lần sau im lặng.
    await outage(await botConversation(bot));
    expect(kit.lark.calls).toHaveLength(2);
  });
});
