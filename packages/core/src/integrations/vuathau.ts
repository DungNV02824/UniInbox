// Tích hợp Vua Thầu (hồ sơ công trình CTV gửi qua chatbot "Cập nhật công trình"):
//   - Báo (notify): bot vừa ghi nhật ký công trình ⇒ POST sang Vua Thầu (mạng nội bộ, có chữ ký HMAC). Vua Thầu
//     nhận báo thì gọi lại API đọc (bên dưới) lấy dữ liệu — lời báo chỉ chứa id, không chứa dữ liệu khách.
//   - Đọc (export): API riêng cho Vua Thầu (khoá VUATHAU_API_KEY) trả nhật ký công trình kèm người gửi, ảnh / video,
//     thông tin khách; tải file chỉ được file đính trong tin thuộc nhật ký công trình.
// Vua Thầu không còn đọc thẳng DB / kho S3 của UniInbox: hai bên chỉ phụ thuộc hợp đồng JSON này.
import { createHmac } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { DbLike } from '../inbox/read-model';

/** Một trường nhật ký công trình (địa chỉ, nhà thầu, SĐT nhà thầu, tọa độ, tiến độ…). */
export interface VuaThauField {
  key: string;
  label: string;
  value: string;
}

export interface VuaThauMedia {
  key: string;
  mime: string;
  sent_at: string;
}

/** Một dòng nhật ký công trình xuất cho Vua Thầu. */
export interface VuaThauProjectLog {
  id: string;
  conversation_id: string;
  created_at: string;
  updated_at: string;
  fields: VuaThauField[];
  contact: {
    id: string;
    name: string;
    phone: string;
    /** khoá ⇒ { label, value } (need, khu_vuc, so_tai_khoan…) */
    profile_fields: Record<string, { label?: string; value?: string }>;
  };
  images: VuaThauMedia[];
  videos: VuaThauMedia[];
}

/** Thông tin đầy đủ một khách (khung "Thông tin khách"), để Vua Thầu đồng bộ hồ sơ CTV. */
export interface VuaThauContact {
  id: string;
  name: string;
  phone: string;
  email: string;
  avatar: string;
  tags: string[];
  notes: string;
  profile_fields: Record<string, { label?: string; value?: string }>;
  updated_at: string;
}

export const VUATHAU_EXPORT_MAX_LIMIT = 200;

// Danh sách id truyền 1 chuỗi "a,b,c" rồi string_to_array trong SQL: drizzle tách mảng JS trong sql`` thành
// nhiều tham số ($1, $2) nên `any(${ids}::text[])` lỗi cú pháp. Id là uuid (không có dấu phẩy).
const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString());

/**
 * Nhật ký công trình cập nhật sau mốc (updated_at, id) — tăng dần, tối đa `limit` (1..200). Mốc trống ⇒ từ đầu.
 * updated_at làm tròn mili giây (JSON / Date của JS chỉ tới mili giây: mốc trả về dùng lại được, không lấy lặp).
 * Ảnh / video: đính kèm trong các tin thuộc nhật ký (message_ids), theo giờ gửi.
 */
