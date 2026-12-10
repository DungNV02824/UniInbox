// Notifier lỗi hệ thống: nhận/kết thúc đợt lỗi (app_settings `system_error:*`) và gửi thẻ tới NHÓM NHẬN LỖI
// (getLarkErrorConfig) — KHÔNG BAO GIỜ tới nhóm nghiệp vụ. Không ném lỗi ra bên gọi (trừ sendLarkErrorTest).
// Gửi bằng notifyLark trực tiếp — KHÔNG qua lark-groups (tránh đệ quy khi chính nhóm lỗi hỏng: chỉ log).
//
// Trạng thái gửi trong jsonb của dòng (ngoài SystemErrorEpisodeValue):
// - `lastNotifiedAt` đặt LẠC QUAN ngay lúc nhận quyền gửi (cùng câu lệnh INSERT/UPDATE nguyên tử) để một lần kết thúc
//   đợt chạy song song vẫn biết thẻ "lỗi" đang được gửi ⇒ gửi thẻ "hết lỗi". Gửi hỏng ⇒ trả về `prevNotifiedAt`.
// - `notifyAttemptAt`: lần cuối thử gửi — đợt chưa gửi được thẻ (nhóm lỗi hỏng) chỉ thử lại sau
//   SYSTEM_ERROR_NOTIFY_RETRY_MS; nhóm lỗi CHƯA cấu hình ⇒ không đặt ⇒ cấu hình xong, lần báo kế tiếp gửi ngay.
// - `source` (storage) / `channelType` (channel): để dựng lại thẻ khi gửi lại.
// - `notBefore`: đợt bắt đầu ngay sau khi đối tượng vừa hết lỗi (chống chập chờn) ⇒ chưa gửi thẻ trước thời điểm này.
import { randomUUID } from 'node:crypto';
import { LARK_WEBHOOK_ERROR_REPEAT_MS, type ChannelType, type SystemErrorKind } from '@dezon/shared';
import { appSettings, type Db } from '@dezon/db';
import { sql, type SQL } from 'drizzle-orm';
import type { AiRuntimeDeps } from '../ai/runtime';
import { notifyLark, type LarkCardMessage } from '../ai/lark';
import { getLarkErrorConfig, type LarkConfig } from '../ai/settings';
import {
  buildSystemErrorResolvedCard,
  buildSystemErrorStartedCard,
  buildSystemErrorTestCard,
  shortenSystemErrorText,
  systemErrorText,
} from './cards';
import { LEGACY_AI_OUTAGE_LARK_KEY_PREFIX, systemErrorKey, systemErrorRecentKey } from './keys';
import { parseSystemErrorEpisode } from './state';
import type {
  ResolveSystemErrorOptions,
  StorageErrorSource,
  SystemErrorDeps,
  SystemErrorEpisode,
  SystemErrorEvent,
  SystemErrorReportResult,
  SystemErrorResolution,
} from './types';

/** Đợt chưa gửi được thẻ "lỗi" (nhóm lỗi trả lỗi): thử gửi lại tối đa một lần mỗi chừng này ms. */
export const SYSTEM_ERROR_NOTIFY_RETRY_MS = 10 * 60_000;

/** Loại lỗi có chống chập chờn (ai_outage đã có minAgeMs + gọi thử model nên không cần). */
export type SystemErrorFlapKind = Exclude<SystemErrorKind, 'ai_outage'>;

/**
 * Chống chập chờn: đối tượng VỪA hết lỗi (đã gửi thẻ "hết lỗi" — dòng `system_error:recent:*`) mà lỗi lại trong cửa sổ
 * này ⇒ đợt mới KHÔNG gửi thẻ "lỗi" ngay (xem SYSTEM_ERROR_FLAP_HOLD_MS). Lỗi lúc được lúc không (Lark giới hạn tần suất /
 * quá thời gian, S3 SlowDown, SeaweedFS còn vài volume ghi được…) ⇒ tối đa MỘT cặp ⚠️/✅ mỗi cửa sổ cho mỗi đối tượng.
 */
