import { NestFactory } from '@nestjs/core';
import * as express from 'express';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);

  app.enableCors({
    origin: true, // 모든 출처 허용 (테스트 시 유용)
    methods: 'GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS',
    credentials: true,
  });
  
  // 문자 중계 앱(MacroDroid 등)이 은행 문자를 "있는 그대로" 보낼 수 있게 text/plain을 받는다.
  // 문자 원문에는 줄바꿈이 들어 있어서 JSON 문자열에 그대로 넣으면 깨진다. 중계 앱에는
  // 이스케이프 기능이 없으므로, 본문을 평문으로 받는 쪽이 유일하게 안 깨지는 방법이다.
  // (JSON/폼으로 보내는 것도 그대로 된다 — Nest 기본 파서가 먼저 처리한다)
  app.use(express.text({ type: ['text/plain', 'text/*'], limit: '64kb' }));

  app.setGlobalPrefix('api'); // 이 줄이 있어야 /api/v1/... 구조가 먹힙니다.
  await app.listen(process.env.PORT ?? 4000);
}
bootstrap();