export async function exportProjectLogs(
  db: DbLike,
  input: { afterAt?: Date | null; afterId?: string | null; limit: number },
): Promise<VuaThauProjectLog[]> {
  const limit = Math.min(Math.max(1, Math.trunc(input.limit) || 1), VUATHAU_EXPORT_MAX_LIMIT);
  const afterAt = input.afterAt ?? new Date(0);
  const afterId = input.afterId ?? '';
  const logs = await db.execute<{
    id: string;
    conversation_id: string;
    created_at: Date;
    updated_at: Date;
    fields: unknown;
    message_ids: string[];
    contact_id: string;
    name: string | null;
    phone: string | null;
    profile_fields: unknown;
  }>(sql`
    select pl.id::text as id, cv.id::text as conversation_id, pl.created_at,
      date_trunc('milliseconds', pl.updated_at) as updated_at, pl.fields,
      pl.message_ids::text[] as message_ids, ct.id::text as contact_id, ct.display_name as name, ct.phone,
      coalesce(ct.profile_fields, '{}'::jsonb) as profile_fields
    from project_logs pl
    join conversations cv on cv.id = pl.conversation_id
    join contacts ct on ct.id = cv.contact_id
    where (date_trunc('milliseconds', pl.updated_at), pl.id::text) > (${afterAt}, ${afterId})
    order by date_trunc('milliseconds', pl.updated_at), pl.id::text
    limit ${limit}`);
  if (logs.rows.length === 0) return [];

  const ids = logs.rows.map((r) => r.id);
  const media = await db.execute<{
    log_id: string;
    type: string;
    key: string;
    mime: string;
    sent_at: Date;
  }>(sql`
    select pl.id::text as log_id, a->>'type' as type, a->>'storage_key' as key,
      coalesce(a->>'mime', case when a->>'type' = 'video' then 'video/mp4' else 'image/jpeg' end) as mime,
      coalesce(m.sent_at, m.created_at) as sent_at
    from project_logs pl
    join messages m on m.id = any(pl.message_ids)
    cross join lateral jsonb_array_elements(
      case when jsonb_typeof(m.attachments) = 'array' then m.attachments else '[]'::jsonb end) a
    where pl.id::text = any(string_to_array(${ids.join(',')}, ',')) and a->>'type' in ('image', 'video')
      and coalesce(a->>'storage_key', '') <> ''
    order by pl.id, coalesce(m.sent_at, m.created_at), m.id`);
  const byLog = new Map<string, { images: VuaThauMedia[]; videos: VuaThauMedia[] }>();
  for (const r of media.rows) {
    const entry = byLog.get(r.log_id) ?? { images: [], videos: [] };
    const item = { key: r.key, mime: r.mime, sent_at: iso(r.sent_at) };
    (r.type === 'video' ? entry.videos : entry.images).push(item);
    byLog.set(r.log_id, entry);
  }

  return logs.rows.map((r) => ({
    id: r.id,
    conversation_id: r.conversation_id,
    created_at: iso(r.created_at),
    updated_at: iso(r.updated_at),
    fields: Array.isArray(r.fields) ? (r.fields as VuaThauField[]) : [],
    contact: {
      id: r.contact_id,
      name: r.name ?? '',
      phone: r.phone ?? '',
      profile_fields: (r.profile_fields ?? {}) as VuaThauContact['profile_fields'],
    },
    images: byLog.get(r.id)?.images ?? [],
    videos: byLog.get(r.id)?.videos ?? [],
  }));
}

/** Thông tin khách theo id (tối đa 200 id / lần). Id lạ / không có ⇒ bỏ qua. */
export async function exportContacts(db: DbLike, ids: string[]): Promise<Record<string, VuaThauContact>> {
  const wanted = [...new Set(ids.map((s) => s.trim()).filter((s) => /^[0-9a-f-]{36}$/i.test(s)))].slice(
    0,
    VUATHAU_EXPORT_MAX_LIMIT,
  );
  if (wanted.length === 0) return {};
  const rows = await db.execute<{
    id: string;
    name: string | null;
    phone: string | null;
    email: string | null;
    avatar: string | null;
    tags: string[] | null;
    notes: string | null;
    profile_fields: unknown;
    updated_at: Date;
  }>(sql`
    select id::text as id, display_name as name, phone, email, avatar_url as avatar, tags, notes,
      coalesce(profile_fields, '{}'::jsonb) as profile_fields, updated_at
    from contacts where id::text = any(string_to_array(${wanted.join(',')}, ','))`);
  const out: Record<string, VuaThauContact> = {};
  for (const r of rows.rows) {
    out[r.id] = {
      id: r.id,
      name: r.name ?? '',
      phone: r.phone ?? '',
      email: r.email ?? '',
      avatar: r.avatar ?? '',
      tags: r.tags ?? [],
      notes: r.notes ?? '',
      profile_fields: (r.profile_fields ?? {}) as VuaThauContact['profile_fields'],
      updated_at: iso(r.updated_at),
    };
  }
  return out;
}

