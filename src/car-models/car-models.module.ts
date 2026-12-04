import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { JwtModule } from '@nestjs/jwt';
import { CarModelReview } from './entities/car-model-review.entity';
import { CarModelPhoto } from './entities/car-model-photo.entity';
import { User } from '../users/entities/user.entity';
import { CarModelsService } from './car-models.service';
import { CarModelsController } from './car-models.controller';
import { BlurModule } from '../blur/blur.module';

@Module({
  imports: [
    // ⚠ User를 빼면 안 된다 — AdminGuard가 UserRepository를 주입받는다.
    //   빼면 tsc는 통과하는데 서버가 아예 못 뜬다(UnknownDependenciesException).
    //   2026-12-04에 bank-deposits에서 똑같이 당해서 전체가 503이 됐다.
    TypeOrmModule.forFeature([CarModelReview, CarModelPhoto, User]),
    BlurModule,
    // ⚠ register()가 아니라 registerAsync() — .env를 읽기 전에 평가되면 시크릿이 undefined로 굳는다.
    JwtModule.registerAsync({
      useFactory: () => ({ secret: process.env.JWT_SECRET, signOptions: { expiresIn: '30d' } }),
    }),
  ],
  controllers: [CarModelsController],
  providers: [CarModelsService],
  exports: [CarModelsService],
})
export class CarModelsModule {}
