import { Module } from '@nestjs/common';
import { VuaThauController } from './vuathau.controller';

/** API cho hệ thống ngoài (Vua Thầu), khoá riêng, chỉ đọc. */
@Module({ controllers: [VuaThauController] })
export class IntegrationsModule {}