// Fanpage CTV: kênh đã có nhật ký công trình (Cập nhật công trình, Vua Thầu...) — tự nhận, không cần cấu hình.
const CTV_CHANNELS = sql`(select distinct cv2.channel_account_id from project_logs pl2
  join conversations cv2 on cv2.id = pl2.conversation_id)`;

/** Một tin khách có ảnh trên fanpage CTV (kể cả tin bot KHÔNG ghi vào nhật ký công trình). */
export interface VuaThauPhotoMessage {
  id: string;
  conversation_id: string;
  sent_at: string;
  /** Tin đã nằm trong một nhật ký công trình (Vua Thầu nhập theo nhật ký) */
  in_project_log: boolean;
  contact: VuaThauProjectLog['contact'];
  images: Array<{ key: string; mime: string }>;
}

/**
 * Tin khách có ảnh (đã lưu vào kho) trên fanpage CTV, gửi từ `since`, tăng dần theo (sent_at làm tròn mili giây, id),
 * sau mốc (afterAt, afterId), tối đa `limit` (1..500). Chatbot chỉ ghi nhật ký khi AI nhận ra công trình (bỏ sót
 * ~40% tin có ảnh): Vua Thầu dùng danh sách này để gom ảnh bị sót thành hồ sơ "Chờ phân loại".
 */
export async function exportPhotoMessages(
  db: DbLike,
  input: { since: Date; afterAt?: Date | null; afterId?: string | null; limit: number },
): Promise<VuaThauPhotoMessage[]> {
  const limit = Math.min(Math.max(1, Math.trunc(input.limit) || 1), 500);
  const afterAt = input.afterAt ?? new Date(0);
  const afterId = input.afterId ?? '';
  const rows = await db.execute<{
    id: string;
    conversation_id: string;
    sent_at: Date;
    in_log: boolean;
    contact_id: string;
    name: string | null;
    phone: string | null;
    profile_fields: unknown;
    images: Array<{ key: string; mime: string }> | null;
  }>(sql`
    select m.id::text as id, cv.id::text as conversation_id, date_trunc('milliseconds', m.sent_at) as sent_at,
      exists (select 1 from project_logs pl where m.id = any(pl.message_ids)) as in_log,
      ct.id::text as contact_id, ct.display_name as name, ct.phone,
      coalesce(ct.profile_fields, '{}'::jsonb) as profile_fields,
      (select jsonb_agg(jsonb_build_object('key', a->>'storage_key', 'mime', coalesce(a->>'mime', 'image/jpeg')))
        from jsonb_array_elements(m.attachments) a
        where a->>'type' = 'image' and coalesce(a->>'storage_key', '') <> '') as images
    from messages m
    join conversations cv on cv.id = m.conversation_id
    join contacts ct on ct.id = cv.contact_id
    where cv.channel_account_id in ${CTV_CHANNELS}
      and m.sender_type = 'customer'
      and m.attachments @> '[{"type":"image"}]'::jsonb
      and m.sent_at >= ${input.since}
      and (date_trunc('milliseconds', m.sent_at), m.id::text) > (${afterAt}, ${afterId})
    order by date_trunc('milliseconds', m.sent_at), m.id::text
    limit ${limit}`);
  return rows.rows
    .filter((r) => (r.images ?? []).length > 0)
    .map((r) => ({
      id: r.id,
      conversation_id: r.conversation_id,
      sent_at: iso(r.sent_at),
      in_project_log: Boolean(r.in_log),
      contact: {
        id: r.contact_id,
        name: r.name ?? '',
        phone: r.phone ?? '',
        profile_fields: (r.profile_fields ?? {}) as VuaThauContact['profile_fields'],
      },
      images: r.images ?? [],
    }));
}

