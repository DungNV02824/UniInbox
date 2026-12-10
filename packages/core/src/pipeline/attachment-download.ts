// Tải một tệp đính kèm tin đến từ URL của nền tảng về S3 — dùng chung cho luồng nhận (inbound.ts) và luồng tự
// tải lại tệp hỏng (attachment-retry.ts) để mime/kích thước/khóa lưu xử lý giống hệt nhau.
import type { Db } from '@dezon/db';
import type { InboundAttachment, MessageAttachment } from '@dezon/shared';
import { DownloadError } from '../media/download';
import { DEFAULT_MIME } from '../media/mime';
import { downloadToBuffer, storeMedia } from '../media/storage';
import type { MediaStorage, StoredMedia } from '../media/types';
import { reportStorageFailure, reportStorageOk } from '../system-errors/adapters';
import type { StorageErrorSource, SystemErrorDeps } from '../system-errors/types';
import type { PipelineDeps } from './types';

/**
 * Lỗi khi GHI vào kho (S3) — không phải lỗi của link nền tảng. `cause` = lỗi gốc của kho (S3ServiceException,
 * ENOSPC…); quá hạn ghi ⇒ cause là lỗi ETIMEDOUT (kho nhận kết nối mà không trả lời) để phân loại như lỗi mạng tới kho.
 */
export class AttachmentStoreError extends Error {
  override readonly name = 'AttachmentStoreError';
}

/**
 * Báo lỗi KHO TỆP tới nhóm Lark nhận lỗi (system-errors, app_settings 'lark_errors'). Thiếu ⇒ chỉ log như cũ.
 * Worker cài cùng đối tượng deps của pipeline (nên luồng đồng bộ lịch sử dùng chung deps cũng báo được).
 */
export interface StorageHealthDeps {
  systemErrors?: SystemErrorDeps;
}

/** Lỗi gốc dùng để phân loại lỗi kho (isStorageBackendError): lỗi S3 nằm trong cause của AttachmentStoreError. */
export function storageFailureCause(error: AttachmentStoreError): unknown {
  return error.cause ?? error;
}

/**
 * Ghi tệp vào kho thất bại: chỉ AttachmentStoreError (lỗi GHI) mới xét — lỗi tải từ nền tảng (DownloadError), lỗi xử
 * lý tệp bỏ qua. reportStorageFailure tự lọc tiếp (4xx/kiểm tra dữ liệu ⇒ không báo) và gom một thẻ mỗi đợt.
 * Trả true nếu là lỗi kho thật (đã báo). Không ném.
 */
export async function reportAttachmentStoreFailure(
  db: Db,
  deps: StorageHealthDeps,
  error: unknown,
  source: StorageErrorSource,
): Promise<boolean> {
  if (!deps.systemErrors || !(error instanceof AttachmentStoreError)) return false;
  try {
    return await reportStorageFailure(db, deps.systemErrors, { error: storageFailureCause(error), source });
  } catch {
    return false; // notifier không ném — phòng hờ: không bao giờ làm hỏng luồng nhận tin / tải lại
  }
}

/** Ghi tệp vào kho thành công ⇒ kết thúc đợt lỗi kho nếu có (rẻ: notifier chỉ đụng DB khi biết đợt đang diễn ra). */
export async function reportAttachmentStored(db: Db, deps: StorageHealthDeps): Promise<void> {
  if (!deps.systemErrors) return;
  try {
    await reportStorageOk(db, deps.systemErrors);
  } catch {
    // notifier không ném — phòng hờ
  }
}

/**
 * Thời gian tối đa cho một lệnh GHI kho. Client S3 không có timeout mặc định: kho nhận kết nối mà không trả lời
 * (SeaweedFS chờ cấp volume…) thì lệnh ghi treo mãi — job nhận tin / lượt tải lại kẹt theo.
 */
export const ATTACHMENT_STORE_TIMEOUT_MS = 90_000;

export interface DownloadAndStoreOptions {
  /** Mặc định ATTACHMENT_STORE_TIMEOUT_MS. */
  storeTimeoutMs?: number;
}

