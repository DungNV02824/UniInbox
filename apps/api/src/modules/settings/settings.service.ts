import {
  buildHandoffLarkCard,
  createLarkGroup,
  type CredentialsCipher,
  deleteLarkGroup,
  getAiSettings,
  getBusinessHours,
  getLarkConfig,
  getLarkErrorSettings,
  getLarkGroupConfig,
  getLarkSettings,
  type LarkConfig,
  LarkNotifyError,
  listLarkGroups,
  notifyLark,
  putAiSettings,
  putBusinessHours,
  putLarkErrorSettings,
  putLarkSettings,
  reportLarkWebhookOk,
  sendLarkErrorTest,
  type SystemErrorDeps,
  updateLarkGroup,
} from '@dezon/core';
import { type Db, larkGroups } from '@dezon/db';
import {
  type AiSettings,
  type BusinessHours,
  type CreateLarkGroupRequest,
  LARK_GLOBAL_GROUP_LABEL,
  type LarkErrorSettingsDto,
  type LarkGroupDto,
  type LarkSettingsDto,
  type UpdateLarkErrorSettingsRequest,
  type UpdateLarkGroupRequest,
  type UpdateLarkSettingsRequest,
} from '@dezon/shared';
import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { APP_CONFIG, type AppConfig } from '../../config';
import { HTTP_FETCH } from '../../infra/ai/ai.constants';
import { DB } from '../../infra/db/db.constants';
import { CREDENTIALS_CIPHER } from '../../infra/inbox/inbox.constants';
import { SYSTEM_ERROR_DEPS } from '../../infra/system-errors/system-errors.constants';

export const LARK_NOT_CONFIGURED_MESSAGE = 'Chưa cấu hình webhook Lark';
export const LARK_ERRORS_NOT_CONFIGURED_MESSAGE = 'Chưa cấu hình webhook nhóm nhận thông báo lỗi';
export const LARK_ERRORS_TEST_FAILED_PREFIX = 'Không gửi được thẻ thử tới nhóm nhận thông báo lỗi: ';

