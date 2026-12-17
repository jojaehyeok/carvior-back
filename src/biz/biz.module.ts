import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { TypeOrmModule } from '@nestjs/typeorm';
import { User } from '../users/entities/user.entity';
import { SuperAdminGuard } from '../auth/super-admin.guard';
import { BizAdminController } from './biz-admin.controller';
import { BizCallerGuard } from './biz-caller.guard';
import { BizHandoffController } from './biz-handoff.controller';
import { BizLookupController } from './biz-lookup.controller';
import { BizShopItemsController } from './biz-shop-items.controller';
import { BizService } from './biz.service';
import { SaleListingsModule } from '../sale-listings/sale-listings.module';

@Module({
  imports: [
    // User 는 SuperAdminGuard 가 쓴다 — 넣지 않으면 서버가 아예 뜨지 않는다
    // (UnknownDependenciesException: SuperAdminGuard ... UserRepository).
    TypeOrmModule.forFeature([User]),
    // 가드가 대시보드 관리자 토큰을 검증한다. 비밀키는 로그인 토큰을 만든 쪽과
    // 같아야 하므로 env 에서 읽는다 — 여기서 따로 쓰면 한쪽만 바뀌는 날이 온다.
    // ⚠ register() 가 아니라 registerAsync() 여야 한다. register() 는 모듈을 읽는
    //   시점에 process.env 를 한 번 보고 굳는데, 그때는 아직 .env 가 안 올라와 있어서
    //   비밀키가 빈 채로 박힌다 — 그러면 토큰 검증이 전부 실패한다
    //   (bank-deposits.module.ts, bookings.module.ts 도 같은 이유로 이렇게 돼 있다).
    JwtModule.registerAsync({
      useFactory: () => ({ secret: process.env.JWT_SECRET }),
    }),
    // 상사에서 "스마트옥션에 올리기" 를 누르면 마이페이지와 **같은 함수**를 탄다.
    // 출품 규칙(차주 동의·중복 출품 금지·입찰 기간)을 여기에 베껴 쓰면 두 벌이
    // 되고, 한쪽만 고치는 날이 반드시 온다.
    SaleListingsModule,
  ],
  controllers: [
    BizAdminController,
    BizLookupController,
    BizHandoffController,
    BizShopItemsController,
  ],
  providers: [BizService, SuperAdminGuard, BizCallerGuard],
})
export class BizModule {}
