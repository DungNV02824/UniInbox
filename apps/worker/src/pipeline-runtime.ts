// Khởi tạo phụ thuộc của pipeline inbound/outbound cho worker: DB, S3, cipher, connector, realtime.
import {
  createMessengerConnector,
  createS3Storage,
  getLarkErrorConfig,
  maybeScheduleChatbotReply,
  notifyPendingHumanPhoneSafe,
  safeErrorMessage,
  type ChannelConnector,
  type CustomerMessageStoredEvent,
  type CredentialsCipher,
  type MediaStorage,
  type PipelineDeps,
  type RealtimePublisher,
  type SystemErrorDeps,
  type SystemErrorLogger,
} from '@dezon/core';
import { createDb, type Db } from '@dezon/db';
import type { ChannelType } from '@dezon/shared';
import { decryptJson, encryptJson, parseEncryptionKey, type Env } from '@dezon/shared/server';
import { Emitter } from '@socket.io/redis-emitter';
import type { Redis } from 'ioredis';
import {
  createAiRuntime,
  createCustomerMessageHook,
  runAdGreetingEchoRepair,
  startBotOutboundSweeper,
  type AiRuntime,
} from './ai/runtime';
import { startAttachmentRetry } from './attachment-retry';
import { INBOUND_MAX_MEDIA_BYTES } from './config';
import type { Logger } from './logger';
import { closeRedis, createRedisConnection } from './redis';

/**
 * PipelineDeps + `systemErrors` (inbound/tải lại tệp/outbound/đồng bộ báo lỗi kho tệp, kênh mất kết nối). Viết dạng
 * giao để vẫn đúng kiểu dù PipelineDeps khai báo `systemErrors?` hay chưa.
 */
export type WorkerPipelineDeps = PipelineDeps & { systemErrors: SystemErrorDeps };

export interface PipelineRuntime {
  db: Db;
  deps: WorkerPipelineDeps;
  /** Chatbot AI: deps cho job ai-reply; enabled = có GEMINI_API_KEY. */
  ai: AiRuntime;
  /** Thông báo lỗi hệ thống tới nhóm Lark nhận lỗi (cùng object với deps.systemErrors). */
  systemErrors: SystemErrorDeps;
  close: () => Promise<void>;
}

/**
 * SystemErrorDeps của worker (thẻ lỗi hệ thống → nhóm Lark nhận lỗi app_settings 'lark_errors'): APP_URL cho nút trên
 * thẻ, cipher giải mã secret nhóm lỗi, đồng hồ của pipeline. Thuần — tách riêng để test.
 */
export function buildSystemErrorDeps(
  env: Pick<Env, 'APP_URL'>,
  pipeline: Pick<PipelineDeps, 'cipher' | 'ctx' | 'fetch'>,
  logger: SystemErrorLogger,
): SystemErrorDeps {
  return {
    cipher: pipeline.cipher,
    logger,
    appUrl: env.APP_URL,
    now: () => pipeline.ctx.now(),
    ...(pipeline.fetch ? { fetch: pipeline.fetch } : {}),
  };
}

/**
 * Lúc khởi động: chưa cấu hình nhóm Lark nhận lỗi ⇒ log warn một lần (lỗi hệ thống khi đó chỉ ghi log, không gửi vào
 * nhóm nghiệp vụ). Không chặn khởi động; luôn resolve.
 */
export async function checkLarkErrorGroup(
  db: Db,
  cipher: CredentialsCipher,
  logger: Pick<SystemErrorLogger, 'info' | 'warn'>,
  getConfig: typeof getLarkErrorConfig = getLarkErrorConfig,
): Promise<boolean> {
  try {
    const config = await getConfig(db, cipher);
    if (config) {
      logger.info({}, 'Đã cấu hình nhóm Lark nhận thông báo lỗi');
      return true;
    }
    logger.warn(
      {},
      'Chưa cấu hình nhóm Lark nhận thông báo lỗi (Quản trị → Cài đặt → Lark): lỗi hệ thống chỉ ghi log',
    );
    return false;
  } catch (error) {
    logger.warn({ err: safeErrorMessage(error) }, 'Không đọc được cấu hình nhóm Lark nhận thông báo lỗi');
    return false;
  }
}

/** RealtimePublisher qua Redis: API (Socket.IO + redis-adapter cùng Redis) chuyển tới client. */
export function createRedisPublisher(redis: Redis): RealtimePublisher {
  const emitter = new Emitter(redis);
  return {
    emit(rooms, event, payload) {
      if (rooms.length === 0) return;
      emitter.to(rooms).emit(event, payload);
    },
  };
}

function createStorage(env: Env): MediaStorage {
  const { S3_BUCKET, S3_ACCESS_KEY, S3_SECRET_KEY } = env;
  if (!S3_BUCKET || !S3_ACCESS_KEY || !S3_SECRET_KEY) {
    throw new Error('Thiếu cấu hình S3 (S3_BUCKET, S3_ACCESS_KEY, S3_SECRET_KEY) cho worker');
  }
  return createS3Storage({
    ...(env.S3_ENDPOINT ? { endpoint: env.S3_ENDPOINT } : {}),
    ...(env.S3_PUBLIC_ENDPOINT ? { publicEndpoint: env.S3_PUBLIC_ENDPOINT } : {}),
    bucket: S3_BUCKET,
    accessKeyId: S3_ACCESS_KEY,
    secretAccessKey: S3_SECRET_KEY,
    region: env.S3_REGION,
    forcePathStyle: env.S3_FORCE_PATH_STYLE,
    signedUrlTtlSec: env.MEDIA_SIGNED_URL_TTL_SEC,
  });
}

