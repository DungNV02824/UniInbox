// Sticker / GIF của khách: không thành "ảnh khách gửi", chỉ có sticker thì bot im lặng — áp dụng cho mọi bot/page.
// Postgres thật (Testcontainers), kho/LLM giả.
import { aiRuns, chatbots, handoffs, messages, type ChannelAccount, type Conversation } from '@dezon/db';
import type { MessageAttachment } from '@dezon/shared';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { listAiMissedReplies, resumeAiOutageHandoff } from '../src/ai/auto-resume';
import { previewChatbotReengage } from '../src/ai/reengage';
import { LlmError } from '../src/ai/llm';
import { AI_SKIP_REACTION_ONLY, maybeScheduleChatbotReply, processAiReplyJob } from '../src/ai/runtime';
import { isReactionOnlyMessage, loadPendingMessages, reactionOnlyMessageSql } from '../src/ai/turn-input';
import { createAiKit, type AiTestKit } from './helpers/ai-fakes';
import {
  addMessage,
  ago,
  createChannel,
  createConversation,
  makeCtx,
  startTestDb,
  type TestDb,
} from './inbox-fixtures';

const MIN = 60_000;
const ctx = makeCtx();
const sticker: MessageAttachment = { type: 'sticker', storage_key: 'st.png', mime: 'image/png' };
const gif: MessageAttachment = { type: 'image', storage_key: 'a.gif', mime: 'image/gif' };
const photo: MessageAttachment = { type: 'image', storage_key: 'p.jpg', mime: 'image/jpeg' };

let t: TestDb;
let pageA: ChannelAccount;
let pageB: ChannelAccount;
let kit: AiTestKit;

beforeAll(async () => {
  t = await startTestDb();
  pageA = await createChannel(t.db, { displayName: 'Page A' });
  pageB = await createChannel(t.db, { displayName: 'Page B' });
});
afterAll(async () => {
  await t?.stop();
});
beforeEach(async () => {
  kit = createAiKit(ctx);
  await kit.storage.put('p.jpg', Buffer.from([1, 2, 3]), 'image/jpeg');
});

async function conversation(
  channel: ChannelAccount,
  lastMs = 0,
  botValues: Partial<typeof chatbots.$inferInsert> = {},
): Promise<Conversation> {
  const [bot] = await t.db
    .insert(chatbots)
    .values({ name: `Bot ${Math.random().toString(36).slice(2, 8)}`, ...botValues })
    .returning();
  return createConversation(t.db, {
    channel,
    contactName: 'Chị Mai',
    chatbotId: bot!.id,
    aiMode: 'auto',
    lastCustomerMessageAt: ago(lastMs),
  });
}
const runs = (conv: Conversation) => t.db.select().from(aiRuns).where(eq(aiRuns.conversationId, conv.id));
const botMessages = async (conv: Conversation) =>
  (await t.db.select().from(messages).where(eq(messages.conversationId, conv.id))).filter(
    (m) => m.senderType === 'bot',
  );
const promptText = () =>
  kit.llm.calls[0]!.contents.flatMap((c) => c.parts.map((p) => ('text' in p ? p.text : ''))).join('\n');
const inlineImages = () =>
  kit.llm.calls[0]!.contents.flatMap((c) => c.parts.filter((p) => 'inlineImage' in p)).length;