export const SYSTEM_ERROR_FLAP_WINDOW_MS: Readonly<Record<SystemErrorFlapKind, number>> = {
  lark_webhook: LARK_WEBHOOK_ERROR_REPEAT_MS,
  storage: 6 * 3_600_000,
  channel: 6 * 3_600_000,
};

/**
 * Đợt bắt đầu trong cửa sổ chống chập chờn chỉ gửi thẻ "lỗi" nếu lỗi kéo dài quá chừng này ms (lần báo đầu tiên sau đó
 * gửi); hết lỗi trước đó ⇒ kết thúc im lặng (không thẻ nào). Lỗi thật sự tái phát ⇒ thẻ trễ tối đa chừng này.
 */
export const SYSTEM_ERROR_FLAP_HOLD_MS: Readonly<Record<SystemErrorFlapKind, number>> = {
  lark_webhook: 30 * 60_000,
  storage: 15 * 60_000,
  channel: 30 * 60_000,
};

/** Dựng SystemErrorDeps từ deps của AI runtime (worker): appUrl = config.appUrl, now = ctx.now. */
export function systemErrorDepsFromAi(
  deps: Pick<AiRuntimeDeps, 'cipher' | 'config' | 'ctx' | 'fetch' | 'logger'>,
): SystemErrorDeps {
  return {
    cipher: deps.cipher,
    logger: deps.logger,
    appUrl: deps.config.appUrl,
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
    now: deps.ctx.now,
  };
}

const nowOf = (deps: SystemErrorDeps): Date => deps.now?.() ?? new Date();

/** Lỗi (bất kỳ) ⇒ chuỗi ngắn cho log. */
const logErr = (error: unknown): string => systemErrorText(error);

/** logger.warn nhưng không bao giờ ném (logger hỏng không được làm hỏng bên gọi). */
function safeWarn(deps: SystemErrorDeps, obj: object, msg: string): void {
  try {
    deps.logger.warn(obj, msg);
  } catch {
    /* bỏ qua */
  }
}

function safeInfo(deps: SystemErrorDeps, obj: object, msg: string): void {
  try {
    deps.logger.info(obj, msg);
  } catch {
    /* bỏ qua */
  }
}

const sendOptions = (deps: SystemErrorDeps) => ({
  ...(deps.fetch ? { fetch: deps.fetch } : {}),
  ...(deps.now ? { now: deps.now } : {}),
});

/** Gửi một thẻ tới nhóm nhận lỗi. Lỗi ⇒ log warn, false (KHÔNG ném, KHÔNG báo lỗi lark_webhook — tránh đệ quy). */
async function sendToErrorGroup(
  deps: SystemErrorDeps,
  config: LarkConfig,
  card: LarkCardMessage,
  logCtx: object,
): Promise<boolean> {
  try {
    await notifyLark(config, card, sendOptions(deps));
    return true;
  } catch (error) {
    safeWarn(deps, { ...logCtx, err: logErr(error) }, 'Không gửi được thẻ tới nhóm Lark nhận thông báo lỗi');
    return false;
  }
}

/** Nhãn hiển thị (tên nhóm / tên trang) của sự kiện. */
function eventLabel(event: SystemErrorEvent): string {
  if (event.kind === 'lark_webhook') return event.groupName;
  if (event.kind === 'channel') return event.channelName;
  return '';
}

function eventError(event: SystemErrorEvent): string {
  return shortenSystemErrorText(event.kind === 'ai_outage' ? event.reason : event.error);
}

/** Thông tin phụ lưu cùng dòng (dựng lại thẻ khi gửi lại). */
function eventExtra(event: SystemErrorEvent): Record<string, string> {
  if (event.kind === 'storage') return { source: event.source };
  if (event.kind === 'channel') return { channelType: event.channelType };
  return {};
}

