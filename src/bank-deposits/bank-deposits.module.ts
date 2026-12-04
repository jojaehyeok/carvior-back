import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AdminGuard } from '../auth/admin.guard';
import { BookingsModule } from '../bookings/bookings.module';
import { Booking } from '../bookings/entities/booking.entity';
import { User } from '../users/entities/user.entity';
import { BankDepositsController } from './bank-deposits.controller';
import { BankDepositsService } from './bank-deposits.service';
import { BankDeposit } from './entities/bank-deposit.entity';

@Module({
  imports: [
    // User는 AdminGuard가 쓴다 — 넣지 않으면 서버가 아예 뜨지 않는다
    // (UnknownDependenciesException: AdminGuard ... UserRepository).
    TypeOrmModule.forFeature([BankDeposit, Booking, User]),
    // confirmDeposit()을 쓰려고 들여온다. BookingsModule은 BankDepositsModule을
    // 모르기 때문에 순환 참조가 생기지 않는다(forwardRef 불필요).
    BookingsModule,
    // AdminGuard가 대시보드 토큰을 검증한다 — bookings.module.ts와 같은 이유로
    // register()가 아니라 registerAsync()여야 한다(.env 로드 순서).
    JwtModule.registerAsync({
      useFactory: () => ({ secret: process.env.JWT_SECRET, signOptions: { expiresIn: '30d' } }),
    }),
  ],
  controllers: [BankDepositsController],
  providers: [BankDepositsService, AdminGuard],
  exports: [BankDepositsService],
})
export class BankDepositsModule { }