/** Một tin có thể báo đã trả tiền CTV (chữ về trả tiền, hoặc ảnh nhân viên gửi — có thể là biên lai). */
export interface VuaThauPaymentMessage {
  id: string;
  conversation_id: string;
  sent_at: string;
  /** 'agent' | 'customer' */
  sender: string;
  /** Tối đa 2000 ký tự. */
  text: string;
  contact: { id: string; name: string; phone: string };
  /** Chỉ ảnh của tin nhân viên. */
  images: Array<{ key: string; mime: string }>;
}

// Chữ hay gặp khi nói về trả tiền (có dấu / không dấu / viết tắt). Rộng tay: Vua Thầu phân loại tiếp.
const PAYMENT_TEXT =
  '(thanh ?to[aá]n|thanh ?toán|chuy[eể]n ?kho[aả]n|chuy[eể]n ?ti[eề]n|nh[aậ]n (được |duoc |dc |đc )?(ti[eề]n|l[uư][oơ]ng|ck)|bi[eê]n ?lai|[dđ][aã] (tr[aả]|ck|bank|chuy[eể]n|nh[aậ]n)|(^|[^[:alnum:]])(ck|bill|banking)([^[:alnum:]]|$))';
// lower() của Postgres không đổi được chữ hoa có dấu khi locale là C: tự đổi các chữ dùng trong PAYMENT_TEXT.
const UPPER_VN = 'ÀÁẢÃẠẬÊỂỀƯĐƠỢ';
const LOWER_VN = 'àáảãạậêểềưđơợ';

/**
 * Chỉ đọc: tin trên fanpage CTV gửi từ `since` có chữ về trả tiền (nhân viên hoặc CTV viết), và ảnh nhân viên gửi
 * (có thể là biên lai). Bỏ tin chatbot. Tăng dần theo (sent_at làm tròn mili giây, id), sau mốc, tối đa `limit` (1..500).
 */
export async function exportPaymentMessages(
  db: DbLike,
  input: { since: Date; afterAt?: Date | null; afterId?: string | null; limit: number },
): Promise<VuaThauPaymentMessage[]> {
  const limit = Math.min(Math.max(1, Math.trunc(input.limit) || 1), 500);
  const afterAt = input.afterAt ?? new Date(0);
  const afterId = input.afterId ?? '';
  const rows = await db.execute<{
    id: string;
    conversation_id: string;
    sent_at: Date;
    sender: string;
    text: string | null;
    contact_id: string;
    name: string | null;
    phone: string | null;
    images: Array<{ key: string; mime: string }> | null;
  }>(sql`
    select m.id::text as id, cv.id::text as conversation_id, date_trunc('milliseconds', m.sent_at) as sent_at,
      m.sender_type::text as sender, m.text, ct.id::text as contact_id, ct.display_name as name, ct.phone,
      case when m.sender_type = 'agent' then
        (select jsonb_agg(jsonb_build_object('key', a->>'storage_key', 'mime', coalesce(a->>'mime', 'image/jpeg')))
          from jsonb_array_elements(m.attachments) a
          where a->>'type' = 'image' and coalesce(a->>'storage_key', '') <> '') end as images
    from messages m
    join conversations cv on cv.id = m.conversation_id
    join contacts ct on ct.id = cv.contact_id
    where cv.channel_account_id in ${CTV_CHANNELS}
      and m.sender_type in ('agent', 'customer')
      and m.sent_at >= ${input.since}
      and (lower(translate(normalize(coalesce(m.text, ''), NFC), ${UPPER_VN}, ${LOWER_VN})) ~ ${PAYMENT_TEXT}
        or (m.sender_type = 'agent' and m.attachments @> '[{"type":"image"}]'::jsonb))
      and (date_trunc('milliseconds', m.sent_at), m.id::text) > (${afterAt}, ${afterId})
    order by date_trunc('milliseconds', m.sent_at), m.id::text
    limit ${limit}`);
  return rows.rows.map((r) => ({
    id: r.id,
    conversation_id: r.conversation_id,
    sent_at: iso(r.sent_at),
    sender: r.sender,
    text: (r.text ?? '').slice(0, 2000),
    contact: { id: r.contact_id, name: r.name ?? '', phone: r.phone ?? '' },
    images: r.images ?? [],
  }));
}

