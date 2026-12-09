import { describe, expect, it } from 'vitest';
import { aiOutageTargetKey, normalizeLarkWebhookUrl } from './ai-outage-claims';

const HOOK = 'https://open.larksuite.com/open-apis/bot/v2/hook/0f6c9a2e-AbCd';

describe('aiOutageTargetKey — khóa trạng thái "AI tạm ngừng" theo webhook', () => {
  it('cùng webhook (khác khoảng trắng, / cuối, #hash, chữ hoa host) ⇒ cùng khóa', () => {
    const key = aiOutageTargetKey(HOOK);
    expect(key).toMatch(/^wh-[0-9a-f]{32}$/);
    expect(aiOutageTargetKey(`  ${HOOK}/ `)).toBe(key);
    expect(aiOutageTargetKey(`${HOOK}#x`)).toBe(key);
    expect(aiOutageTargetKey(HOOK.replace('open.larksuite.com', 'OPEN.LarkSuite.com'))).toBe(key);
    expect(normalizeLarkWebhookUrl(`${HOOK}/`)).toBe(HOOK);
  });

  it('webhook khác (kể cả khác chữ hoa-thường của token) ⇒ khác khóa; khóa không chứa URL', () => {
    expect(aiOutageTargetKey(`${HOOK}x`)).not.toBe(aiOutageTargetKey(HOOK));
    expect(aiOutageTargetKey(HOOK.replace('AbCd', 'abcd'))).not.toBe(aiOutageTargetKey(HOOK));
    expect(aiOutageTargetKey(HOOK)).not.toContain('hook');
  });

  it('chuỗi không phải URL ⇒ chỉ trim', () => {
    expect(normalizeLarkWebhookUrl('  khong-phai-url ')).toBe('khong-phai-url');
    expect(aiOutageTargetKey('khong-phai-url')).toBe(aiOutageTargetKey(' khong-phai-url '));
  });
});
