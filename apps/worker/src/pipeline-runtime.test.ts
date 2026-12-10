import { noopPublisher, systemErrorDepsFromAi, type CredentialsCipher } from '@dezon/core';
import type { Db } from '@dezon/db';
import { describe, expect, it, vi } from 'vitest';
import { buildAiRuntimeDeps, type BuildAiDepsInput } from './ai/runtime';
import { buildSystemErrorDeps, checkLarkErrorGroup } from './pipeline-runtime';

const cipher = { encryptJson: vi.fn(), decryptJson: vi.fn() } as unknown as CredentialsCipher;
const fixedNow = new Date('2026-12-10T03:00:00.000Z');
const ctx = { now: () => fixedNow, signUrl: async (k: string) => k, policy: {} } as never;
const sysLogger = () => ({ warn: vi.fn(), info: vi.fn() });

describe('buildSystemErrorDeps', () => {
  it('APP_URL, cipher, đồng hồ của pipeline; không có fetch thì không đặt', () => {
    const logger = sysLogger();
    const deps = buildSystemErrorDeps({ APP_URL: 'https://inbox.dezon.vn' }, { cipher, ctx }, logger);
    expect(deps.appUrl).toBe('https://inbox.dezon.vn');
    expect(deps.cipher).toBe(cipher);
    expect(deps.logger).toBe(logger);
    expect(deps.now?.()).toEqual(fixedNow);
    expect('fetch' in deps).toBe(false);
  });

  it('pipeline có fetch ⇒ dùng chung', () => {
    const fetch = vi.fn() as unknown as typeof globalThis.fetch;
    const deps = buildSystemErrorDeps(
      { APP_URL: 'http://localhost:3100' },
      { cipher, ctx, fetch },
      sysLogger(),
    );
    expect(deps.fetch).toBe(fetch);
  });

  it('đường AI (systemErrorDepsFromAi) cùng APP_URL và cipher với pipeline', () => {
    const env: BuildAiDepsInput['env'] = {
      AI_PROVIDER: 'gemini',
      GEMINI_API_KEY: undefined,
      GEMINI_MODEL: 'gemini-2.5-flash',
      AI_MIN_CONFIDENCE: 0.6,
      APP_URL: 'https://inbox.dezon.vn',
      HANDOFF_ESCALATE_AFTER_MIN: 15,
      LARK_WEBHOOK_URL: undefined,
      LARK_WEBHOOK_SECRET: undefined,
    };
    const built = buildAiRuntimeDeps({
      env,
      pipeline: { publisher: noopPublisher, ctx, storage: {} as never, cipher, connectors: {} },
      scheduler: {} as never,
      redis: {} as never,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    });
    // AI tắt (thiếu key) vẫn có deps đầy đủ: job tự trả lại / báo AI tạm ngừng dùng được.
    const fromAi = systemErrorDepsFromAi(built.deps);
    const fromPipeline = buildSystemErrorDeps(env, { cipher, ctx }, sysLogger());
    expect(fromAi.appUrl).toBe(fromPipeline.appUrl);
    expect(fromAi.cipher).toBe(fromPipeline.cipher);
  });
});

describe('checkLarkErrorGroup', () => {
  const db = {} as Db;

  it('đã cấu hình ⇒ true, log info', async () => {
    const logger = sysLogger();
    const getConfig = vi.fn(async () => ({ webhookUrl: 'https://open.larksuite.com/x', secret: null }));
    await expect(checkLarkErrorGroup(db, cipher, logger, getConfig)).resolves.toBe(true);
    expect(getConfig).toHaveBeenCalledWith(db, cipher);
    expect(logger.info).toHaveBeenCalledOnce();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('chưa cấu hình ⇒ false, warn một lần', async () => {
    const logger = sysLogger();
    await expect(checkLarkErrorGroup(db, cipher, logger, async () => null)).resolves.toBe(false);
    expect(logger.warn).toHaveBeenCalledOnce();
  });

  it('đọc cấu hình lỗi ⇒ không ném, warn', async () => {
    const logger = sysLogger();
    const getConfig = vi.fn(async () => {
      throw new Error('mất kết nối Postgres');
    });
    await expect(checkLarkErrorGroup(db, cipher, logger, getConfig)).resolves.toBe(false);
    expect(logger.warn).toHaveBeenCalledOnce();
  });
});
