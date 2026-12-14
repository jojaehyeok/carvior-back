import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { ChatModule } from './chat/chat.module';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { BookingsModule } from './bookings/bookings.module';
import { ReportsModule } from './reports/reports.module';
import { ReviewsModule } from './reviews/reviews.module';
import { TradeReviewsModule } from './trade-reviews/trade-reviews.module';
import { CarModelsModule } from './car-models/car-models.module';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Booking } from './bookings/entities/booking.entity';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { SolapiService } from './solapi/solapi.service';
import { InspectionModule } from './inspection/inspection.module';
import { S3Service } from './s3/s3.service';
import { DriversService } from './drivers/drivers.service';
import { DriversModule } from './drivers/drivers.module';
import { AuthController } from './auth/auth.controller';
import { ClassifyModule } from './classify/classify.module';
import { BuyerRequestModule } from './buyer-request/buyer-request.module';
import { BlurModule } from './blur/blur.module';
import { StoreItemsModule } from './store-items/store-items.module';
import { UsersModule } from './users/users.module';
import { ProposalsModule } from './proposals/proposals.module';
import { OcrModule } from './ocr/ocr.module';
import { DashboardModule } from './dashboard/dashboard.module';
import { BidsModule } from './bids/bids.module';
import { ComplianceModule } from './compliance/compliance.module';
import { ScheduledNotificationsModule } from './scheduled-notifications/scheduled-notifications.module';
import { ClientErrorLogsModule } from './client-error-logs/client-error-logs.module';
import { RentalModule } from './rental/rental.module';
import { PartnerApplicationsModule } from './partner-applications/partner-applications.module';
import { InspectionPaymentsModule } from './inspection-payments/inspection-payments.module';
import { VehiclesModule } from './vehicles/vehicles.module';
import { SaleListingsModule } from './sale-listings/sale-listings.module';
import { SaleTransactionsModule } from './sale-transactions/sale-transactions.module';
import { SettlementExtraCostModule } from './settlement-extra-cost/settlement-extra-cost.module';
import { CarSpecModule } from './car-spec/car-spec.module';
import { PartnerApiModule } from './partner-api/partner-api.module';
import { BankDepositsModule } from './bank-deposits/bank-deposits.module';
import { BizModule } from './biz/biz.module';

@Module({
  imports: [
    // 1. ConfigModule 설정 (글로벌 전역 설정)
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: '.env',
    }),

    // 예약 발송(1시간 뒤 파트너사 알림 등) 크론잡 활성화
    ScheduleModule.forRoot(),
    ChatModule,

    // 2. TypeOrmModule 설정 (환경변수 로드)
    TypeOrmModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => ({
        type: 'mysql',
        host: configService.get<string>('DB_HOST'),
        port: configService.get<number>('DB_PORT', 3306),
        username: configService.get<string>('DB_USER'),
        password: configService.get<string>('DB_PASSWORD'),
        database: configService.get<string>('DB_NAME'),
        charset: 'utf8mb4',

        // 🚀 수정 1: 직접 클래스를 넣는 대신 파일 패턴으로 찾기
        // 빌드된 후의 js 파일들을 다 긁어오도록 설정합니다.
        entities: [__dirname + '/**/*.entity{.ts,.js}'],

        // 🚀 수정 2: 테스트를 위해 강제로 true 설정
        // 테이블이 생기는 걸 확인한 후에 다시 configService 로직으로 바꾸셔도 됩니다.
        synchronize: true,

        logging: true, // 쿼리가 실행되는지 로그로 확인 가능
        // keepConnectionAlive: true,
      }),
    }),
    BookingsModule,
    InspectionModule,
    DriversModule,
    ReportsModule,
    ReviewsModule,
    TradeReviewsModule,
    CarModelsModule,
    ClassifyModule,
    BuyerRequestModule,
    BlurModule,
    StoreItemsModule,
    UsersModule,
    ProposalsModule,
    OcrModule,
    DashboardModule,
    BidsModule,
    RentalModule,
    PartnerApplicationsModule,
    ComplianceModule,
    ScheduledNotificationsModule,
    ClientErrorLogsModule,
    InspectionPaymentsModule,
    VehiclesModule,
    SaleListingsModule,
    SaleTransactionsModule,
    SettlementExtraCostModule,
    CarSpecModule,
    PartnerApiModule,
    BankDepositsModule,
    // 카비어 어드민에서 상사 개설 신청을 보고 승인하는 자리(biz 로 중계).
    BizModule,
  ],
  controllers: [AppController, AuthController],
  providers: [AppService, SolapiService, S3Service],
})
export class AppModule { }
