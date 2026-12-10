// Thông báo LỖI HỆ THỐNG qua Lark: chỉ gửi tới MỘT "nhóm nhận thông báo lỗi" do chủ cấu hình (app_settings
// 'lark_errors'), KHÔNG BAO GIỜ gửi vào nhóm nghiệp vụ (nhóm chung / nhóm theo chatbot). Chưa cấu hình ⇒ chỉ ghi log.
import { z } from 'zod';

// ---------- Cài đặt: Nhóm nhận thông báo lỗi ----------

/** GET/PUT /settings/lark/errors — secret không bao giờ trả ra client (chỉ `hasSecret`). Cùng dạng LarkSettingsDto. */
export interface LarkErrorSettingsDto {
  webhookUrl: string | null;
  hasSecret: boolean;
}

/**
 * PUT /settings/lark/errors. `webhookUrl` null = tắt (lỗi chỉ ghi log). `secret`: bỏ qua = giữ nguyên, null/'' = xóa,
 * chuỗi = đặt mới. Cùng kiểm tra như updateLarkSettingsSchema.
 */
export const updateLarkErrorSettingsSchema = z.object({
  webhookUrl: z
    .url({ protocol: /^https$/, error: 'Webhook phải là URL https' })
    .max(500)
    .nullable(),
  secret: z.string().max(200).nullable().optional(),
});
export type UpdateLarkErrorSettingsRequest = z.infer<typeof updateLarkErrorSettingsSchema>;

// ---------- Loại lỗi hệ thống ----------

/**
 * - `ai_outage`: AI tạm ngừng (hết tiền Gemini, quá tải…) — một đợt cho cả hệ thống.
 * - `lark_webhook`: gửi Lark vào MỘT nhóm nghiệp vụ hỏng (webhook sai/hết hạn, HTTP lỗi, hết giờ) — theo nhóm.
 * - `storage`: kho tệp (S3/SeaweedFS/ổ đĩa) không lưu được — một đợt cho cả hệ thống.
 * - `channel`: một trang/kênh mất kết nối (token hết hạn, lỗi đồng bộ) — theo kênh.
 */
export const SYSTEM_ERROR_KINDS = ['ai_outage', 'lark_webhook', 'storage', 'channel'] as const;
export type SystemErrorKind = (typeof SYSTEM_ERROR_KINDS)[number];

/** Tiêu đề thẻ Lark gửi nhóm lỗi: `started` = thẻ báo lỗi (một lần mỗi đợt), `resolved` = thẻ hết lỗi. */
export const SYSTEM_ERROR_TITLES: Record<SystemErrorKind, { started: string; resolved: string }> = {
  ai_outage: {
    started: '⚠️ AI tạm ngừng — bot không trả lời được',
    resolved: '✅ AI hoạt động lại — bot trả lời khách trở lại',
  },
  lark_webhook: {
    started: '⚠️ Không gửi được thông báo vào nhóm Lark',
    resolved: '✅ Nhóm Lark đã gửi lại được',
  },
  storage: {
    started: '⚠️ Kho ảnh lỗi — không lưu được tệp',
    resolved: '✅ Kho ảnh hoạt động lại',
  },
  channel: {
    started: '⚠️ Trang mất kết nối',
    resolved: '✅ Trang đã kết nối lại',
  },
};

/** Nhóm Lark nghiệp vụ đang lỗi: báo lại tối đa một thẻ mỗi chừng này ms trong lúc vẫn lỗi. */
export const LARK_WEBHOOK_ERROR_REPEAT_MS = 24 * 60 * 60_000;

/** Tên hiển thị nhóm chung (app_settings 'lark') trên thẻ lỗi. */
export const LARK_GLOBAL_GROUP_LABEL = 'Nhóm chung';
