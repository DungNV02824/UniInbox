'use client';

import { AlertTriangle, Info, RefreshCw } from 'lucide-react';
import type { LarkErrorSettingsDto } from '@dezon/shared';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { errorText } from '@/lib/inbox-queries';
import {
  LARK_ERRORS_COPY,
  larkErrorKindItems,
  useLarkErrorSettings,
  useSaveLarkErrorSettings,
  useTestLarkErrorSettings,
} from '@/lib/lark-errors';
import { LarkWebhookForm, type LarkWebhookFormCopy } from './lark-webhook-form';

const FORM_COPY: LarkWebhookFormCopy = {
  urlLabel: LARK_ERRORS_COPY.urlLabel,
  urlHint: LARK_ERRORS_COPY.urlHint,
  saveError: LARK_ERRORS_COPY.saveError,
  testReady: LARK_ERRORS_COPY.testReady,
  testSuccess: LARK_ERRORS_COPY.testSuccess,
};

const noop = () => {};

/** Được key theo dữ liệu đã lưu ⇒ lưu xong form + trạng thái mutation nạp lại từ đầu. */
function LarkErrorsForm({
  saved,
  onDirtyChange,
}: {
  saved: LarkErrorSettingsDto;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const save = useSaveLarkErrorSettings();
  const test = useTestLarkErrorSettings();
  return (
    <LarkWebhookForm saved={saved} onDirtyChange={onDirtyChange} save={save} test={test} copy={FORM_COPY} />
  );
}

/** "Nhóm nhận thông báo lỗi": MỘT nhóm Lark riêng cho lỗi hệ thống, tách khỏi nhóm chung / nhóm theo chatbot. */
export function LarkErrorsSection({
  onDirtyChange = noop,
}: {
  onDirtyChange?: (dirty: boolean) => void;
} = {}) {
  const query = useLarkErrorSettings();
  return (
    <div className="flex flex-col gap-3 border-t pt-4">
      <div className="flex min-w-0 flex-col gap-0.5">
        <h3 className="flex items-center gap-1.5 text-sm font-semibold">
          <AlertTriangle className="size-4 text-muted-foreground" aria-hidden />
          {LARK_ERRORS_COPY.title}
        </h3>
        <p className="text-sm text-muted-foreground">{LARK_ERRORS_COPY.description}</p>
        <ul className="mt-1 list-disc pl-5 text-sm text-muted-foreground">
          {larkErrorKindItems().map((item) => (
            <li key={item.kind}>{item.label}</li>
          ))}
        </ul>
      </div>

      {query.isPending ? (
        <div className="flex flex-col gap-3" aria-hidden>
          <Skeleton className="h-9 w-full" />
          <Skeleton className="h-9 w-full" />
        </div>
      ) : query.isError ? (
        <Alert variant="destructive">
          <AlertDescription className="flex flex-col gap-2">
            {errorText(query.error, LARK_ERRORS_COPY.loadError)}
            <Button variant="outline" size="sm" className="w-fit" onClick={() => void query.refetch()}>
              <RefreshCw aria-hidden />
              Thử lại
            </Button>
          </AlertDescription>
        </Alert>
      ) : (
        <>
          {!query.data.webhookUrl && (
            <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-100">
              <Info className="mt-0.5 size-4 shrink-0" aria-hidden />
              {LARK_ERRORS_COPY.notConfigured}
            </div>
          )}
          <LarkErrorsForm key={JSON.stringify(query.data)} saved={query.data} onDirtyChange={onDirtyChange} />
        </>
      )}
    </div>
  );
}
