// "Nhóm nhận thông báo lỗi" (Cài đặt → Lark): chữ hiển thị + hook tải/lưu/gửi thử. Lỗi hệ thống chỉ gửi vào MỘT nhóm
// này (app_settings 'lark_errors'), không bao giờ vào nhóm nghiệp vụ; chưa cấu hình ⇒ máy chủ chỉ ghi log.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  SYSTEM_ERROR_KINDS,
  type LarkErrorSettingsDto,
  type SystemErrorKind,
  type UpdateLarkErrorSettingsRequest,
} from '@dezon/shared';
import { useToast } from '@/components/ui/toast';
import { settingsApi, settingsKeys } from '@/lib/settings-api';

/** Mô tả ngắn từng loại lỗi (đúng thứ tự SYSTEM_ERROR_KINDS) cho đoạn giải thích trên trang Cài đặt. */
export const LARK_ERROR_KIND_LABELS: Record<SystemErrorKind, string> = {
  ai_outage: 'AI tạm ngừng (hết tiền, quá tải…) và khi AI chạy lại',
  lark_webhook: 'Không gửi được thông báo vào một nhóm Lark nghiệp vụ (webhook hỏng/hết hạn)',
  storage: 'Kho ảnh/tệp lỗi, không lưu được ảnh khách gửi hoặc ảnh tải lên (ổ đĩa có thể đầy)',
  channel: 'Trang/kênh mất kết nối (token hết hạn, lỗi đồng bộ)',
};

export function larkErrorKindItems(): { kind: SystemErrorKind; label: string }[] {
  return SYSTEM_ERROR_KINDS.map((kind) => ({ kind, label: LARK_ERROR_KIND_LABELS[kind] }));
}

export const LARK_ERRORS_COPY = {
  title: 'Nhóm nhận thông báo lỗi',
  description:
    'Lỗi hệ thống chỉ gửi vào MỘT nhóm Lark này — nhóm chung và nhóm theo chatbot không còn nhận thẻ báo lỗi. Mỗi lỗi chỉ báo một thẻ khi bắt đầu và một thẻ khi đã ổn lại.',
  notConfigured: 'Chưa cài nhóm nhận lỗi — lỗi hệ thống hiện chỉ được ghi log, không gửi Lark.',
  urlLabel: 'Webhook URL của bot nhóm nhận lỗi',
  urlHint:
    'Nên dùng một nhóm Lark riêng cho người kỹ thuật/quản lý. Trong nhóm: Cài đặt → Bot → Thêm bot → Custom Bot, chép Webhook URL dán vào đây. Để trống = lỗi chỉ ghi log.',
  savedToast: 'Đã lưu nhóm nhận thông báo lỗi',
  saveError: 'Không lưu được nhóm nhận thông báo lỗi.',
  loadError: 'Không tải được cấu hình nhóm nhận thông báo lỗi.',
  testReady: 'Gửi một thẻ thử vào nhóm nhận lỗi',
  testSuccess: 'Đã gửi thẻ thử. Kiểm tra nhóm nhận lỗi trên Lark.',
} as const;

export function useLarkErrorSettings() {
  return useQuery({ queryKey: settingsKeys.larkErrors, queryFn: () => settingsApi.getLarkErrors() });
}

/** Lưu xong ghi thẳng vào cache (form được key theo dữ liệu đã lưu nên tự nạp lại) và báo "Đã lưu". */
export function useSaveLarkErrorSettings() {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation<LarkErrorSettingsDto, Error, UpdateLarkErrorSettingsRequest>({
    mutationFn: (body) => settingsApi.putLarkErrors(body),
    onSuccess: (data) => {
      qc.setQueryData(settingsKeys.larkErrors, data);
      toast({ title: LARK_ERRORS_COPY.savedToast, variant: 'success' });
    },
  });
}

export function useTestLarkErrorSettings() {
  return useMutation<unknown, Error, void>({ mutationFn: () => settingsApi.testLarkErrors() });
}
