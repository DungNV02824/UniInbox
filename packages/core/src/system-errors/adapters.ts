// Bộ chuyển cho từng nơi gọi (kho tệp, webhook Lark nghiệp vụ, kênh). Rẻ trên đường nóng: hàm "…Ok" chỉ đụng DB khi
// biết có đợt đang diễn ra (cờ trong tiến trình, làm mới từ DB định kỳ). KHÔNG BAO GIỜ ném lỗi ra bên gọi.
// Lỗi lúc được lúc không (lỗi ⇒ được ⇒ lỗi …) không sinh chuỗi thẻ: notifier chống chập chờn (SYSTEM_ERROR_FLAP_WINDOW_MS /
// SYSTEM_ERROR_FLAP_HOLD_MS) — tối đa một cặp ⚠️/✅ mỗi cửa sổ cho mỗi đối tượng.
import type { ChannelType, SystemErrorKind } from '@dezon/shared';
import type { Db } from '@dezon/db';
import { systemErrorText } from './cards';
import { systemErrorKey } from './keys';
import { reportSystemError, resolveSystemError } from './notifier';
import { listSystemErrorEpisodes } from './state';
import type { StorageErrorSource, SystemErrorDeps, SystemErrorSubject } from './types';

// ---------- Cờ "đang có đợt lỗi" trong tiến trình ----------

/**
 * Tập khóa đợt lỗi đang diễn ra (theo loại) được làm mới từ DB tối đa một lần mỗi chừng này ms: tiến trình khác (api ↔
 * worker) bắt đầu/kết thúc đợt ⇒ tiến trình này biết trong vòng chừng này thời gian.
 */
export const SYSTEM_ERROR_ACTIVE_REFRESH_MS = 60_000;

interface ActiveCache {
  checkedAt: number;
  keys: Set<string>;
  loading: Promise<Set<string>> | null;
}

/** Theo Db (mỗi pool/handle một bộ nhớ — test nhiều DB không lẫn nhau). */
let activeCaches = new WeakMap<object, Map<SystemErrorKind, ActiveCache>>();

function cacheFor(db: Db, kind: SystemErrorKind): ActiveCache | undefined {
  return activeCaches.get(db)?.get(kind);
}

function ensureCache(db: Db, kind: SystemErrorKind): ActiveCache {
  let byKind = activeCaches.get(db);
  if (!byKind) {
    byKind = new Map();
    activeCaches.set(db, byKind);
  }
  let entry = byKind.get(kind);
  if (!entry) {
    entry = { checkedAt: Number.NEGATIVE_INFINITY, keys: new Set(), loading: null };
    byKind.set(kind, entry);
  }
  return entry;
}

/** Khóa đợt lỗi đang diễn ra của một loại (bộ nhớ tiến trình; hết hạn ⇒ một SELECT, các lời gọi song song dùng chung). */
async function activeKeys(db: Db, kind: SystemErrorKind): Promise<Set<string>> {
  const entry = ensureCache(db, kind);
  const now = Date.now();
  const fresh = now - entry.checkedAt < SYSTEM_ERROR_ACTIVE_REFRESH_MS && now >= entry.checkedAt;
  if (fresh) return entry.keys;
  if (!entry.loading) {
    entry.loading = listSystemErrorEpisodes(db, kind)
      .then((episodes) => {
        entry.keys = new Set(episodes.map((e) => e.key));
        entry.checkedAt = Date.now();
        return entry.keys;
      })
      .finally(() => {
        entry.loading = null;
      });
  }
  return entry.loading;
}

/** Đánh dấu đợt đang diễn ra trong tiến trình (sau khi báo lỗi). */
function markActive(db: Db, subject: SystemErrorSubject): void {
  const entry = ensureCache(db, subject.kind);
  const key = systemErrorKey(subject);
  entry.keys.add(key);
  // Đang tải lại từ DB (có thể đọc trước khi dòng được ghi) ⇒ thêm vào kết quả khi tải xong.
  void entry.loading?.then((keys) => keys.add(key)).catch(() => undefined);
}

function markInactive(db: Db, subject: SystemErrorSubject): void {
  cacheFor(db, subject.kind)?.keys.delete(systemErrorKey(subject));
}

/**
 * Xóa bộ nhớ "đang có đợt lỗi" của tiến trình (cho test; hoặc sau khi sửa trực tiếp DB). Có `db` ⇒ chỉ của Db đó.
 */