/**
 * File `key` có phải ảnh / video khách gửi trên fanpage CTV không (gồm mọi file của nhật ký công trình) — API tải
 * file cho Vua Thầu chỉ mở được các file này (không đọc được file của fanpage khác trong kho).
 */
export async function isProjectLogMedia(db: DbLike, key: string): Promise<{ mime: string } | null> {
  if (!key || key.length > 512) return null;
  const rows = await db.execute<{ mime: string }>(sql`
    select coalesce(a->>'mime', 'application/octet-stream') as mime
    from messages m
    join conversations cv on cv.id = m.conversation_id
    cross join lateral jsonb_array_elements(
      case when jsonb_typeof(m.attachments) = 'array' then m.attachments else '[]'::jsonb end) a
    where cv.channel_account_id in ${CTV_CHANNELS}
      and m.attachments @> jsonb_build_array(jsonb_build_object('storage_key', ${key}::text))
      and a->>'storage_key' = ${key} and a->>'type' in ('image', 'video')
    limit 1`);
  return rows.rows[0] ?? null;
}

// ---------- Báo sang Vua Thầu ----------

export interface VuaThauNotifier {
  /** Báo các nhật ký công trình vừa ghi. KHÔNG BAO GIỜ ném (lỗi chỉ log warn). */
  notify(projectLogIds: string[]): Promise<void>;
}

export interface VuaThauNotifierOptions {
  /** VUATHAU_NOTIFY_URL, vd http://vtnt-api:8080/api/v1/integrations/uniinbox/notify (mạng nội bộ). */
  url: string;
  /** VUATHAU_NOTIFY_SECRET: khoá ký HMAC-SHA256. */
  secret: string;
  logger: { warn(obj: Record<string, unknown>, msg: string): void };
  fetch?: typeof fetch;
  /** Số lần thử (mặc định 3) và thời gian chờ giữa các lần (ms, mặc định 1000 ⇒ 1s, 3s). */
  attempts?: number;
  backoffMs?: number;
  timeoutMs?: number;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
}

/** Chữ ký: hex(HMAC-SHA256(secret, `${timestamp}.${body}`)) — Vua Thầu kiểm và từ chối lời báo cũ hơn 5 phút. */
export function signVuaThau(secret: string, timestamp: string, body: string): string {
  return createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

export function createVuaThauNotifier(opts: VuaThauNotifierOptions): VuaThauNotifier {
  const doFetch = opts.fetch ?? fetch;
  const attempts = opts.attempts ?? 3;
  const backoff = opts.backoffMs ?? 1000;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  return {
    async notify(ids) {
      if (ids.length === 0) return;
      const timestamp = String(Math.floor((opts.now?.() ?? new Date()).getTime() / 1000));
      const body = JSON.stringify({ event: 'project_logs.created', ids });
      const signature = signVuaThau(opts.secret, timestamp, body);
      for (let i = 0; i < attempts; i++) {
        try {
          const res = await doFetch(opts.url, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-uniinbox-timestamp': timestamp,
              'x-uniinbox-signature': `sha256=${signature}`,
            },
            body,
            signal: AbortSignal.timeout(opts.timeoutMs ?? 5000),
          });
          if (res.ok) return;
          // 4xx (sai khoá, sai định dạng): thử lại cũng không được
          if (res.status >= 400 && res.status < 500) {
            opts.logger.warn(
              { status: res.status, count: ids.length },
              'Vua Thầu từ chối lời báo nhật ký công trình',
            );
            return;
          }
        } catch (error) {
          if (i === attempts - 1) {
            opts.logger.warn(
              { err: error instanceof Error ? error.message : String(error), count: ids.length },
              'Không báo được Vua Thầu (Vua Thầu sẽ tự lấy bù)',
            );
            return;
          }
        }
        if (i < attempts - 1) await sleep(backoff * (2 * i + 1));
      }
      opts.logger.warn({ count: ids.length }, 'Không báo được Vua Thầu (Vua Thầu sẽ tự lấy bù)');
    },
  };
}
