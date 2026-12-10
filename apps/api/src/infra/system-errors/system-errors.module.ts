import type { CredentialsCipher, InboxContext, SystemErrorDeps } from '@dezon/core';
import { Global, Logger, Module } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../../config';
import { HTTP_FETCH } from '../ai/ai.constants';
import { CREDENTIALS_CIPHER, INBOX_CONTEXT } from '../inbox/inbox.constants';
import { SYSTEM_ERROR_DEPS } from './system-errors.constants';

/**
 * Phụ thuộc của notifier lỗi hệ thống (core system-errors): cipher giải secret nhóm nhận lỗi, logger Nest, APP_URL cho
 * nút trên thẻ, fetch (test thay bằng fetch giả), đồng hồ của InboxContext. Notifier không bao giờ ném lỗi ra bên gọi.
 */
export function createSystemErrorDeps(
  config: AppConfig,
  cipher: CredentialsCipher,
  fetchFn: typeof fetch,
  ctx: InboxContext,
): SystemErrorDeps {
  const log = new Logger('SystemErrors');
  return {
    cipher,
    logger: {
      warn: (obj, msg) => log.warn(obj, msg),
      info: (obj, msg) => log.log(obj, msg),
    },
    appUrl: config.APP_URL,
    fetch: fetchFn,
    now: () => ctx.now(),
  };
}

@Global()
@Module({
  providers: [
    {
      provide: SYSTEM_ERROR_DEPS,
      inject: [APP_CONFIG, CREDENTIALS_CIPHER, HTTP_FETCH, INBOX_CONTEXT],
      useFactory: createSystemErrorDeps,
    },
  ],
  exports: [SYSTEM_ERROR_DEPS],
})
export class SystemErrorsInfraModule {}