export function resetSystemErrorActiveCache(db?: Db): void {
  if (db) activeCaches.delete(db);
  else activeCaches = new WeakMap();
}

/** "…Ok": đối tượng có đợt đang diễn ra (theo bộ nhớ tiến trình) ⇒ kết thúc đợt. Không bao giờ ném. */
async function resolveIfActive(
  db: Db,
  deps: SystemErrorDeps,
  subject: SystemErrorSubject,
  resolve: () => Promise<boolean>,
): Promise<void> {
  try {
    const keys = await activeKeys(db, subject.kind);
    if (!keys.has(systemErrorKey(subject))) return;
    await resolve();
    markInactive(db, subject);
  } catch (error) {
    try {
      deps.logger.warn(
        { systemError: subject.kind, err: systemErrorText(error) },
        'Không kiểm được trạng thái đợt lỗi hệ thống',
      );
    } catch {
      /* bỏ qua */
    }
  }
}

// ---------- Kho tệp (S3 / SeaweedFS / ổ đĩa) ----------

/** Mã lỗi hệ thống (Node) của ổ đĩa / mạng tới kho. */
const BACKEND_ERROR_CODES = new Set([
  'ENOSPC',
  'EDQUOT',
  'EROFS',
  'EIO',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
]);

/** Tên lỗi S3/AWS SDK phía máy chủ / mạng. */
const BACKEND_ERROR_NAMES = new Set([
  'InternalError',
  'ServiceUnavailable',
  'SlowDown',
  'RequestTimeout',
  'TimeoutError',
  'NetworkingError',
]);

/** Thông điệp lỗi kho: SeaweedFS hết volume, ổ đầy, chỉ đọc. */
const BACKEND_ERROR_MESSAGE =
  /no writable volumes?|no free volumes?|no space left on device|disk quota exceeded|read-only file system|volume (?:is )?full|not enough (?:disk )?space/i;

/** Lỗi phía người gửi / dữ liệu (không phải kho hỏng). */
const NOT_BACKEND_ERROR_NAMES = new Set(['DownloadError', 'ZodError', 'InboxValidationError']);

function statusOf(err: Record<string, unknown>): number | null {
  const meta = err.$metadata;
  if (meta && typeof meta === 'object') {
    const code = (meta as Record<string, unknown>).httpStatusCode;
    if (typeof code === 'number') return code;
  }
  const status = err.statusCode ?? err.status;
  return typeof status === 'number' ? status : null;
}

function classify(err: unknown, depth: number): boolean | null {
  if (!err || typeof err !== 'object' || depth > 4) return null;
  const e = err as Record<string, unknown>;
  const name = typeof e.name === 'string' ? e.name : '';
  const message = typeof e.message === 'string' ? e.message : '';
  if (NOT_BACKEND_ERROR_NAMES.has(name)) return false;
  if (BACKEND_ERROR_MESSAGE.test(message)) return true;
  const code = typeof e.code === 'string' ? e.code : '';
  if (BACKEND_ERROR_CODES.has(code)) return true;
  const status = statusOf(e);
  if (status !== null && status >= 500) return true;
  if (status !== null && status >= 400) return false;
  if (e.$fault === 'server') return true;
  if (e.$fault === 'client') return false;
  if (BACKEND_ERROR_NAMES.has(name)) return true;
  const inner = classify(e.cause, depth + 1);
  if (inner !== null) return inner;
  // Lỗi ghi kho (pipeline/attachment-download: quá thời gian, hoặc bọc lỗi put không phân loại được) ⇒ lỗi kho.
  if (name === 'AttachmentStoreError') return true;
  return null;
}

/**
 * Lỗi do KHO TỆP (không phải dữ liệu vào): SeaweedFS "No writable volumes", S3ServiceException 5xx (hoặc
 * $metadata.httpStatusCode ≥ 500, $fault 'server'), ENOSPC, lỗi mạng tới S3 (ECONNREFUSED/ETIMEDOUT…), AttachmentStoreError
 * (ghi kho quá thời gian / lỗi ghi không rõ). Lỗi 4xx (kiểm tra dữ liệu, NoSuchKey…), DownloadError (tải từ nền tảng),
 * lỗi xử lý ảnh ⇒ false. Xét cả chuỗi `cause`.
 */