/** Chỉ tạo connector Messenger khi đủ META_APP_ID / META_APP_SECRET / META_GRAPH_VERSION. */
export function createConnectors(env: Env, logger: Logger): Partial<Record<ChannelType, ChannelConnector>> {
  const connectors: Partial<Record<ChannelType, ChannelConnector>> = {};
  if (env.META_APP_ID && env.META_APP_SECRET && env.META_GRAPH_VERSION) {
    connectors.messenger = createMessengerConnector({
      appId: env.META_APP_ID,
      appSecret: env.META_APP_SECRET,
      graphBaseUrl: env.META_GRAPH_BASE_URL,
      graphVersion: env.META_GRAPH_VERSION,
    });
  } else {
    logger.warn(
      'Thiếu META_APP_ID/META_APP_SECRET/META_GRAPH_VERSION: worker không xử lý được Messenger (tin đến, gửi tin, đồng bộ hội thoại tắt)',
    );
  }
  return connectors;
}

export function createPipelineRuntime(env: Env, logger: Logger): PipelineRuntime {
  const key = parseEncryptionKey(env.ENCRYPTION_KEY);
  const storage = createStorage(env);
  // Không có listener 'error', pool ném lỗi khi kết nối rảnh bị ngắt (Postgres restart) => worker chết.
  const handle = createDb(env.DATABASE_URL, {
    onError: (error) => logger.error({ err: error }, 'Lỗi kết nối Postgres'),
  });
  // Kết nối riêng cho emitter (chỉ PUBLISH).
  const redis = createRedisConnection(env.REDIS_URL, { connectionName: 'dezon-worker:realtime' });
  redis.on('error', (error) => logger.warn({ err: error }, 'Lỗi kết nối Redis (realtime)'));

  const cipher: CredentialsCipher = {
    encryptJson: (value) => encryptJson(value, key),
    decryptJson: <T>(payload: string) => decryptJson<T>(payload, key),
  };
  const ctx: PipelineDeps['ctx'] = {
    signUrl: (storageKey) => storage.signedUrl(storageKey),
    now: () => new Date(),
    policy: {
      metaHumanAgentEnabled: env.META_HUMAN_AGENT_ENABLED,
      zaloOaAllowPaidBot: env.ZALO_OA_ALLOW_PAID_BOT,
    },
    aiPauseAfterAgentMin: env.AI_PAUSE_AFTER_AGENT_MIN,
  };
  // Thẻ lỗi hệ thống (kho tệp, kênh mất kết nối, webhook nhóm nghiệp vụ hỏng) — chỉ tới nhóm Lark nhận lỗi.
  const systemErrors = buildSystemErrorDeps(
    env,
    { cipher, ctx },
    logger.child({ component: 'system-errors' }),
  );

  const deps: WorkerPipelineDeps = {
    connectors: createConnectors(env, logger),
    storage,
    cipher,
    publisher: createRedisPublisher(redis),
    ctx,
    logger,
    maxMediaBytes: INBOUND_MAX_MEDIA_BYTES,
    ownAppIds: env.META_APP_ID ? { messenger: env.META_APP_ID } : {},
    systemErrors,
  };

  const ai = createAiRuntime(env, deps, logger.child({ component: 'ai' }));
  // Khách để lại SĐT khi hội thoại đang chờ người (chưa ai nhận) ⇒ thẻ Lark — chạy cả khi không có LLM (nhân viên
  // vẫn có thể tự chuyển "Cần người"). Không bao giờ ném.
  const pendingPhoneHook = (event: CustomerMessageStoredEvent) =>
    notifyPendingHumanPhoneSafe(handle.db, ai.deps, event);
  if (ai.enabled) {
    // Chỉ lên lịch khi có LLM: không có key thì không tạo job ai-reply thừa.
    const scheduleHook = createCustomerMessageHook(
      handle.db,
      ai.deps.redis,
      ai.deps.scheduler,
      logger,
      maybeScheduleChatbotReply,
      ai.deps,
    );
    deps.onCustomerMessageStored = async (event) => {
      await scheduleHook(event);
      await pendingPhoneHook(event);
    };
  } else {
    deps.onCustomerMessageStored = pendingPhoneHook;
  }

  // Tin bot 'queued' bị bỏ rơi (worker chết giữa commit và enqueue) ⇒ xếp hàng lại định kỳ.
  const sweeper = startBotOutboundSweeper(handle.db, ai.deps.scheduler, logger.child({ component: 'ai' }));
  // Hội thoại quảng cáo bị kẹt trước bản sửa echo lời chào quảng cáo ⇒ sửa một lần, không chặn khởi động.
  void runAdGreetingEchoRepair(handle.db, logger.child({ component: 'ai' }));
  // Tệp tin đến tải hỏng (kho S3 lỗi, CDN chập chờn) ⇒ tự tải lại lúc khởi động và mỗi 2 phút. Chỉ ghi kho +
  // message.updated, không đụng chatbot.
  const attachmentRetry = startAttachmentRetry(
    handle.db,
    deps,
    logger.child({ component: 'attachment-retry' }),
  );

  // Nhắc một lần lúc khởi động nếu chưa cấu hình nhóm nhận lỗi (không chặn khởi động).
  void checkLarkErrorGroup(handle.db, cipher, systemErrors.logger);

  return {
    db: handle.db,
    deps,
    ai,
    systemErrors,
    close: async () => {
      sweeper.stop();
      await attachmentRetry.stop();
      await Promise.allSettled([handle.close(), closeRedis(redis), ai.close()]);
    },
  };
}