/** Cài đặt chung (app_settings): giờ làm việc, Lark, công tắc AI tổng. */
@Injectable()
export class SettingsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(CREDENTIALS_CIPHER) private readonly cipher: CredentialsCipher,
    @Inject(HTTP_FETCH) private readonly fetchFn: typeof fetch,
    @Inject(SYSTEM_ERROR_DEPS) private readonly systemErrors: SystemErrorDeps,
  ) {}

  getBusinessHours(): Promise<BusinessHours> {
    return getBusinessHours(this.db);
  }

  putBusinessHours(actorUserId: string, input: BusinessHours): Promise<BusinessHours> {
    return putBusinessHours(this.db, actorUserId, input);
  }

  getLark(): Promise<LarkSettingsDto> {
    return getLarkSettings(this.db);
  }

  putLark(actorUserId: string, input: UpdateLarkSettingsRequest): Promise<LarkSettingsDto> {
    return putLarkSettings(this.db, actorUserId, input, this.cipher);
  }

  getLarkErrors(): Promise<LarkErrorSettingsDto> {
    return getLarkErrorSettings(this.db);
  }

  putLarkErrors(actorUserId: string, input: UpdateLarkErrorSettingsRequest): Promise<LarkErrorSettingsDto> {
    return putLarkErrorSettings(this.db, actorUserId, input, this.cipher);
  }

  /**
   * Nút "Gửi thử" của nhóm nhận thông báo lỗi (core sendLarkErrorTest — chỉ webhook 'lark_errors', không bao giờ nhóm
   * nghiệp vụ). Chưa cấu hình ⇒ 400; Lark từ chối / không tới được ⇒ LarkNotifyError (502) kèm câu tiếng Việt rõ ràng.
   */
  async testLarkErrors(): Promise<{ ok: true }> {
    let result: 'sent' | 'not_configured';
    try {
      result = await sendLarkErrorTest(this.db, this.systemErrors);
    } catch (error) {
      if (error instanceof LarkNotifyError) {
        throw new LarkNotifyError(`${LARK_ERRORS_TEST_FAILED_PREFIX}${error.message}`);
      }
      throw error;
    }
    if (result === 'not_configured') throw new BadRequestException(LARK_ERRORS_NOT_CONFIGURED_MESSAGE);
    return { ok: true };
  }

  getAi(): Promise<AiSettings> {
    return getAiSettings(this.db);
  }

  putAi(actorUserId: string, input: AiSettings): Promise<AiSettings> {
    return putAiSettings(this.db, actorUserId, input);
  }

  /** Gửi thẻ thử tới webhook đang lưu (hoặc LARK_WEBHOOK_URL của env nếu chưa từng lưu). Lỗi ⇒ LarkNotifyError (502). */
  async testLark(): Promise<{ ok: true }> {
    const settings = await this.larkConfig();
    if (!settings) throw new BadRequestException(LARK_NOT_CONFIGURED_MESSAGE);
    await notifyLark(settings, this.testCard(), { fetch: this.fetchFn });
    // Gửi thử được ⇒ nhóm chung đang có đợt "không gửi được" thì kết thúc (thẻ "đã gửi lại được" tới nhóm lỗi).
    await reportLarkWebhookOk(this.db, this.systemErrors, {
      larkGroupId: null,
      groupName: LARK_GLOBAL_GROUP_LABEL,
    });
    return { ok: true };
  }

  listLarkGroups(): Promise<LarkGroupDto[]> {
    return listLarkGroups(this.db);
  }

  createLarkGroup(actorUserId: string, input: CreateLarkGroupRequest): Promise<LarkGroupDto> {
    return createLarkGroup(this.db, actorUserId, input, this.cipher);
  }

  updateLarkGroup(actorUserId: string, id: string, input: UpdateLarkGroupRequest): Promise<LarkGroupDto> {
    return updateLarkGroup(this.db, actorUserId, id, input, this.cipher);
  }

  deleteLarkGroup(actorUserId: string, id: string): Promise<void> {
    return deleteLarkGroup(this.db, actorUserId, id);
  }

  /**
   * Gửi thẻ thử tới webhook của MỘT nhóm Lark. Không có nhóm ⇒ 404; secret không đọc được ⇒ 400;
   * Lark từ chối ⇒ LarkNotifyError (502) như nút thử của nhóm chung.
   */
  async testLarkGroup(id: string): Promise<{ ok: true }> {
    const settings = await getLarkGroupConfig(this.db, this.cipher, id);
    await notifyLark(settings, this.testCard(), { fetch: this.fetchFn });
    await reportLarkWebhookOk(this.db, this.systemErrors, {
      larkGroupId: id,
      groupName: await this.larkGroupName(id),
    });
    return { ok: true };
  }

  private async larkGroupName(id: string): Promise<string> {
    const [row] = await this.db
      .select({ name: larkGroups.name })
      .from(larkGroups)
      .where(eq(larkGroups.id, id))
      .limit(1);
    return row?.name ?? '';
  }

  private testCard() {
    return buildHandoffLarkCard({
      test: true,
      contactName: 'Khách hàng thử',
      channelName: 'Dezon Inbox',
      reasonLabel: 'Thử kết nối Lark',
      summary: 'Đây là thẻ thử. Khi AI chuyển hội thoại cho người thật, thông báo sẽ hiện như thế này.',
      conversationUrl: `${this.config.APP_URL.replace(/\/+$/, '')}/inbox`,
    });
  }

  /**
   * Đúng quy tắc của worker (getLarkConfig của core): env LARK_WEBHOOK_URL/SECRET chỉ dùng khi admin CHƯA
   * TỪNG lưu cấu hình Lark; đã lưu (kể cả xóa webhook) thì DB thắng ⇒ webhook rỗng = Lark đang tắt.
   */
  private larkConfig(): Promise<LarkConfig | null> {
    return getLarkConfig(this.db, this.cipher, {
      webhookUrl: this.config.LARK_WEBHOOK_URL ?? null,
      secret: this.config.LARK_WEBHOOK_SECRET ?? null,
    });
  }
}