/** Ngữ cảnh log (không chứa dữ liệu cá nhân / secret). */
function eventLogCtx(event: SystemErrorEvent, key: string): Record<string, unknown> {
  return {
    systemError: event.kind,
    key,
    ...(event.kind === 'lark_webhook' ? { larkGroupId: event.larkGroupId } : {}),
    ...(event.kind === 'channel' ? { channelAccountId: event.channelAccountId } : {}),
    ...(event.kind === 'storage' ? { source: event.source } : {}),
    ...(event.kind === 'ai_outage' ? { model: event.model } : {}),
  };
}

const asRecord = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' ? (v as Record<string, unknown>) : {};

/**
 * Chống chập chờn: đối tượng hết lỗi (đã gửi thẻ "hết lỗi") trong SYSTEM_ERROR_FLAP_WINDOW_MS ⇒ ISO thời điểm sớm nhất
 * được gửi thẻ "lỗi" của đợt mới (now + SYSTEM_ERROR_FLAP_HOLD_MS); không ⇒ null. ai_outage ⇒ luôn null.
 */
async function flapHoldUntil(db: Db, event: SystemErrorEvent, now: Date): Promise<string | null> {
  if (event.kind === 'ai_outage') return null;
  const [row] = await db
    .select({ value: appSettings.value })
    .from(appSettings)
    .where(sql`${appSettings.key} = ${systemErrorRecentKey(event)}`)
    .limit(1);
  const resolvedAt = asRecord(row?.value).resolvedAt;
  const at = typeof resolvedAt === 'string' ? Date.parse(resolvedAt) : Number.NaN;
  if (!Number.isFinite(at) || now.getTime() - at >= SYSTEM_ERROR_FLAP_WINDOW_MS[event.kind]) return null;
  return new Date(now.getTime() + SYSTEM_ERROR_FLAP_HOLD_MS[event.kind]).toISOString();
}

/** Thẻ "lỗi" từ giá trị dòng (đã nhận quyền gửi). */
function startedCardFromRow(
  deps: SystemErrorDeps,
  episode: SystemErrorEpisode,
  raw: Record<string, unknown>,
  repeat: boolean,
): LarkCardMessage {
  return buildSystemErrorStartedCard({
    kind: episode.kind,
    error: episode.error,
    since: episode.since,
    appUrl: deps.appUrl,
    repeat,
    label: episode.label,
    ...(episode.models ? { models: episode.models } : {}),
    ...(typeof raw.source === 'string' ? { source: raw.source as StorageErrorSource } : {}),
    ...(typeof raw.channelType === 'string' ? { channelType: raw.channelType as ChannelType } : {}),
  });
}

/** Các dòng của kết quả db.execute (node-postgres: { rows }). */
function rowsOf(result: unknown): Record<string, unknown>[] {
  const rows = (result as { rows?: unknown }).rows;
  return Array.isArray(rows) ? (rows as Record<string, unknown>[]) : [];
}

/**
 * Gửi hỏng ⇒ trả `lastNotifiedAt` về `prevNotifiedAt` — chỉ khi dòng vẫn là đợt `episodeId` và vẫn mang dấu `stamp`
 * của lần nhận này (không đè lần nhận khác). Lỗi DB ⇒ log.
 */
async function revertNotified(
  db: Db,
  deps: SystemErrorDeps,
  key: string,
  episodeId: string,
  stamp: string,
): Promise<void> {
  try {
    await db.execute(sql`
      update ${appSettings}
      set value = ${appSettings.value} || jsonb_build_object(
            'lastNotifiedAt', coalesce(${appSettings.value} -> 'prevNotifiedAt', 'null'::jsonb)),
          updated_at = now()
      where ${appSettings.key} = ${key}
        and ${appSettings.value} ->> 'episodeId' = ${episodeId}
        and ${appSettings.value} ->> 'lastNotifiedAt' = ${stamp}`);
  } catch (error) {
    safeWarn(deps, { key, err: logErr(error) }, 'Không trả lại trạng thái đợt lỗi sau khi gửi thẻ hỏng');
  }
}