describe('khách chỉ gửi sticker / GIF', () => {
  it.each([
    ['sticker, page A', () => pageA, [sticker]],
    ['sticker, page B (bot khác)', () => pageB, [sticker]],
    ['GIF', () => pageA, [gif]],
  ] as [string, () => ChannelAccount, MessageAttachment[]][])(
    '%s ⇒ không gọi AI, không trả lời, tin coi như đã xử lý',
    async (_name, channel, attachments) => {
      const conv = await conversation(channel());
      const id = await addMessage(t.db, conv, { text: null, attachments, sentAt: new Date() });
      const out = await processAiReplyJob(t.db, kit.deps, conv.id);
      expect(out).toMatchObject({ status: 'skipped', reason: AI_SKIP_REACTION_ONLY });
      expect(kit.llm.calls).toHaveLength(0);
      expect(kit.scheduler.outbound).toEqual([]);
      expect(await botMessages(conv)).toEqual([]);
      expect(await runs(conv)).toEqual([
        expect.objectContaining({
          decision: 'no_reply',
          triggerMessageIds: [id],
          error: AI_SKIP_REACTION_ONLY,
        }),
      ]);
      expect(await loadPendingMessages(t.db, conv.id)).toEqual([]);
    },
  );

  it('không hiện "đang soạn tin" sớm cho sticker; tin chữ thì vẫn hiện', async () => {
    const typing = () => kit.publisher.events.filter((e) => e.event === 'ai.typing').length;
    const conv = await conversation(pageA);
    await addMessage(t.db, conv, { text: null, attachments: [sticker], sentAt: new Date() });
    await maybeScheduleChatbotReply(t.db, kit.redis, kit.scheduler, conv.id, new Date(), kit.deps);
    await new Promise((r) => setTimeout(r, 300));
    expect(typing()).toBe(0);
    await addMessage(t.db, conv, { text: 'Giá sao ạ?', sentAt: new Date() });
    await maybeScheduleChatbotReply(t.db, kit.redis, kit.scheduler, conv.id, new Date(), kit.deps);
    await expect.poll(typing).toBe(1);
  });

  it('khách hỏi tiếp sau sticker ⇒ bot trả lời, lịch sử ghi sticker chứ không ghi ảnh', async () => {
    const conv = await conversation(pageA);
    await addMessage(t.db, conv, { text: null, attachments: [sticker], sentAt: ago(5000) });
    await processAiReplyJob(t.db, kit.deps, conv.id);
    await addMessage(t.db, conv, { text: 'Mẫu này bao nhiêu ạ?', sentAt: new Date() });
    expect(await processAiReplyJob(t.db, kit.deps, conv.id)).toMatchObject({ decision: 'reply' });
    expect(kit.llm.calls).toHaveLength(1);
    expect(promptText()).toContain('[Khách] [Khách gửi sticker]');
    expect(promptText()).not.toContain('ảnh/tệp');
  });
});

describe('sticker / GIF đi cùng tin khác', () => {
  it('chữ + sticker ⇒ vẫn trả lời, AI chỉ thấy chữ "[Khách gửi sticker]", không có ảnh', async () => {
    const conv = await conversation(pageA);
    await addMessage(t.db, conv, { text: 'Giá sao ạ?', sentAt: ago(2000) });
    await addMessage(t.db, conv, { text: null, attachments: [sticker], sentAt: ago(1000) });
    expect(await processAiReplyJob(t.db, kit.deps, conv.id)).toMatchObject({ decision: 'reply' });
    expect(promptText()).toContain('[Khách] [Khách gửi sticker]');
    expect(promptText()).not.toContain('ảnh/tệp');
    expect(inlineImages()).toBe(0);
  });

  it('ảnh thật + sticker + GIF ⇒ chỉ ảnh thật được gửi cho AI và được đánh số', async () => {
    const conv = await conversation(pageA);
    await addMessage(t.db, conv, { text: null, attachments: [sticker], sentAt: ago(3000) });
    await addMessage(t.db, conv, { text: null, attachments: [gif], sentAt: ago(2000) });
    await addMessage(t.db, conv, { text: null, attachments: [photo], sentAt: ago(1000) });
    expect(await processAiReplyJob(t.db, kit.deps, conv.id)).toMatchObject({ decision: 'reply' });
    expect(promptText()).toContain('[Khách] [gửi 1 ảnh/tệp: ảnh 1]');
    expect(promptText()).toContain('[Khách] [Khách gửi ảnh động GIF]');
    expect(inlineImages()).toBe(1);
  });
});