/** Tải URL (giới hạn deps.maxMediaBytes) rồi lưu prefix 'media'. Ném DownloadError hoặc AttachmentStoreError. */
export async function downloadAndStoreAttachment(
  deps: Pick<PipelineDeps, 'storage' | 'maxMediaBytes' | 'fetch'>,
  att: Pick<InboundAttachment, 'url' | 'type' | 'mime' | 'name'>,
  options: DownloadAndStoreOptions = {},
): Promise<StoredMedia> {
  const file = await downloadToBuffer(att.url, {
    maxBytes: deps.maxMediaBytes,
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
  });
  const mime = file.mime && file.mime !== DEFAULT_MIME ? file.mime : (att.mime ?? file.mime);
  return storeMedia(guardPuts(deps.storage, options.storeTimeoutMs ?? ATTACHMENT_STORE_TIMEOUT_MS), {
    data: file.data,
    ...(mime ? { mime } : {}),
    ...(att.name ? { filename: att.name } : {}),
    type: att.type,
    prefix: 'media',
    originalUrl: att.url,
  });
}

/**
 * Chỉ lỗi của lệnh ghi (put) mới là lỗi kho; lỗi xử lý tệp khác trong storeMedia giữ nguyên. Mỗi lệnh ghi có hạn
 * timeoutMs: hủy request (signal) và — phòng kho không hỗ trợ hủy — không đợi quá hạn.
 */
function guardPuts(storage: MediaStorage, timeoutMs: number): MediaStorage {
  const put: MediaStorage['put'] = async (key, body, contentType, options) => {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        const message = `Lưu tệp vào kho quá thời gian (${Math.round(timeoutMs / 1000)}s)`;
        // Kho treo (SeaweedFS chờ cấp volume, ổ đầy…) cũng là lỗi kho ⇒ cause ETIMEDOUT để isStorageBackendError nhận.
        const cause = Object.assign(new Error(message), { name: 'TimeoutError', code: 'ETIMEDOUT' });
        reject(new AttachmentStoreError(message, { cause }));
      }, timeoutMs);
      timer.unref();
    });
    try {
      await Promise.race([
        storage
          .put(key, body, contentType, { ...options, signal: controller.signal })
          .catch((error: unknown) => {
            if (error instanceof AttachmentStoreError) throw error;
            throw new AttachmentStoreError(
              `Lưu tệp vào kho thất bại: ${error instanceof Error ? error.message : String(error)}`,
              { cause: error },
            );
          }),
        deadline,
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  return {
    put,
    get: (key) => storage.get(key),
    getStream: (key) => storage.getStream(key),
    delete: (key) => storage.delete(key),
    signedUrl: (key, ttlSec) => storage.signedUrl(key, ttlSec),
    ping: () => storage.ping(),
  };
}

/**
 * Phần tử giữ chỗ cho tệp tải hỏng: storage_key = '' + original_url (DTO trả url = null) để nhân viên biết khách có
 * gửi tệp; worker tự tải lại (attachment-retry.ts).
 */
export function failedAttachment(
  att: Pick<InboundAttachment, 'url' | 'type' | 'mime' | 'name'>,
): MessageAttachment {
  return {
    type: att.type,
    storage_key: '',
    mime: att.mime ?? DEFAULT_MIME,
    original_url: att.url,
    ...(att.name ? { name: att.name } : {}),
  };
}

/**
 * Lỗi vĩnh viễn (không tải lại nữa): CDN trả 403/404/410 (link hết hạn / tệp bị gỡ) hoặc tệp vượt giới hạn.
 * Lỗi mạng, quá thời gian, 5xx, 429 và lỗi kho đều là tạm thời.
 */
export function isPermanentAttachmentError(error: unknown): boolean {
  if (!(error instanceof DownloadError)) return false;
  if (error.reason === 'too_large') return true;
  return error.reason === 'http' && (error.status === 403 || error.status === 404 || error.status === 410);
}
