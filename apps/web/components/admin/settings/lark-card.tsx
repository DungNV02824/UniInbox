'use client';

import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw, Webhook } from 'lucide-react';
import type { LarkSettingsDto } from '@dezon/shared';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toast';
import { errorText } from '@/lib/inbox-queries';
import { settingsApi, settingsKeys } from '@/lib/settings-api';
import { LarkErrorsSection } from './lark-errors-section';
import { LarkGroupsSection } from './lark-groups-section';
import { LarkWebhookForm, type LarkWebhookFormCopy } from './lark-webhook-form';
import { SettingsSection } from './settings-section';

const GLOBAL_COPY: LarkWebhookFormCopy = {
  urlLabel: 'Webhook URL của bot nhóm Lark',
  urlHint:
    'Trong nhóm Lark: Cài đặt → Bot → Thêm bot → Custom Bot, chép Webhook URL dán vào đây. Để trống = không gửi Lark.',
  saveError: 'Không lưu được cấu hình Lark.',
  testReady: 'Gửi một thẻ thử vào nhóm Lark',
  testSuccess: 'Đã gửi thẻ thử. Kiểm tra nhóm Lark — thẻ có nút “Mở hội thoại”.',
};

/** Nhóm chung (app_settings 'lark'). */
function LarkForm({
  saved,
  onDirtyChange,
}: {
  saved: LarkSettingsDto;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const save = useMutation({
    mutationFn: settingsApi.putLark,
    onSuccess: (data) => {
      qc.setQueryData(settingsKeys.lark, data);
      toast({ title: 'Đã lưu cấu hình Lark', variant: 'success' });
    },
  });
  const test = useMutation({ mutationFn: () => settingsApi.testLark() });
  return (
    <LarkWebhookForm saved={saved} onDirtyChange={onDirtyChange} save={save} test={test} copy={GLOBAL_COPY} />
  );
}

export function LarkCard({ onDirtyChange }: { onDirtyChange: (dirty: boolean) => void }) {
  const query = useQuery({ queryKey: settingsKeys.lark, queryFn: () => settingsApi.getLark() });
  // Nhóm chung (LarkForm) + dialog thêm/sửa nhóm theo chatbot + nhóm nhận lỗi đều tính là "chưa lưu".
  const [dirtyForm, setDirtyForm] = useState(false);
  const [dirtyGroup, setDirtyGroup] = useState(false);
  const [dirtyErrors, setDirtyErrors] = useState(false);
  useEffect(
    () => onDirtyChange(dirtyForm || dirtyGroup || dirtyErrors),
    [dirtyForm, dirtyGroup, dirtyErrors, onDirtyChange],
  );
  return (
    <SettingsSection
      icon={Webhook}
      title="Thông báo Lark"
      description="Khi bot chuyển hội thoại cho người thật, hệ thống gửi thẻ vào nhóm Lark (tên khách, Trang, lý do, tóm tắt, nút mở hội thoại) và nhắc lại nếu 15 phút chưa ai nhận. Thông báo trong hệ thống luôn bật."
    >
      {query.isPending ? (
        <div className="flex flex-col gap-3" aria-hidden>
          <Skeleton className="h-9 w-full" />
          <Skeleton className="h-9 w-full" />
        </div>
      ) : query.isError ? (
        <Alert variant="destructive">
          <AlertDescription className="flex flex-col gap-2">
            {errorText(query.error, 'Không tải được cấu hình Lark.')}
            <Button variant="outline" size="sm" className="w-fit" onClick={() => void query.refetch()}>
              <RefreshCw aria-hidden />
              Thử lại
            </Button>
          </AlertDescription>
        </Alert>
      ) : (
        <LarkForm key={JSON.stringify(query.data)} saved={query.data} onDirtyChange={setDirtyForm} />
      )}
      <LarkGroupsSection onDirtyChange={setDirtyGroup} />
      <LarkErrorsSection onDirtyChange={setDirtyErrors} />
    </SettingsSection>
  );
}