/**
 * Báo một lần phát hiện lỗi. Chưa có đợt ⇒ nhận đợt (INSERT … ON CONFLICT (key) DO NOTHING RETURNING) và gửi MỘT thẻ
 * "lỗi" (SYSTEM_ERROR_TITLES[kind].started) tới nhóm nhận lỗi; nhóm lỗi chưa cấu hình / gửi lỗi ⇒ chỉ log warn, dòng
 * vẫn giữ (lastNotifiedAt null). Đã có đợt ⇒ 'active' (ai_outage: thêm `model` vào models; lark_webhook: quá
 * LARK_WEBHOOK_ERROR_REPEAT_MS kể từ lastNotifiedAt ⇒ cập nhật nguyên tử rồi gửi lại ⇒ 'repeated'). Đợt chưa gửi được
 * thẻ (nhóm lỗi chưa cấu hình lúc đó / gửi hỏng) ⇒ lần báo sau thử gửi lại (nguyên tử, tối đa một lần mỗi
 * SYSTEM_ERROR_NOTIFY_RETRY_MS khi gửi hỏng) ⇒ 'started'.
 * Chống chập chờn (trừ ai_outage): đối tượng vừa hết lỗi trong SYSTEM_ERROR_FLAP_WINDOW_MS ⇒ đợt mới chưa gửi thẻ, chỉ gửi
 * ở lần báo sau `notBefore` (= lúc bắt đầu + SYSTEM_ERROR_FLAP_HOLD_MS); hết lỗi trước đó ⇒ im lặng.
 * KHÔNG BAO GIỜ ném lỗi.
 */
