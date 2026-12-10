// API đọc riêng cho Vua Thầu (hồ sơ công trình CTV gửi qua chatbot). Không dùng đăng nhập nhân viên: khoá
// VUATHAU_API_KEY (Authorization: Bearer <khoá>), chỉ đọc. Chưa cấu hình khoá ⇒ 404 (coi như không có API).
// Gọi qua mạng nội bộ docker (vtnt-api ⇒ dezon-inbox-api:4000), không qua Internet.
import { timingSafeEqual } from 'node:crypto';
import {
  exportContacts,
  exportPaymentMessages,
  exportPhotoMessages,
  exportProjectLogs,
  isProjectLogMedia,
  type MediaStorage,
  type VuaThauContact,
  type VuaThauPaymentMessage,
  type VuaThauPhotoMessage,
  type VuaThauProjectLog,
} from '@dezon/core';
import type { Db } from '@dezon/db';
import {
  BadRequestException,
  Controller,
  Get,
  Headers,
  Inject,
  NotFoundException,
  Query,
  ServiceUnavailableException,
  StreamableFile,
  UnauthorizedException,
} from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../../config';
import { DB } from '../../infra/db/db.constants';
import { MEDIA_STORAGE, STORAGE_NOT_CONFIGURED_MESSAGE } from '../../infra/storage/storage.constants';
import { Public } from '../auth/decorators/public.decorator';

@Controller('integrations/vuathau')
export class VuaThauController {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(DB) private readonly db: Db,
    @Inject(MEDIA_STORAGE) private readonly storage: MediaStorage | null,
  ) {}

  private check(authorization: string | undefined): void {
    const key = this.config.VUATHAU_API_KEY;
    if (!key) throw new NotFoundException();
    const got = /^Bearer\s+(.+)$/i.exec(authorization ?? '')?.[1]?.trim() ?? '';
    const a = Buffer.from(got);
    const b = Buffer.from(key);
    if (a.length !== b.length || !timingSafeEqual(a, b)) throw new UnauthorizedException('Sai khoá API');
  }

  /** Nhật ký công trình cập nhật sau mốc (after_at ISO, after_id), tăng dần; limit 1..200 (mặc định 50). */
  @Public()
  @Get('project-logs')
  async projectLogs(
    @Headers('authorization') authorization: string | undefined,
    @Query('after_at') afterAt?: string,
    @Query('after_id') afterId?: string,
    @Query('limit') limit?: string,
  ): Promise<{ items: VuaThauProjectLog[] }> {
    this.check(authorization);
    let at: Date | null = null;
    if (afterAt) {
      at = new Date(afterAt);
      if (Number.isNaN(at.getTime())) throw new BadRequestException('after_at không hợp lệ');
    }
    const items = await exportProjectLogs(this.db, {
      afterAt: at,
      afterId: afterId ?? '',
      limit: Number(limit ?? 50) || 50,
    });
    return { items };
  }

  /**
   * Tin khách có ảnh trên fanpage CTV gửi từ `since` (ISO, bắt buộc), sau mốc (after_at, after_id); limit 1..500
   * (mặc định 200). Có cờ in_project_log: Vua Thầu gom tin bot không ghi thành hồ sơ "Chờ phân loại".
   */
  @Public()
  @Get('photo-messages')
  async photoMessages(
    @Headers('authorization') authorization: string | undefined,
    @Query('since') since?: string,
    @Query('after_at') afterAt?: string,
    @Query('after_id') afterId?: string,
    @Query('limit') limit?: string,
  ): Promise<{ items: VuaThauPhotoMessage[] }> {
    this.check(authorization);
    const from = new Date(since ?? '');
    if (Number.isNaN(from.getTime())) throw new BadRequestException('since không hợp lệ');
    let at: Date | null = null;
    if (afterAt) {
      at = new Date(afterAt);
      if (Number.isNaN(at.getTime())) throw new BadRequestException('after_at không hợp lệ');
    }
    const items = await exportPhotoMessages(this.db, {
      since: from,
      afterAt: at,
      afterId: afterId ?? '',
      limit: Number(limit ?? 200) || 200,
    });
    return { items };
  }

  /** Chỉ đọc: tin có thể báo đã trả tiền CTV từ `since` (ISO, bắt buộc), sau mốc (after_at, after_id); limit 1..500. */
  @Public()
  @Get('payment-messages')
  async paymentMessages(
    @Headers('authorization') authorization: string | undefined,
    @Query('since') since?: string,
    @Query('after_at') afterAt?: string,
    @Query('after_id') afterId?: string,
    @Query('limit') limit?: string,
  ): Promise<{ items: VuaThauPaymentMessage[] }> {
    this.check(authorization);
    const from = new Date(since ?? '');
    if (Number.isNaN(from.getTime())) throw new BadRequestException('since không hợp lệ');
    let at: Date | null = null;
    if (afterAt) {
      at = new Date(afterAt);
      if (Number.isNaN(at.getTime())) throw new BadRequestException('after_at không hợp lệ');
    }
    const items = await exportPaymentMessages(this.db, {
      since: from,
      afterAt: at,
      afterId: afterId ?? '',
      limit: Number(limit ?? 200) || 200,
    });
    return { items };
  }

  /** Thông tin khách theo id (ids=a,b,c; tối đa 200). */
  @Public()
  @Get('contacts')
  async contacts(
    @Headers('authorization') authorization: string | undefined,
    @Query('ids') ids?: string,
  ): Promise<{ items: Record<string, VuaThauContact> }> {
    this.check(authorization);
    return { items: await exportContacts(this.db, (ids ?? '').split(',')) };
  }

  /** Tải 1 ảnh / video khách gửi trên fanpage CTV (key = storage_key). File khác ⇒ 404. */
  @Public()
  @Get('media')
  async media(
    @Headers('authorization') authorization: string | undefined,
    @Query('key') key?: string,
  ): Promise<StreamableFile> {
    this.check(authorization);
    if (!this.storage) throw new ServiceUnavailableException(STORAGE_NOT_CONFIGURED_MESSAGE);
    const found = await isProjectLogMedia(this.db, key ?? '');
    if (!found || !key) throw new NotFoundException('Không tìm thấy tệp');
    const stream = await this.storage.getStream(key);
    return new StreamableFile(stream, { type: found.mime });
  }
}
