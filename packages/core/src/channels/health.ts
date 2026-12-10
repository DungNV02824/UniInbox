// Sức khỏe kênh ⇒ thông báo LỖI HỆ THỐNG (nhóm Lark nhận lỗi, system-errors). Kênh thành không dùng được (token hỏng
// ⇒ 'expired'; đồng bộ lỗi không thử lại được) ⇒ MỘT thẻ "Trang mất kết nối" mỗi kênh mỗi đợt; kênh kết nối lại / đồng
// bộ được lại ⇒ MỘT thẻ "Trang đã kết nối lại". Nhân viên tự ngắt kết nối KHÔNG phải lỗi (không báo, không đổi sang
// 'expired'). Báo lỗi không bao giờ ném ra bên gọi (notifier tự nuốt lỗi; ở đây bọc thêm cho chắc).
import { appSettings, channelAccounts, type Db } from '@dezon/db';
import { and, eq, ne } from 'drizzle-orm';
import { reportChannelDisconnected, reportChannelReconnected } from '../system-errors/adapters';
import { systemErrorKey } from '../system-errors/keys';
import type { SystemErrorDeps } from '../system-errors/types';

/**
 * Phụ thuộc báo lỗi hệ thống. Thiếu / null (chưa nối, test) ⇒ chỉ đổi trạng thái kênh như cũ, không báo.
 * Worker nối qua PipelineDeps.systemErrors. Kết nối lại Fanpage do API báo (ChannelSyncService.afterConnect).
 */
export interface ChannelHealthDeps {
  systemErrors?: SystemErrorDeps | null;
}

interface WarnLogger {
  warn(obj: object, msg?: string): void;
}

/** Lấy SystemErrorDeps từ deps bất kỳ (PipelineDeps…) có trường `systemErrors`; không có ⇒ null. */
export function systemErrorDepsOf(deps: object): SystemErrorDeps | null {
  return (deps as ChannelHealthDeps).systemErrors ?? null;
}

const errorText = (err: unknown) => (err instanceof Error && err.message ? err.message : String(err));

async function safely(logger: WarnLogger, ctx: object, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (err) {
    logger.warn({ ...ctx, err: errorText(err) }, 'Không báo được trạng thái kênh tới nhóm nhận lỗi');
  }
}

/**
 * Token kênh hỏng (PermanentSendError.credentialsInvalid khi gửi tin / đồng bộ): status 'expired' + lastError, rồi báo
 * nhóm nhận lỗi (một thẻ mỗi đợt — notifier chống trùng). Kênh nhân viên đã tự ngắt ('disconnected') thì giữ nguyên và
 * không báo (job gửi/đồng bộ chạy dở lúc ngắt kết nối). Lỗi DB khi đổi trạng thái vẫn ném như trước.
 */
export async function markChannelCredentialsInvalid(
  db: Db,
  deps: ChannelHealthDeps & { logger: WarnLogger },
  input: { channelAccountId: string; error: string },
): Promise<void> {
  const [row] = await db
    .update(channelAccounts)
    .set({ status: 'expired', lastError: input.error, updatedAt: new Date() })
    .where(and(eq(channelAccounts.id, input.channelAccountId), ne(channelAccounts.status, 'disconnected')))
    .returning({ displayName: channelAccounts.displayName, type: channelAccounts.type });
  const sdeps = deps.systemErrors;
  if (!row || !sdeps) return;
  await safely(deps.logger, { channelAccountId: input.channelAccountId }, () =>
    reportChannelDisconnected(db, sdeps, {
      channelAccountId: input.channelAccountId,
      channelName: row.displayName,
      channelType: row.type,
      error: input.error,
    }),
  );
}

/**
 * Kênh vẫn 'connected' nhưng không dùng được vì lỗi không thử lại được, không do token (vd. đồng bộ thiếu quyền
 * pages_messaging) ⇒ báo nhóm nhận lỗi. Kênh không còn / đã ngắt kết nối ⇒ bỏ qua.
 */
export async function reportChannelProblem(
  db: Db,
  deps: ChannelHealthDeps & { logger: WarnLogger },
  input: { channelAccountId: string; error: string },
): Promise<void> {
  const sdeps = deps.systemErrors;
  if (!sdeps) return;
  await safely(deps.logger, { channelAccountId: input.channelAccountId }, async () => {
    const [row] = await db
      .select({
        displayName: channelAccounts.displayName,
        type: channelAccounts.type,
        status: channelAccounts.status,
      })
      .from(channelAccounts)
      .where(eq(channelAccounts.id, input.channelAccountId))
      .limit(1);
    if (!row || row.status === 'disconnected') return;
    await reportChannelDisconnected(db, sdeps, {
      channelAccountId: input.channelAccountId,
      channelName: row.displayName,
      channelType: row.type,
      error: input.error,
    });
  });
}

/**
 * Kênh hoạt động / kết nối lại (kết nối lại Fanpage, đồng bộ thành công…) ⇒ kết thúc đợt lỗi của kênh (nếu có) và
 * gửi thẻ "Trang đã kết nối lại". Rẻ: notifier chỉ đụng DB khi biết kênh đang có đợt lỗi.
 */
export async function reportChannelWorking(
  db: Db,
  deps: ChannelHealthDeps & { logger: WarnLogger },
  input: { channelAccountId: string; channelName: string },
): Promise<void> {
  const sdeps = deps.systemErrors;
  if (!sdeps) return;
  await safely(deps.logger, { channelAccountId: input.channelAccountId }, () =>
    reportChannelReconnected(db, sdeps, input),
  );
}

/**
 * Xóa im lặng đợt lỗi của một kênh (không gửi thẻ) — dùng khi XÓA kênh: kênh không còn nên không có "kết nối lại".
 * Nhận cả transaction.
 */
export async function clearChannelErrorEpisode(
  db: Pick<Db, 'delete'>,
  channelAccountId: string,
): Promise<void> {
  await db
    .delete(appSettings)
    .where(eq(appSettings.key, systemErrorKey({ kind: 'channel', channelAccountId })));
}