export async function reportSystemError(
  db: Db,
  deps: SystemErrorDeps,
  event: SystemErrorEvent,
): Promise<SystemErrorReportResult> {
  const key = systemErrorKey(event);
  const logCtx = eventLogCtx(event, key);
  try {
    const now = nowOf(deps);
    const nowIso = now.toISOString();
    const error = eventError(event);
    const label = eventLabel(event);
    const [config, holdUntil] = await Promise.all([
      getLarkErrorConfig(db, deps.cipher),
      flapHoldUntil(db, event, now),
    ]);
    const notifyNow = Boolean(config) && !holdUntil;

    // 1) Nhận đợt mới. Có nhóm lỗi (và không hoãn vì chập chờn) ⇒ đánh dấu "đang gửi" ngay trong INSERT.
    const episodeId = randomUUID();
    const value = {
      kind: event.kind,
      episodeId,
      since: nowIso,
      lastNotifiedAt: notifyNow ? nowIso : null,
      prevNotifiedAt: null,
      notifyAttemptAt: notifyNow ? nowIso : null,
      ...(holdUntil ? { notBefore: holdUntil } : {}),
      error,
      label,
      ...(event.kind === 'ai_outage' ? { models: [event.model] } : {}),
      ...eventExtra(event),
    };
    const inserted = await db
      .insert(appSettings)
      .values({ key, value })
      .onConflictDoNothing({ target: appSettings.key })
      .returning({ key: appSettings.key });
    if (inserted.length > 0) {
      if (!config) {
        safeWarn(
          deps,
          { ...logCtx, error },
          'Lỗi hệ thống: chưa cấu hình nhóm Lark nhận thông báo lỗi ⇒ chỉ ghi log',
        );
        return { status: 'started', notified: false };
      }
      if (holdUntil) {
        safeInfo(
          deps,
          { ...logCtx, error, notBefore: holdUntil },
          'Lỗi hệ thống lặp lại ngay sau khi vừa hết lỗi (chập chờn) ⇒ hoãn thẻ, chỉ gửi nếu lỗi kéo dài',
        );
        return { status: 'started', notified: false };
      }
      const episode = parseSystemErrorEpisode(key, value)!;
      const notified = await sendToErrorGroup(
        deps,
        config,
        startedCardFromRow(deps, episode, value, false),
        logCtx,
      );
      if (notified) safeInfo(deps, { ...logCtx, error }, 'Đã báo lỗi hệ thống tới nhóm Lark nhận lỗi');
      else await revertNotified(db, deps, key, episodeId, nowIso);
      return { status: 'started', notified };
    }

    // 2) Đợt đã có. ai_outage: ghi thêm model (để biết phải chờ model nào hoạt động lại).
    if (event.kind === 'ai_outage') {
      await db.execute(sql`
        update ${appSettings}
        set value = jsonb_set(${appSettings.value}, '{models}',
              coalesce(${appSettings.value} -> 'models', '[]'::jsonb) || jsonb_build_array(${event.model}::text)),
            updated_at = now()
        where ${appSettings.key} = ${key}
          and not (coalesce(${appSettings.value} -> 'models', '[]'::jsonb) @> jsonb_build_array(${event.model}::text))`);
    }
    if (!config) return { status: 'active', notified: false };

    // 3) Nhận quyền gửi (lại) nguyên tử: đợt chưa từng gửi được thẻ (thử lại sau SYSTEM_ERROR_NOTIFY_RETRY_MS kể từ lần
    //    thử trước) hoặc — chỉ lark_webhook — đã quá LARK_WEBHOOK_ERROR_REPEAT_MS kể từ thẻ trước.
    const retryCutoff = new Date(now.getTime() - SYSTEM_ERROR_NOTIFY_RETRY_MS).toISOString();
    const repeatCutoff =
      event.kind === 'lark_webhook'
        ? new Date(now.getTime() - LARK_WEBHOOK_ERROR_REPEAT_MS).toISOString()
        : null;
    const notifiedAt = sql`nullif(${appSettings.value} ->> 'lastNotifiedAt', '')`;
    const attemptAt = sql`nullif(${appSettings.value} ->> 'notifyAttemptAt', '')`;
    const notBefore = sql`nullif(${appSettings.value} ->> 'notBefore', '')`;
    const due: SQL = repeatCutoff
      ? sql`(${notifiedAt} is null or ${notifiedAt}::timestamptz <= ${repeatCutoff}::timestamptz)`
      : sql`${notifiedAt} is null`;
    const claimed = rowsOf(
      await db.execute(sql`
        update ${appSettings}
        set value = ${appSettings.value} || jsonb_build_object(
              'lastNotifiedAt', ${nowIso}::text,
              'prevNotifiedAt', coalesce(${appSettings.value} -> 'lastNotifiedAt', 'null'::jsonb),
              'notifyAttemptAt', ${nowIso}::text,
              'error', ${error}::text,
              'label', case when ${label}::text = '' then coalesce(${appSettings.value} ->> 'label', '') else ${label}::text end),
            updated_at = now()
        where ${appSettings.key} = ${key}
          and ${due}
          and (${attemptAt} is null or ${attemptAt}::timestamptz <= ${retryCutoff}::timestamptz)
          and (${notBefore} is null or ${notBefore}::timestamptz <= ${nowIso}::timestamptz)
        returning ${appSettings.value} as value`),
    );
    const row = claimed[0];
    if (!row) return { status: 'active', notified: false };
    const raw = asRecord(row.value);
    const episode = parseSystemErrorEpisode(key, raw);
    if (!episode) return { status: 'active', notified: false };
    const repeat =
      raw.prevNotifiedAt !== null && raw.prevNotifiedAt !== undefined && raw.prevNotifiedAt !== '';
    const notified = await sendToErrorGroup(
      deps,
      config,
      startedCardFromRow(deps, episode, raw, repeat),
      logCtx,
    );
    if (notified) {
      safeInfo(
        deps,
        { ...logCtx, error, repeat },
        repeat
          ? 'Đã nhắc lại lỗi hệ thống tới nhóm Lark nhận lỗi'
          : 'Đã báo lỗi hệ thống tới nhóm Lark nhận lỗi',
      );
    } else {
      await revertNotified(db, deps, key, episode.episodeId, nowIso);
    }
    return { status: repeat ? 'repeated' : 'started', notified };
  } catch (error) {
    safeWarn(deps, { ...logCtx, err: logErr(error) }, 'Không ghi được đợt lỗi hệ thống');
    return { status: 'failed', notified: false };
  }
}