describe('sticker không che tin chữ cũ chưa ai trả lời', () => {
  it("hỏi lúc AI lỗi (bot 'continue'), 5 phút sau thả sticker ⇒ AI chạy lại vẫn trả lời câu hỏi", async () => {
    const conv = await conversation(pageA, 0, { aiHandoffMode: 'continue' });
    const ask = await addMessage(t.db, conv, {
      text: 'Giá bao nhiêu ạ?',
      sentAt: ago(10 * MIN),
      createdAt: ago(10 * MIN),
    });
    kit.llm.impl = async () => {
      throw new LlmError('Gemini HTTP 402: Your prepayment credits are depleted.', false, 402);
    };
    expect(await processAiReplyJob(t.db, kit.deps, conv.id)).toMatchObject({ decision: 'error' });
    await addMessage(t.db, conv, {
      text: null,
      attachments: [sticker],
      sentAt: ago(5 * MIN),
      createdAt: ago(5 * MIN),
    });
    expect(await processAiReplyJob(t.db, kit.deps, conv.id)).toMatchObject({ reason: AI_SKIP_REACTION_ONLY });

    const [handoff] = await t.db.select().from(handoffs).where(eq(handoffs.conversationId, conv.id));
    const out = await resumeAiOutageHandoff(
      t.db,
      kit.deps,
      { handoffId: handoff!.id, conversationId: conv.id },
      0,
      { manual: true },
    );
    expect(out).toMatchObject({ resumed: true, kicked: true });
    expect((await loadPendingMessages(t.db, conv.id)).map((m) => m.id)).toEqual([ask]);
  });

  it('câu hỏi quá 24 giờ chưa xử lý, nay thả sticker ⇒ vẫn trong danh sách "Tái chăm sóc"', async () => {
    const conv = await conversation(pageA, 10 * MIN);
    await addMessage(t.db, conv, {
      text: 'Còn mẫu này không?',
      sentAt: ago(30 * 60 * MIN),
      createdAt: ago(30 * 60 * MIN),
    });
    await addMessage(t.db, conv, {
      text: null,
      attachments: [sticker],
      sentAt: ago(10 * MIN),
      createdAt: ago(10 * MIN),
    });
    expect(await processAiReplyJob(t.db, kit.deps, conv.id)).toMatchObject({ reason: AI_SKIP_REACTION_ONLY });
    const preview = await previewChatbotReengage(t.db, ctx, conv.chatbotId!, 3, {
      pending: async () => new Set<string>(),
    });
    expect(preview.eligible).toMatchObject([{ conversationId: conv.id, waitingMessages: 1 }]);
  });
});

describe('danh sách khách bị bỏ sót', () => {
  it('chỉ có sticker ⇒ không tính; có chữ ⇒ vẫn tính', async () => {
    const onlySticker = await conversation(pageA, 20 * MIN);
    await addMessage(t.db, onlySticker, { text: null, attachments: [sticker], sentAt: ago(20 * MIN) });
    const withText = await conversation(pageA, 20 * MIN);
    await addMessage(t.db, withText, { text: 'Còn hàng không?', sentAt: ago(21 * MIN) });
    await addMessage(t.db, withText, { text: null, attachments: [sticker], sentAt: ago(20 * MIN) });

    const missed = (await listAiMissedReplies(t.db, ctx, new Date())).items.map((i) => i.conversationId);
    expect(missed).toContain(withText.id);
    expect(missed).not.toContain(onlySticker.id);

    const queue = { pending: async () => new Set<string>() };
    const preview = (c: Conversation) => previewChatbotReengage(t.db, ctx, c.chatbotId!, 1, queue);
    expect((await preview(onlySticker)).eligible).toEqual([]);
    expect((await preview(withText)).eligible).toMatchObject([{ waitingMessages: 1 }]);
  });

  it('điều kiện SQL khớp isReactionOnlyMessage', async () => {
    const conv = await conversation(pageB);
    const cases: [string | null, MessageAttachment[]][] = [
      [null, [sticker]],
      [' \n', [gif]],
      ['[Nhãn dán]', []],
      ['Đẹp', [sticker]],
      [null, [sticker, photo]],
      [null, [photo]],
      [null, []],
      ['ok', []],
    ];
    for (const [text, attachments] of cases) {
      const id = await addMessage(t.db, conv, { text, attachments, sentAt: new Date() });
      const [row] = await t.db
        .select({ sql: reactionOnlyMessageSql('messages') })
        .from(messages)
        .where(eq(messages.id, id));
      expect([text, attachments, row!.sql]).toEqual([
        text,
        attachments,
        isReactionOnlyMessage({ text, attachments }),
      ]);
    }
  });
});