export function isStorageBackendError(err: unknown): boolean {
  try {
    return classify(err, 0) === true;
  } catch {
    return false;
  }
}

/**
 * Lưu tệp thất bại. Chỉ báo khi isStorageBackendError(error) (tự kiểm) ⇒ reportSystemError({ kind: 'storage' }).
 * Trả true nếu là lỗi kho tệp (đã xử lý báo), false nếu bỏ qua.
 */
export async function reportStorageFailure(
  db: Db,
  deps: SystemErrorDeps,
  input: { error: unknown; source: StorageErrorSource },
): Promise<boolean> {
  if (!isStorageBackendError(input.error)) return false;
  await reportSystemError(db, deps, {
    kind: 'storage',
    source: input.source,
    error: systemErrorText(input.error),
  });
  markActive(db, { kind: 'storage' });
  return true;
}

/** Lưu tệp thành công. Rẻ: chỉ resolveSystemError({ kind: 'storage' }) khi biết đợt đang diễn ra. */
export async function reportStorageOk(db: Db, deps: SystemErrorDeps): Promise<void> {
  await resolveIfActive(db, deps, { kind: 'storage' }, () =>
    resolveSystemError(db, deps, { kind: 'storage' }),
  );
}

// ---------- Webhook Lark của nhóm NGHIỆP VỤ ----------

/**
 * Gửi Lark vào một nhóm nghiệp vụ thất bại (LarkNotifyError). Chỉ gọi cho nhóm NGHIỆP VỤ — không gọi khi gửi tới
 * nhóm nhận lỗi (tránh đệ quy). `error` không phải LarkNotifyError ⇒ vẫn báo với thông điệp rút gọn.
 * Tối đa một thẻ mỗi nhóm mỗi LARK_WEBHOOK_ERROR_REPEAT_MS trong lúc vẫn lỗi.
 */
export async function reportLarkWebhookFailure(
  db: Db,
  deps: SystemErrorDeps,
  input: { larkGroupId: string | null; groupName: string; error: unknown },
): Promise<void> {
  await reportSystemError(db, deps, {
    kind: 'lark_webhook',
    larkGroupId: input.larkGroupId,
    groupName: input.groupName,
    error: systemErrorText(input.error),
  });
  markActive(db, { kind: 'lark_webhook', larkGroupId: input.larkGroupId });
}

/** Gửi Lark vào nhóm nghiệp vụ thành công. Rẻ: chỉ resolve khi biết nhóm đó đang có đợt lỗi ⇒ thẻ "đã gửi lại được". */
export async function reportLarkWebhookOk(
  db: Db,
  deps: SystemErrorDeps,
  input: { larkGroupId: string | null; groupName: string },
): Promise<void> {
  await resolveIfActive(db, deps, { kind: 'lark_webhook', larkGroupId: input.larkGroupId }, () =>
    resolveSystemError(db, deps, {
      kind: 'lark_webhook',
      larkGroupId: input.larkGroupId,
      groupName: input.groupName,
    }),
  );
}

// ---------- Kênh / trang mất kết nối ----------

/**
 * Kênh chuyển sang trạng thái lỗi (status 'expired'/'error', lastError do token/đồng bộ). Một thẻ mỗi kênh mỗi đợt.
 * KHÔNG gọi khi nhân viên tự ngắt kết nối.
 */
export async function reportChannelDisconnected(
  db: Db,
  deps: SystemErrorDeps,
  input: { channelAccountId: string; channelName: string; channelType: ChannelType; error: string },
): Promise<void> {
  await reportSystemError(db, deps, {
    kind: 'channel',
    channelAccountId: input.channelAccountId,
    channelName: input.channelName,
    channelType: input.channelType,
    error: input.error,
  });
  markActive(db, { kind: 'channel', channelAccountId: input.channelAccountId });
}

/** Kênh hoạt động/kết nối lại. Rẻ: chỉ resolve khi biết kênh đó đang có đợt lỗi ⇒ thẻ "đã kết nối lại". */
export async function reportChannelReconnected(
  db: Db,
  deps: SystemErrorDeps,
  input: { channelAccountId: string; channelName: string },
): Promise<void> {
  await resolveIfActive(db, deps, { kind: 'channel', channelAccountId: input.channelAccountId }, () =>
    resolveSystemError(db, deps, {
      kind: 'channel',
      channelAccountId: input.channelAccountId,
      channelName: input.channelName,
    }),
  );
}
