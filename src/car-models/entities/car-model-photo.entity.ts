import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/**
 * 차 구경 페이지에 쓸 "번호판 가린 공개용 사진" 캐시.
 *
 * ⚠ 왜 원본을 그대로 쓰지 않는가:
 *   inspections.photos 는 고객 차량 사진이고 번호판이 그대로 찍혀 있다.
 *   공개 페이지에 그대로 걸면 차량번호가 인터넷에 노출된다.
 *
 * ⚠ 왜 기존 BlurService.blurPhotoUrls()를 쓰지 않는가(두 가지 다 치명적):
 *   (1) 그 함수는 reuploadToS3()로 **원본 키를 덮어쓴다**. 검수 리포트에 박힌 사진이
 *       바뀌어 버린다 — 라이브 데이터를 말없이 고치는 짓이다.
 *   (2) 번호판 감지기(로컬 classify-api)가 죽어도 빈 배열을 돌려준다. "번호판 없음"과
 *       "감지기 꺼짐"이 구별되지 않아서, 감지기가 내려간 순간부터 번호판이 그대로
 *       공개된다. 공개 페이지에서 이건 fail-open이라 허용할 수 없다.
 *
 * 그래서 여기서는 **별도 키에 사본을 만들고**, 감지기가 살아있다고 확인됐을 때만
 * publicUrl을 채운다. 실패하면 행을 만들되 publicUrl은 null로 두고 사진을 안 보여준다.
 */
@Entity('car_model_photos')
@Index(['modelSlug', 'id'])
export class CarModelPhoto {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ type: 'varchar', length: 60 })
  modelSlug: string;

  // 어느 검수 건에서 나온 사진인지 — 한 건당 한 장(대표 외관)만 만든다.
  @Index({ unique: true })
  @Column()
  bookingId: number;

  // 원본(비공개). 다시 만들어야 할 때 출처를 알기 위해 남긴다. 외부로 절대 내보내지 않는다.
  @Column({ type: 'text' })
  sourceUrl: string;

  // 번호판을 가린 공개용 사본. null이면 아직 못 만들었거나 실패한 것 — 그럼 안 보여준다.
  @Column({ type: 'text', nullable: true })
  publicUrl: string | null;

  // 감지기가 실제로 찾아낸 번호판/얼굴 개수. 0이어도 감지기가 살아있었다면 정상이다
  // (뒷모습 없는 사진 등). 진단에 쓰려고 남긴다.
  @Column({ type: 'int', default: 0 })
  plateCount: number;

  @Column({ type: 'int', default: 0 })
  faceCount: number;

  // ok | detector_down | fetch_failed | process_failed — 왜 publicUrl이 비었는지.
  @Column({ type: 'varchar', length: 32, default: 'ok' })
  state: string;

  @CreateDateColumn()
  createdAt: Date;
}