/** Nhãn hiển thị của lần kết thúc đợt (tên mới nhất), rỗng ⇒ lấy từ dòng. */
function resolutionLabel(resolution: SystemErrorResolution): string {
  if (resolution.kind === 'lark_webhook') return resolution.groupName;
  if (resolution.kind === 'channel') return resolution.channelName;
  return '';
}

/**
 * Kết thúc đợt lỗi: DELETE … RETURNING (kèm điều kiện okModels/minAgeMs với ai_outage) ⇒ đúng một bên gửi thẻ "hết lỗi"
 * (SYSTEM_ERROR_TITLES[kind].resolved). Trả true nếu đã xóa được dòng.
 * - Thẻ "hết lỗi" chỉ gửi khi đã xóa dòng VÀ dòng đó đã báo (lastNotifiedAt ≠ null), hoặc `options.always` và đã xóa
 *   được ít nhất một dòng. Không xóa được dòng nào ⇒ không gửi gì (kể cả `always`: tránh thẻ trùng khi chạy song song).
 * - Không phải ai_outage: xóa dòng đã báo ⇒ cùng câu lệnh ghi dòng "vừa hết lỗi" `system_error:recent:*` (resolvedAt) để
 *   đợt kế tiếp trong SYSTEM_ERROR_FLAP_WINDOW_MS được chống chập chờn (reportSystemError).
 * - ai_outage còn xóa (cùng điều kiện okModels/minAgeMs, dùng 'since'/'models' của dòng) mọi dòng cũ 'ai_outage_lark:%'
 *   (LEGACY_AI_OUTAGE_LARK_KEY_PREFIX); dòng cũ = nhóm nghiệp vụ đã nhận thẻ "AI tạm ngừng" ⇒ tính như đã báo.
 * KHÔNG BAO GIỜ ném lỗi (lỗi ⇒ log, false).
 */
