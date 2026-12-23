// Thẻ Lark "Khách để lại SĐT" khi hội thoại đang chờ người (notifyPendingHumanPhone). Postgres thật (Testcontainers),
// Lark giả.
import { chatbots, handoffs, larkGroupChatbots, larkGroups, type ChannelAccount, type Chatbot } from '@dezon/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { escalateConversation } from '../src/ai/escalate';
import { AUTO_CLAIM_HANDOFF_SUMMARY_PREFIX } from '../src/ai/handoff-claim';
import { LARK_PENDING_PHONE_TITLE, notifyPendingHumanPhone } from '../src/ai/pending-phone-lark';
import { createAiKit, LARK_URL } from './helpers/ai-fakes';
import { addMessage, ago, createChannel, createConversation, makeCtx, startTestDb, type TestDb } from './inbox-fixtures';

let t: TestDb;
let channel: ChannelAccount;
const ctx = makeCtx();
const SEC = 1000;

beforeAll(async () => {
  t = await startTestDb();
  channel = await createChannel(t.db, { displayName: 'Dezon' });
});

afterAll(async () => {
  await t?.stop();
});

async function createBot(): Promise<Chatbot> {
  const [bot] = await t.db
    .insert(chatbots)
    .values({ name: `Bot ${Math.random().toString(36).slice(2, 8)}` })
    .returning();
  return bot!;
}

/** Hội thoại bot vừa tự chuyển người (loại "hệ thống tự chuyển" ⇒ không có thẻ lúc chuyển). */
async function autoClaimedConversation(bot: Chatbot) {
  const conv = await createConversation(t.db, {
    channel,
    contactName: 'Phạm Ngọc Bảo Duy',
    chatbotId: bot.id,
    aiMode: 'auto',
    lastCustomerMessageAt: new Date(),
  });
  await addMessage(t.db, conv, { sentAt: ago(120 * SEC), text: 'Làm thế nào để đăng ký thành viên?' });
  const kit = createAiKit(ctx);
  const res = await escalateConversation(t.db, kit.deps, conv.id, {
    reasonCode: 'other',
    summary: `${AUTO_CLAIM_HANDOFF_SUMMARY_PREFIX} Bot đã nhắn: bộ phận kinh doanh sẽ liên hệ`,
    createdBy: 'ai',
  });
  expect(res.created).toBe(true);
  expect(kit.lark.calls).toHaveLength(0);
  return conv;
}

const cardText = (body: Record<string, unknown>) => JSON.stringify(body);
const cardTitle = (body: Record<string, unknown>) =>
  (body.card as { header: { title: { content: string } } }).header.title.content;

