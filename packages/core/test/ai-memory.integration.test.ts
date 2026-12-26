// Trí nhớ của bot: hồ sơ khách + tin cũ ngoài CHATBOT_HISTORY_LIMIT tin cuối vẫn tới được model.
import { chatbots, contacts, messages } from '@dezon/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CHATBOT_HISTORY_LIMIT } from '../src/ai/prompt';
import { processAiReplyJob } from '../src/ai/runtime';
import { putAiSettings } from '../src/ai/settings';
import { loadTurnHistory } from '../src/ai/turn-input';
import { createAiKit, llmReply } from './helpers/ai-fakes';
import {
  addMessage,
  ago,
  createChannel,
  createConversation,
  makeCtx,
  startTestDb,
  type TestDb,
} from './inbox-fixtures';

let t: TestDb;
beforeAll(async () => {
  t = await startTestDb();
}, 180_000);
afterAll(async () => {
  await t?.stop();
});

describe('trí nhớ hội thoại', () => {
  it('hội thoại dài: tin mở đầu, câu trả lời cũ và SĐT đã lưu vẫn nằm trong prompt', async () => {
    await putAiSettings(t.db, t.admin.id, { enabled: true });
    const channel = await createChannel(t.db);
    const [bot] = await t.db
      .insert(chatbots)
      .values({ name: 'Bot nhớ', instructions: 'Xưng em.', isActive: true })
      .returning();
    const conv = await createConversation(t.db, {
      channel,
      chatbotId: bot!.id,
      aiMode: 'auto',
      lastCustomerMessageAt: new Date(),
    });
    await t.db
      .update(contacts)
      .set({
        phone: '0900000001',
        phoneSource: 'ai',
        profileFields: {
          khu_vuc: {
            label: 'Khu vực',
            value: 'Tân Phú',
            source: 'user',
            updatedAt: new Date().toISOString(),
          },
        },
      })
      .where(eq(contacts.id, conv.contactId));

    const total = CHATBOT_HISTORY_LIMIT + 20;
    const at = (i: number) => ago((total + 5 - i) * 1_000);
    await addMessage(t.db, conv, { sentAt: at(0), text: 'Nhà 3 tầng, đất 57m2' });
    await addMessage(t.db, conv, { sentAt: at(1), senderType: 'bot', text: 'Ngân sách khoảng bao nhiêu ạ?' });
    await addMessage(t.db, conv, { sentAt: at(2), text: 'tầm 2 tỷ' });
    await t.db.insert(messages).values(
      Array.from({ length: total - 3 }, (_, k) => ({
        conversationId: conv.id,
        channelAccountId: conv.channelAccountId,
        senderType: 'bot' as const,
        text: `Lời bot ${k}`,
        sentAt: at(k + 3),
      })),
    );
    await addMessage(t.db, conv, { sentAt: ago(1_000), text: 'Báo giá giúp mình' });

    const { history, memory } = await loadTurnHistory(t.db, conv.id, []);
    expect(history).toHaveLength(CHATBOT_HISTORY_LIMIT);
    expect(memory.earlier.map((m) => m.text)).toEqual([
      'Nhà 3 tầng, đất 57m2',
      'Ngân sách khoảng bao nhiêu ạ?',
      'tầm 2 tỷ',
    ]);

    const kit = createAiKit(makeCtx());
    kit.llm.impl = async () => llmReply(['Dạ em gửi ạ']);
    expect(await processAiReplyJob(t.db, kit.deps, conv.id)).toMatchObject({ decision: 'reply' });
    const prompt = JSON.stringify(kit.llm.calls[0]!.contents);
    for (const s of [
      '57m2',
      'tầm 2 tỷ',
      '0900000001',
      'Tân Phú',
      'nhân viên đã xác nhận',
      '- Ngân sách khoảng bao nhiêu ạ?',
    ]) {
      expect(prompt).toContain(s);
    }
  });

  it('hội thoại ngắn: không có phần rút gọn', async () => {
    const channel = await createChannel(t.db);
    const conv = await createConversation(t.db, { channel });
    await addMessage(t.db, conv, { sentAt: ago(5_000), text: 'Chào shop' });
    const { memory, history } = await loadTurnHistory(t.db, conv.id, []);
    expect(history).toHaveLength(1);
    expect(memory).toEqual({ facts: [], earlier: [], asked: [] });
  });
});