export async function resolveSystemError(
  db: Db,
  deps: SystemErrorDeps,
  resolution: SystemErrorResolution,
  options?: ResolveSystemErrorOptions,
): Promise<boolean> {
  const key = systemErrorKey(resolution);
  try {
    const now = nowOf(deps);
    let deleted: { key: string; value: unknown }[];
    if (resolution.kind === 'ai_outage') {
      const legacy = LEGACY_AI_OUTAGE_LARK_KEY_PREFIX;
      const conds: SQL[] = [
        sql`(${appSettings.key} = ${key} or left(${appSettings.key}, ${legacy.length}) = ${legacy})`,
      ];
      if (resolution.minAgeMs !== undefined && resolution.minAgeMs > 0) {
        const cutoff = new Date(now.getTime() - resolution.minAgeMs).toISOString();
        conds.push(
          sql`coalesce(nullif(${appSettings.value} ->> 'since', '')::timestamptz, ${appSettings.createdAt}) <= ${cutoff}::timestamptz`,
        );
      }
      if (resolution.okModels !== undefined) {
        const okJson = JSON.stringify([...new Set(resolution.okModels)]);
        conds.push(sql`not exists (
          select 1 from jsonb_array_elements_text(coalesce(${appSettings.value} -> 'models', '[]'::jsonb)) m(model)
          where m.model <> all (array(select jsonb_array_elements_text(${okJson}::jsonb))))`);
      }
      deleted = rowsOf(
        await db.execute(
          sql`delete from ${appSettings} where ${sql.join(conds, sql` and `)} returning ${appSettings.key} as key, ${appSettings.value} as value`,
        ),
      ).map((r) => ({ key: String(r.key), value: r.value }));
    } else {
      // Xóa đợt + (nếu đợt đã báo) ghi dòng "vừa hết lỗi" — một câu lệnh (nguyên tử với lần báo lỗi chạy song song).
      deleted = rowsOf(
        await db.execute(sql`
          with d as (
            delete from ${appSettings} where ${appSettings.key} = ${key}
            returning ${appSettings.key} as key, ${appSettings.value} as value
          ), recent as (
            insert into ${appSettings} (key, value)
            select ${systemErrorRecentKey(resolution)}::text,
                   jsonb_build_object('resolvedAt', ${now.toISOString()}::text, 'kind', ${resolution.kind}::text)
            from d
            where nullif(d.value ->> 'lastNotifiedAt', '') is not null
            on conflict (key) do update set value = excluded.value, updated_at = now()
          )
          select key, value from d`),
      ).map((r) => ({ key: String(r.key), value: r.value }));
    }
    if (deleted.length === 0) return false;

    const main = deleted.find((r) => r.key === key);
    const episode = main ? parseSystemErrorEpisode(key, main.value) : null;
    const legacyRows = deleted.filter((r) => r.key !== key);
    const wasNotified = Boolean(episode?.lastNotifiedAt) || legacyRows.length > 0;
    const logCtx = {
      systemError: resolution.kind,
      key,
      ...(resolution.kind === 'lark_webhook' ? { larkGroupId: resolution.larkGroupId } : {}),
      ...(resolution.kind === 'channel' ? { channelAccountId: resolution.channelAccountId } : {}),
      ...(legacyRows.length > 0 ? { legacyRows: legacyRows.length } : {}),
    };
    if (!wasNotified && !options?.always) {
      safeInfo(deps, logCtx, 'Hết lỗi hệ thống (đợt chưa từng báo được ⇒ không gửi thẻ hết lỗi)');
      return true;
    }

    // since: dòng chính, không có ⇒ dòng cũ sớm nhất.
    const sinces = [
      episode?.since,
      ...legacyRows.map((r) => {
        const s = asRecord(r.value).since;
        return typeof s === 'string' ? s : undefined;
      }),
    ].filter((s): s is string => Boolean(s) && Number.isFinite(Date.parse(s!)));
    const since = sinces.sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? '';
    const config = await getLarkErrorConfig(db, deps.cipher);
    if (!config) {
      safeWarn(deps, logCtx, 'Hết lỗi hệ thống: chưa cấu hình nhóm Lark nhận thông báo lỗi ⇒ chỉ ghi log');
      return true;
    }
    const card = buildSystemErrorResolvedCard({
      kind: resolution.kind,
      since,
      at: now,
      appUrl: deps.appUrl,
      label: resolutionLabel(resolution) || episode?.label || '',
    });
    if (await sendToErrorGroup(deps, config, card, logCtx)) {
      safeInfo(deps, logCtx, 'Đã báo hết lỗi hệ thống tới nhóm Lark nhận lỗi');
    }
    return true;
  } catch (error) {
    safeWarn(
      deps,
      { systemError: resolution.kind, key, err: logErr(error) },
      'Không kết thúc được đợt lỗi hệ thống',
    );
    return false;
  }
}

/**
 * Nút "Gửi thử" của nhóm nhận lỗi. Chưa cấu hình ⇒ 'not_configured' (API trả 400). Lark từ chối ⇒ NÉM LarkNotifyError
 * (API ánh xạ 502) — hàm duy nhất của notifier được ném lỗi.
 */
export async function sendLarkErrorTest(db: Db, deps: SystemErrorDeps): Promise<'sent' | 'not_configured'> {
  const config = await getLarkErrorConfig(db, deps.cipher);
  if (!config) return 'not_configured';
  await notifyLark(
    config,
    buildSystemErrorTestCard({ appUrl: deps.appUrl, at: nowOf(deps) }),
    sendOptions(deps),
  );
  return 'sent';
}