describe('thẻ Lark "Khách để lại SĐT" khi đang chờ người', () => {
  it('khách gửi SĐT sau khi hệ thống tự chuyển ⇒ thẻ có SĐT + tin; cùng SĐT lần sau không báo lại; SĐT mới thì báo', async () => {
    const bot = await createBot();
    const conv = await autoClaimedConversation(bot);
    const kit = createAiKit(ctx);
    // Tin khách nhắn thêm SAU lúc chuyển người.
    const base = Date.now();
    const after = (s: number) => new Date(base + s * SEC);

    const noPhone = await addMessage(t.db, conv, { sentAt: after(1), text: 'Mình bên mạnh trinh music & arts' });
    expect(await notifyPendingHumanPhone(t.db, kit.deps, { conversationId: conv.id, messageId: noPhone })).toEqual({
      notified: false,
      reason: 'no_phone',
    });

    const withPhone = await addMessage(t.db, conv, { sentAt: after(2), text: 'zalo - 0909904866' });
    expect(await notifyPendingHumanPhone(t.db, kit.deps, { conversationId: conv.id, messageId: withPhone })).toEqual({
      notified: true,
      phones: ['0909904866'],
    });
    expect(kit.lark.calls).toHaveLength(1);
    expect(kit.lark.calls[0]!.url).toBe(LARK_URL);
    expect(cardTitle(kit.lark.calls[0]!.body)).toBe(LARK_PENDING_PHONE_TITLE);
    const text = cardText(kit.lark.calls[0]!.body);
    expect(text).toContain('0909904866');
    expect(text).toContain('Phạm Ngọc Bảo Duy');
    expect(text).toContain(`https://inbox.test/inbox/${conv.id}`);

    const samePhone = await addMessage(t.db, conv, { sentAt: after(3), text: 'sđt 0909 904 866 nhé' });
    expect(await notifyPendingHumanPhone(t.db, kit.deps, { conversationId: conv.id, messageId: samePhone })).toEqual({
      notified: false,
      reason: 'already_notified',
    });
    // Tin có cả SĐT đã báo lẫn SĐT mới ⇒ chỉ báo SĐT mới.
    const otherPhone = await addMessage(t.db, conv, {
      sentAt: after(4),
      text: 'Hoặc gọi 0909904866 / 0912 345 678',
    });
    expect(await notifyPendingHumanPhone(t.db, kit.deps, { conversationId: conv.id, messageId: otherPhone })).toEqual({
      notified: true,
      phones: ['0912345678'],
    });
    expect(kit.lark.calls).toHaveLength(2);
  });

  it('gửi vào nhóm Lark riêng của bot (không nhóm chung)', async () => {
    const bot = await createBot();
    const groupUrl = 'https://open.larksuite.test/open-apis/bot/v2/hook/kh-alo-dezon';
    const [group] = await t.db
      .insert(larkGroups)
      .values({ name: `KH ${bot.name}`, webhookUrl: groupUrl })
      .returning();
    await t.db.insert(larkGroupChatbots).values({ larkGroupId: group!.id, chatbotId: bot.id });
    const conv = await autoClaimedConversation(bot);
    const kit = createAiKit(ctx);
    const id = await addMessage(t.db, conv, { sentAt: ago(10 * SEC), text: '0909904866' });
    await notifyPendingHumanPhone(t.db, kit.deps, { conversationId: conv.id, messageId: id });
    expect(kit.lark.calls.map((c) => c.url)).toEqual([groupUrl]);
  });

  it('đã có người "Nhận xử lý" / không có handoff mở / hội thoại không chờ người / tin không phải của khách ⇒ không báo', async () => {
    const bot = await createBot();
    const kit = createAiKit(ctx);

    const acked = await autoClaimedConversation(bot);
    await t.db.update(handoffs).set({ acknowledgedAt: new Date() }).where(eq(handoffs.conversationId, acked.id));
    const m1 = await addMessage(t.db, acked, { sentAt: ago(10 * SEC), text: '0909904866' });
    expect(await notifyPendingHumanPhone(t.db, kit.deps, { conversationId: acked.id, messageId: m1 })).toMatchObject({
      reason: 'acknowledged',
    });

    const open = await createConversation(t.db, { channel, chatbotId: bot.id, aiMode: 'auto' });
    const m2 = await addMessage(t.db, open, { sentAt: ago(10 * SEC), text: '0909904866' });
    expect(await notifyPendingHumanPhone(t.db, kit.deps, { conversationId: open.id, messageId: m2 })).toMatchObject({
      reason: 'not_pending_human',
    });

    const noHandoff = await createConversation(t.db, { channel, status: 'pending_human', aiMode: 'off' });
    const m3 = await addMessage(t.db, noHandoff, { sentAt: ago(10 * SEC), text: '0909904866' });
    expect(
      await notifyPendingHumanPhone(t.db, kit.deps, { conversationId: noHandoff.id, messageId: m3 }),
    ).toMatchObject({ reason: 'no_open_handoff' });

    const pending = await autoClaimedConversation(bot);
    const m4 = await addMessage(t.db, pending, { sentAt: ago(10 * SEC), text: '0909904866', senderType: 'agent' });
    expect(await notifyPendingHumanPhone(t.db, kit.deps, { conversationId: pending.id, messageId: m4 })).toMatchObject(
      { reason: 'not_customer_message' },
    );

    expect(kit.lark.calls).toHaveLength(0);
  });

  it('SĐT khách gửi TRƯỚC lúc chuyển người không tính là đã báo (lần chuyển này chưa ai biết)', async () => {
    const bot = await createBot();
    const conv = await createConversation(t.db, {
      channel,
      chatbotId: bot.id,
      aiMode: 'auto',
      lastCustomerMessageAt: new Date(),
    });
    await addMessage(t.db, conv, { sentAt: ago(600 * SEC), text: 'số mình 0909904866' });
    const kit = createAiKit(ctx);
    await escalateConversation(t.db, kit.deps, conv.id, {
      reasonCode: 'other',
      summary: `${AUTO_CLAIM_HANDOFF_SUMMARY_PREFIX} Bot đã nhắn: …`,
      createdBy: 'ai',
    });
    const id = await addMessage(t.db, conv, { sentAt: new Date(Date.now() + SEC), text: 'zalo 0909904866' });
    expect(await notifyPendingHumanPhone(t.db, kit.deps, { conversationId: conv.id, messageId: id })).toMatchObject({
      notified: true,
    });
    expect(kit.lark.calls).toHaveLength(1);
  });
});
