/**
 * 차종 사전 — 자유 텍스트로 들어온 차량명을 하나의 차종(slug)으로 묶는다.
 *
 * 왜 필요한가:
 *   bookings.carModel / inspections.carModel 은 사람이 손으로 친 자유 텍스트다.
 *   "그랜저IG", "더 뉴 그랜저", "그랜져", "현대 그랜저 하이브리드"가 전부 다른 문자열이라
 *   그냥 GROUP BY 하면 12대가 12개 차종으로 쪼개진다. 집계가 아예 성립하지 않는다.
 *
 *   carSpecManufacturer/Model/Badge 컬럼이 있지만 이건 대시보드에서 사람이 EnCarAPI로
 *   검색해 수동 등록하는 값이고, 그 구독이 끊긴 상태라 신규 건은 거의 비어 있다.
 *   그래서 자유 텍스트를 직접 정규화하는 이 사전이 유일하게 믿을 수 있는 경로다.
 *
 * 왜 "세대"가 아니라 "모델그룹"인가:
 *   "그랜저 IG"와 "그랜저 GN7"을 나누면 표본이 반토막 난다. 지금 우리 진단 건수로는
 *   세대별로 쪼개는 순간 전 차종이 "표본 부족"이 된다. 세대는 나중에 건수가 쌓이면 나눈다.
 *
 * 한 줄 추가하는 법: aliases 에 실제로 들어온 표기를 그대로 넣으면 된다. 중복돼도 괜찮다.
 */

export interface CarModelEntry {
  slug: string;
  maker: string;
  name: string;
  category: '경차' | '소형' | '준중형' | '중형' | '준대형' | '대형' | 'SUV' | 'RV' | '스포츠' | '상용';
  aliases: string[];
}

/**
 * ⚠ 순서가 중요하다 — 긴 별칭부터 맞춰봐야 한다.
 *   "K5"보다 "K5 하이브리드"가 먼저 맞아야 하고, "그랜저"보다 "그랜저 하이브리드"가 먼저다.
 *   아래 matchModel()이 별칭 길이 내림차순으로 정렬해서 쓰기 때문에 여기 적는 순서는
 *   가독성(제조사별 묶음)만 신경 쓰면 된다.
 */
const DOMESTIC_MODELS: CarModelEntry[] = [
  // ── 현대 ────────────────────────────────────────────────────────────
  { slug: 'hyundai-grandeur',  maker: '현대', name: '그랜저',     category: '준대형', aliases: ['그랜저', '그랜져', '그랜저IG', '그랜저GN7', 'GN7', 'IG', 'azera', 'grandeur'] },
  { slug: 'hyundai-sonata',    maker: '현대', name: '쏘나타',     category: '중형',   aliases: ['쏘나타', '소나타', '쏘나타DN8', 'DN8', 'LF쏘나타', 'sonata'] },
  { slug: 'hyundai-avante',    maker: '현대', name: '아반떼',     category: '준중형', aliases: ['아반떼', '아반테', '아방이', 'CN7', 'AD아반떼', 'avante', 'elantra'] },
  { slug: 'hyundai-tucson',    maker: '현대', name: '투싼',       category: 'SUV',    aliases: ['투싼', '투산', 'ix35', '투싼ix', 'NX4', 'TL투싼', 'tucson'] },
  { slug: 'hyundai-santafe',   maker: '현대', name: '싼타페',     category: 'SUV',    aliases: ['싼타페', '산타페', 'TM싼타페', 'MX5', 'santafe', 'santa fe'] },
  { slug: 'hyundai-palisade',  maker: '현대', name: '팰리세이드', category: 'SUV',    aliases: ['팰리세이드', '팰리세이트', '펠리세이드', '팰리', 'palisade'] },
  { slug: 'hyundai-kona',      maker: '현대', name: '코나',       category: 'SUV',    aliases: ['코나', '코나일렉트릭', 'kona'] },
  { slug: 'hyundai-venue',     maker: '현대', name: '베뉴',       category: 'SUV',    aliases: ['베뉴', 'venue'] },
  { slug: 'hyundai-casper',    maker: '현대', name: '캐스퍼',     category: '경차',   aliases: ['캐스퍼', '캐스퍼일렉트릭', 'casper'] },
  { slug: 'hyundai-ioniq5',    maker: '현대', name: '아이오닉 5', category: 'SUV',    aliases: ['아이오닉5', '아이오닉 5', 'ioniq5'] },
  { slug: 'hyundai-ioniq6',    maker: '현대', name: '아이오닉 6', category: '준대형', aliases: ['아이오닉6', '아이오닉 6', 'ioniq6'] },
  { slug: 'hyundai-ioniq',     maker: '현대', name: '아이오닉',   category: '준중형', aliases: ['아이오닉', 'ioniq'] },
  { slug: 'hyundai-staria',    maker: '현대', name: '스타리아',   category: 'RV',     aliases: ['스타리아', 'staria'] },
  { slug: 'hyundai-starex',    maker: '현대', name: '스타렉스',   category: 'RV',     aliases: ['스타렉스', 'starex'] },
  { slug: 'hyundai-porter',    maker: '현대', name: '포터',       category: '상용',   aliases: ['포터', '포터2', '포터II', 'porter'] },
  { slug: 'hyundai-veloster',  maker: '현대', name: '벨로스터',   category: '스포츠', aliases: ['벨로스터', 'veloster'] },
  { slug: 'hyundai-i30',       maker: '현대', name: 'i30',        category: '준중형', aliases: ['i30', '아이30'] },
  { slug: 'hyundai-maxcruz',   maker: '현대', name: '맥스크루즈', category: 'SUV',    aliases: ['맥스크루즈', 'maxcruz'] },

  // ── 기아 ────────────────────────────────────────────────────────────
  { slug: 'kia-k5',         maker: '기아', name: 'K5',        category: '중형',   aliases: ['K5', 'k5', '케이5', '옵티마'] },
  { slug: 'kia-k8',         maker: '기아', name: 'K8',        category: '준대형', aliases: ['K8', 'k8', '케이8'] },
  { slug: 'kia-k9',         maker: '기아', name: 'K9',        category: '대형',   aliases: ['K9', 'k9', '케이9', 'K900'] },
  { slug: 'kia-k7',         maker: '기아', name: 'K7',        category: '준대형', aliases: ['K7', 'k7', '케이7'] },
  { slug: 'kia-k3',         maker: '기아', name: 'K3',        category: '준중형', aliases: ['K3', 'k3', '케이3', '포르테'] },
  { slug: 'kia-sorento',    maker: '기아', name: '쏘렌토',    category: 'SUV',    aliases: ['쏘렌토', '소렌토', 'MQ4', 'sorento'] },
  { slug: 'kia-sportage',   maker: '기아', name: '스포티지',  category: 'SUV',    aliases: ['스포티지', 'NQ5', 'sportage'] },
  { slug: 'kia-carnival',   maker: '기아', name: '카니발',    category: 'RV',     aliases: ['카니발', '가니발', 'KA4', 'carnival', 'sedona'] },
  { slug: 'kia-seltos',     maker: '기아', name: '셀토스',    category: 'SUV',    aliases: ['셀토스', 'seltos'] },
  { slug: 'kia-niro',       maker: '기아', name: '니로',      category: 'SUV',    aliases: ['니로', 'niro'] },
  { slug: 'kia-ev6',        maker: '기아', name: 'EV6',       category: 'SUV',    aliases: ['EV6', 'ev6', '이브이6'] },
  { slug: 'kia-ev9',        maker: '기아', name: 'EV9',       category: 'SUV',    aliases: ['EV9', 'ev9', '이브이9'] },
  { slug: 'kia-morning',    maker: '기아', name: '모닝',      category: '경차',   aliases: ['모닝', 'morning', 'picanto'] },
  { slug: 'kia-ray',        maker: '기아', name: '레이',      category: '경차',   aliases: ['레이', 'ray'] },
  { slug: 'kia-stonic',     maker: '기아', name: '스토닉',    category: 'SUV',    aliases: ['스토닉', 'stonic'] },
  { slug: 'kia-mohave',     maker: '기아', name: '모하비',    category: 'SUV',    aliases: ['모하비', 'mohave', 'mojave'] },
  { slug: 'kia-stinger',    maker: '기아', name: '스팅어',    category: '스포츠', aliases: ['스팅어', 'stinger'] },
  { slug: 'kia-bongo',      maker: '기아', name: '봉고',      category: '상용',   aliases: ['봉고', '봉고3', 'bongo'] },
  { slug: 'kia-soul',       maker: '기아', name: '쏘울',      category: 'SUV',    aliases: ['쏘울', '소울', 'soul'] },

  // ── 제네시스 ────────────────────────────────────────────────────────
  { slug: 'genesis-g80',  maker: '제네시스', name: 'G80',   category: '대형', aliases: ['G80', 'g80', '제네시스G80', 'DH'] },
  { slug: 'genesis-g70',  maker: '제네시스', name: 'G70',   category: '중형', aliases: ['G70', 'g70'] },
  { slug: 'genesis-g90',  maker: '제네시스', name: 'G90',   category: '대형', aliases: ['G90', 'g90', 'EQ900', '에쿠스'] },
  { slug: 'genesis-gv80', maker: '제네시스', name: 'GV80',  category: 'SUV',  aliases: ['GV80', 'gv80'] },
  { slug: 'genesis-gv70', maker: '제네시스', name: 'GV70',  category: 'SUV',  aliases: ['GV70', 'gv70'] },
  { slug: 'genesis-gv60', maker: '제네시스', name: 'GV60',  category: 'SUV',  aliases: ['GV60', 'gv60'] },
];

const MORE_MODELS: CarModelEntry[] = [
  // ── 르노코리아 / KG모빌리티(쌍용) / 쉐보레 ──────────────────────────
  { slug: 'renault-qm6',     maker: '르노코리아', name: 'QM6',      category: 'SUV',    aliases: ['QM6', 'qm6', '큐엠6'] },
  { slug: 'renault-xm3',     maker: '르노코리아', name: 'XM3',      category: 'SUV',    aliases: ['XM3', 'xm3', '엑스엠3', '아르카나'] },
  { slug: 'renault-sm6',     maker: '르노코리아', name: 'SM6',      category: '중형',   aliases: ['SM6', 'sm6', '에스엠6'] },
  { slug: 'renault-sm5',     maker: '르노코리아', name: 'SM5',      category: '중형',   aliases: ['SM5', 'sm5', '에스엠5'] },
  { slug: 'renault-sm7',     maker: '르노코리아', name: 'SM7',      category: '준대형', aliases: ['SM7', 'sm7', '에스엠7', 'SM7뉴아트'] },
  { slug: 'renault-sm3',     maker: '르노코리아', name: 'SM3',      category: '준중형', aliases: ['SM3', 'sm3', '에스엠3'] },
  { slug: 'renault-grandkoleos', maker: '르노코리아', name: '그랑콜레오스', category: 'SUV', aliases: ['그랑콜레오스', '콜레오스', 'koleos'] },
  { slug: 'kgm-torres',      maker: 'KG모빌리티',  name: '토레스',   category: 'SUV',    aliases: ['토레스', 'torres'] },
  { slug: 'kgm-rexton',      maker: 'KG모빌리티',  name: '렉스턴',   category: 'SUV',    aliases: ['렉스턴', '랙스턴', 'rexton'] },
  { slug: 'kgm-tivoli',      maker: 'KG모빌리티',  name: '티볼리',   category: 'SUV',    aliases: ['티볼리', 'tivoli'] },
  { slug: 'kgm-korando',     maker: 'KG모빌리티',  name: '코란도',   category: 'SUV',    aliases: ['코란도', 'korando'] },
  { slug: 'kgm-musso',       maker: 'KG모빌리티',  name: '무쏘',     category: '상용',   aliases: ['무쏘', '무쏘스포츠', 'musso'] },
  { slug: 'chevy-spark',     maker: '쉐보레',      name: '스파크',   category: '경차',   aliases: ['스파크', 'spark', '마티즈'] },
  { slug: 'chevy-malibu',    maker: '쉐보레',      name: '말리부',   category: '중형',   aliases: ['말리부', 'malibu'] },
  { slug: 'chevy-trailblazer', maker: '쉐보레',    name: '트레일블레이저', category: 'SUV', aliases: ['트레일블레이저', 'trailblazer'] },
  { slug: 'chevy-trax',      maker: '쉐보레',      name: '트랙스',   category: 'SUV',    aliases: ['트랙스', 'trax'] },
  { slug: 'chevy-cruze',     maker: '쉐보레',      name: '크루즈',   category: '준중형', aliases: ['크루즈', 'cruze'] },

  // ── 수입 ────────────────────────────────────────────────────────────
  { slug: 'bmw-3series',   maker: 'BMW',      name: '3시리즈',  category: '중형',   aliases: ['3시리즈', '320i', '320d', '330i', '335i', 'BMW3'] },
  { slug: 'bmw-5series',   maker: 'BMW',      name: '5시리즈',  category: '준대형', aliases: ['5시리즈', '520i', '520d', '530i', '528i', 'BMW5'] },
  { slug: 'bmw-7series',   maker: 'BMW',      name: '7시리즈',  category: '대형',   aliases: ['7시리즈', '730d', '740i', '750i', 'BMW7'] },
  { slug: 'bmw-x3',        maker: 'BMW',      name: 'X3',       category: 'SUV',    aliases: ['X3', 'x3'] },
  { slug: 'bmw-x5',        maker: 'BMW',      name: 'X5',       category: 'SUV',    aliases: ['X5', 'x5'] },
  { slug: 'benz-eclass',   maker: '벤츠',     name: 'E클래스',  category: '준대형', aliases: ['E클래스', 'E300', 'E250', 'E220', 'E350', '이클래스'] },
  { slug: 'benz-cclass',   maker: '벤츠',     name: 'C클래스',  category: '중형',   aliases: ['C클래스', 'C200', 'C220', 'C250', 'C300', 'C350', '씨클래스'] },
  { slug: 'benz-sclass',   maker: '벤츠',     name: 'S클래스',  category: '대형',   aliases: ['S클래스', 'S500', 'S350', 'S450', 'S580', 'S63', '에스클래스', 'S클'] },
  { slug: 'benz-glc',      maker: '벤츠',     name: 'GLC',      category: 'SUV',    aliases: ['GLC', 'glc'] },
  { slug: 'benz-gle',      maker: '벤츠',     name: 'GLE',      category: 'SUV',    aliases: ['GLE', 'gle'] },
  { slug: 'audi-a6',       maker: '아우디',   name: 'A6',       category: '준대형', aliases: ['A6', 'a6', '아우디A6'] },
  { slug: 'audi-a4',       maker: '아우디',   name: 'A4',       category: '중형',   aliases: ['A4', 'a4', '아우디A4'] },
  { slug: 'audi-q5',       maker: '아우디',   name: 'Q5',       category: 'SUV',    aliases: ['Q5', 'q5'] },
  { slug: 'tesla-model3',  maker: '테슬라',   name: '모델 3',   category: '중형',   aliases: ['모델3', '모델 3', 'model3', 'model 3', '테슬라3'] },
  { slug: 'tesla-modely',  maker: '테슬라',   name: '모델 Y',   category: 'SUV',    aliases: ['모델Y', '모델 Y', 'modely', 'model y', '테슬라Y'] },
  { slug: 'tesla-models',  maker: '테슬라',   name: '모델 S',   category: '대형',   aliases: ['모델S', '모델 S', 'models', 'model s'] },
  { slug: 'toyota-camry',  maker: '토요타',   name: '캠리',     category: '중형',   aliases: ['캠리', 'camry'] },
  { slug: 'toyota-rav4',   maker: '토요타',   name: 'RAV4',     category: 'SUV',    aliases: ['RAV4', 'rav4', '라브4'] },
  { slug: 'lexus-es',      maker: '렉서스',   name: 'ES',       category: '준대형', aliases: ['ES300', 'ES350', 'ES250', '렉서스ES'] },
  { slug: 'honda-crv',     maker: '혼다',     name: 'CR-V',     category: 'SUV',    aliases: ['CR-V', 'CRV', 'crv'] },
  { slug: 'ford-explorer', maker: '포드',     name: '익스플로러', category: 'SUV',  aliases: ['익스플로러', 'explorer'] },
  { slug: 'volvo-xc60',    maker: '볼보',     name: 'XC60',     category: 'SUV',    aliases: ['XC60', 'xc60'] },
  { slug: 'volvo-xc90',    maker: '볼보',     name: 'XC90',     category: 'SUV',    aliases: ['XC90', 'xc90'] },
  { slug: 'vw-tiguan',     maker: '폭스바겐', name: '티구안',   category: 'SUV',    aliases: ['티구안', 'tiguan'] },
  { slug: 'mini-cooper',   maker: 'MINI',     name: '쿠퍼',     category: '소형',   aliases: ['미니쿠퍼', '쿠퍼', 'mini cooper'] },
  { slug: 'porsche-911',   maker: '포르쉐',   name: '911',      category: '스포츠', aliases: ['911', '포르쉐911', 'carrera'] },
  { slug: 'porsche-taycan', maker: '포르쉐',  name: '타이칸',   category: '스포츠', aliases: ['타이칸', 'taycan'] },
];


// 2026-12-04: 실제 접수 728건을 돌려보고 못 알아본 것들을 채웠다.
// 거의 전부 수입차 롱테일이었다 — 국산은 처음부터 잘 걸렸다.
const EXTRA_MODELS: CarModelEntry[] = [
  // ── BMW ────────────────────────────────────────────────────────────
  { slug: 'bmw-1series', maker: 'BMW', name: '1시리즈', category: '준중형', aliases: ['1시리즈', '118d', '120i'] },
  { slug: 'bmw-2series', maker: 'BMW', name: '2시리즈', category: '준중형', aliases: ['2시리즈', '220d', '220i', '그란쿠페'] },
  { slug: 'bmw-4series', maker: 'BMW', name: '4시리즈', category: '중형',   aliases: ['4시리즈', '420i', '430i', '428i'] },
  { slug: 'bmw-6series', maker: 'BMW', name: '6시리즈', category: '준대형', aliases: ['6시리즈', '640i', '630i'] },
  { slug: 'bmw-8series', maker: 'BMW', name: '8시리즈', category: '대형',   aliases: ['8시리즈', '840i'] },
  { slug: 'bmw-x1',  maker: 'BMW', name: 'X1',  category: 'SUV',    aliases: ['X1'] },
  { slug: 'bmw-x2',  maker: 'BMW', name: 'X2',  category: 'SUV',    aliases: ['X2'] },
  { slug: 'bmw-x4',  maker: 'BMW', name: 'X4',  category: 'SUV',    aliases: ['X4'] },
  { slug: 'bmw-x6',  maker: 'BMW', name: 'X6',  category: 'SUV',    aliases: ['X6'] },
  { slug: 'bmw-x7',  maker: 'BMW', name: 'X7',  category: 'SUV',    aliases: ['X7'] },
  { slug: 'bmw-z4',  maker: 'BMW', name: 'Z4',  category: '스포츠', aliases: ['Z4'] },
  { slug: 'bmw-i4',  maker: 'BMW', name: 'i4',  category: '중형',   aliases: ['i4'] },
  { slug: 'bmw-i5',  maker: 'BMW', name: 'i5',  category: '준대형', aliases: ['i5'] },
  { slug: 'bmw-i7',  maker: 'BMW', name: 'i7',  category: '대형',   aliases: ['i7'] },
  { slug: 'bmw-ix',  maker: 'BMW', name: 'iX',  category: 'SUV',    aliases: ['iX3'] },

  // ── 벤츠 ───────────────────────────────────────────────────────────
  { slug: 'benz-aclass', maker: '벤츠', name: 'A클래스', category: '준중형', aliases: ['A클래스', 'A200', 'A220'] },
  { slug: 'benz-bclass', maker: '벤츠', name: 'B클래스', category: '준중형', aliases: ['B클래스', 'B200'] },
  { slug: 'benz-cla',    maker: '벤츠', name: 'CLA',     category: '준중형', aliases: ['CLA250', 'CLA220', 'CLA200', 'CLA45', 'CLA'] },
  { slug: 'benz-cls',    maker: '벤츠', name: 'CLS',     category: '준대형', aliases: ['CLS450', 'CLS400', 'CLS350', 'CLS'] },
  { slug: 'benz-gla',    maker: '벤츠', name: 'GLA',     category: 'SUV',    aliases: ['GLA250', 'GLA200', 'GLA'] },
  { slug: 'benz-glb',    maker: '벤츠', name: 'GLB',     category: 'SUV',    aliases: ['GLB250', 'GLB200', 'GLB'] },
  { slug: 'benz-gls',    maker: '벤츠', name: 'GLS',     category: 'SUV',    aliases: ['GLS450', 'GLS400', 'GLS'] },
  { slug: 'benz-glk',    maker: '벤츠', name: 'GLK',     category: 'SUV',    aliases: ['GLK'] },
  { slug: 'benz-gclass', maker: '벤츠', name: 'G클래스', category: 'SUV',    aliases: ['G클래스', 'G63', 'G350', '지바겐', 'g바겐'] },
  { slug: 'benz-vclass', maker: '벤츠', name: 'V클래스', category: 'RV',     aliases: ['V클래스', 'V220', '비아노'] },
  { slug: 'benz-eqa',    maker: '벤츠', name: 'EQA',     category: 'SUV',    aliases: ['EQA'] },
  { slug: 'benz-eqb',    maker: '벤츠', name: 'EQB',     category: 'SUV',    aliases: ['EQB'] },
  { slug: 'benz-eqc',    maker: '벤츠', name: 'EQC',     category: 'SUV',    aliases: ['EQC'] },
  { slug: 'benz-eqe',    maker: '벤츠', name: 'EQE',     category: '준대형', aliases: ['EQE'] },
  { slug: 'benz-eqs',    maker: '벤츠', name: 'EQS',     category: '대형',   aliases: ['EQS'] },

  // ── 아우디 ─────────────────────────────────────────────────────────
  { slug: 'audi-a3', maker: '아우디', name: 'A3', category: '준중형', aliases: ['A3'] },
  { slug: 'audi-a5', maker: '아우디', name: 'A5', category: '중형',   aliases: ['A5'] },
  { slug: 'audi-a7', maker: '아우디', name: 'A7', category: '준대형', aliases: ['A7'] },
  { slug: 'audi-a8', maker: '아우디', name: 'A8', category: '대형',   aliases: ['A8'] },
  { slug: 'audi-q3', maker: '아우디', name: 'Q3', category: 'SUV',    aliases: ['Q3'] },
  { slug: 'audi-q7', maker: '아우디', name: 'Q7', category: 'SUV',    aliases: ['Q7'] },
  { slug: 'audi-q8', maker: '아우디', name: 'Q8', category: 'SUV',    aliases: ['Q8'] },
  { slug: 'audi-etron', maker: '아우디', name: 'e-tron', category: 'SUV', aliases: ['이트론', 'etron'] },

  // ── 폭스바겐 ───────────────────────────────────────────────────────
  { slug: 'vw-golf',    maker: '폭스바겐', name: '골프',   category: '준중형', aliases: ['골프', 'golf'] },
  { slug: 'vw-jetta',   maker: '폭스바겐', name: '제타',   category: '준중형', aliases: ['제타', 'jetta'] },
  { slug: 'vw-passat',  maker: '폭스바겐', name: '파사트', category: '중형',   aliases: ['파사트', 'passat'] },
  { slug: 'vw-arteon',  maker: '폭스바겐', name: '아테온', category: '준대형', aliases: ['아테온', 'arteon', 'CC', '씨씨'] },
  { slug: 'vw-touareg', maker: '폭스바겐', name: '투아렉', category: 'SUV',    aliases: ['투아렉', 'touareg'] },
  { slug: 'vw-polo',    maker: '폭스바겐', name: '폴로',   category: '소형',   aliases: ['폴로'] },
  { slug: 'vw-troc',    maker: '폭스바겐', name: 'T-Roc',  category: 'SUV',    aliases: ['티록', 'troc'] },
  { slug: 'vw-id4',     maker: '폭스바겐', name: 'ID.4',   category: 'SUV',    aliases: ['ID4', '아이디4'] },
];

const EXTRA_MODELS_2: CarModelEntry[] = [
  // ── 일본 ───────────────────────────────────────────────────────────
  { slug: 'toyota-prius',    maker: '토요타',   name: '프리우스',   category: '준중형', aliases: ['프리우스', 'prius'] },
  { slug: 'toyota-sienna',   maker: '토요타',   name: '시에나',     category: 'RV',     aliases: ['시에나', 'sienna'] },
  { slug: 'toyota-avalon',   maker: '토요타',   name: '아발론',     category: '준대형', aliases: ['아발론', 'avalon'] },
  { slug: 'toyota-highlander', maker: '토요타', name: '하이랜더',   category: 'SUV',    aliases: ['하이랜더', 'highlander'] },
  { slug: 'toyota-corolla',  maker: '토요타',   name: '코롤라',     category: '준중형', aliases: ['코롤라', 'corolla'] },
  { slug: 'lexus-rx',        maker: '렉서스',   name: 'RX',         category: 'SUV',    aliases: ['RX450', 'RX350', 'RX300', 'RX'] },
  { slug: 'lexus-nx',        maker: '렉서스',   name: 'NX',         category: 'SUV',    aliases: ['NX300', 'NX200', 'NX'] },
  { slug: 'lexus-is',        maker: '렉서스',   name: 'IS',         category: '중형',   aliases: ['IS250', 'IS300', 'IS350'] },
  { slug: 'lexus-ls',        maker: '렉서스',   name: 'LS',         category: '대형',   aliases: ['LS460', 'LS500', 'LS600'] },
  { slug: 'lexus-ux',        maker: '렉서스',   name: 'UX',         category: 'SUV',    aliases: ['UX250', 'UX200'] },
  { slug: 'honda-accord',    maker: '혼다',     name: '어코드',     category: '중형',   aliases: ['어코드', 'accord'] },
  { slug: 'honda-odyssey',   maker: '혼다',     name: '오디세이',   category: 'RV',     aliases: ['오디세이', 'odyssey'] },
  { slug: 'honda-pilot',     maker: '혼다',     name: '파일럿',     category: 'SUV',    aliases: ['파일럿', 'pilot'] },
  { slug: 'honda-civic',     maker: '혼다',     name: '시빅',       category: '준중형', aliases: ['시빅', 'civic'] },
  { slug: 'nissan-altima',   maker: '닛산',     name: '알티마',     category: '중형',   aliases: ['알티마', 'altima'] },
  { slug: 'nissan-qashqai',  maker: '닛산',     name: '캐시카이',   category: 'SUV',    aliases: ['캐시카이', 'qashqai'] },
  { slug: 'nissan-murano',   maker: '닛산',     name: '무라노',     category: 'SUV',    aliases: ['무라노', 'murano'] },
  { slug: 'nissan-cube',     maker: '닛산',     name: '큐브',       category: '소형',   aliases: ['큐브'] },
  { slug: 'infiniti-q50',    maker: '인피니티', name: 'Q50',        category: '중형',   aliases: ['Q50'] },
  { slug: 'infiniti-qx60',   maker: '인피니티', name: 'QX60',       category: 'SUV',    aliases: ['QX60', 'QX56', 'QX80'] },
  { slug: 'infiniti-q30',    maker: '인피니티', name: 'Q30',        category: '준중형', aliases: ['Q30', 'Q70'] },
  { slug: 'suzuki-jimny',    maker: '스즈키',   name: '짐니',       category: 'SUV',    aliases: ['짐니', 'jimny'] },

  // ── 미국 ───────────────────────────────────────────────────────────
  { slug: 'lincoln-aviator',   maker: '링컨', name: '에비에이터',   category: 'SUV',    aliases: ['에비에이터', 'aviator'] },
  { slug: 'lincoln-nautilus',  maker: '링컨', name: '노틸러스',     category: 'SUV',    aliases: ['노틸러스', 'nautilus'] },
  { slug: 'lincoln-corsair',   maker: '링컨', name: '코세어',       category: 'SUV',    aliases: ['코세어', 'corsair'] },
  { slug: 'lincoln-navigator', maker: '링컨', name: '네비게이터',   category: 'SUV',    aliases: ['네비게이터', 'navigator'] },
  { slug: 'lincoln-mkx',       maker: '링컨', name: 'MKX · MKZ',    category: 'SUV',    aliases: ['MKX', 'MKZ', 'MKC', 'MKS'] },
  { slug: 'lincoln-continental', maker: '링컨', name: '컨티넨탈',   category: '대형',   aliases: ['컨티넨탈', 'continental'] },
  { slug: 'jeep-wrangler',     maker: '지프',   name: '랭글러',     category: 'SUV',    aliases: ['랭글러', 'wrangler'] },
  { slug: 'jeep-cherokee',     maker: '지프',   name: '체로키',     category: 'SUV',    aliases: ['그랜드체로키', '체로키', 'cherokee'] },
  { slug: 'jeep-renegade',     maker: '지프',   name: '레니게이드', category: 'SUV',    aliases: ['레니게이드', 'renegade'] },
  { slug: 'jeep-compass',      maker: '지프',   name: '컴패스',     category: 'SUV',    aliases: ['컴패스', 'compass'] },
  { slug: 'ford-mustang',      maker: '포드',   name: '머스탱',     category: '스포츠', aliases: ['머스탱', 'mustang'] },
  { slug: 'ford-taurus',       maker: '포드',   name: '토러스',     category: '준대형', aliases: ['토러스', 'taurus'] },
  { slug: 'ford-escape',       maker: '포드',   name: '이스케이프', category: 'SUV',    aliases: ['이스케이프', 'escape', '쿠가'] },
  { slug: 'cadillac-escalade', maker: '캐딜락', name: '에스컬레이드', category: 'SUV',  aliases: ['에스컬레이드', 'escalade'] },
  { slug: 'cadillac-xt5',      maker: '캐딜락', name: 'XT5',        category: 'SUV',    aliases: ['XT5', 'XT4', 'XT6'] },
  { slug: 'cadillac-ct6',      maker: '캐딜락', name: 'CT6',        category: '대형',   aliases: ['CT6', 'CT5', 'CT4'] },
  { slug: 'chevy-orlando',     maker: '쉐보레', name: '올란도',     category: 'RV',     aliases: ['올란도', 'orlando'] },
  { slug: 'chevy-captiva',     maker: '쉐보레', name: '캡티바',     category: 'SUV',    aliases: ['캡티바', 'captiva', '윈스톰'] },
  { slug: 'chevy-aveo',        maker: '쉐보레', name: '아베오',     category: '소형',   aliases: ['아베오', 'aveo'] },
  { slug: 'chevy-equinox',     maker: '쉐보레', name: '이쿼녹스',   category: 'SUV',    aliases: ['이쿼녹스', 'equinox'] },
  { slug: 'chevy-traverse',    maker: '쉐보레', name: '트래버스',   category: 'SUV',    aliases: ['트래버스', 'traverse'] },
  { slug: 'chevy-colorado',    maker: '쉐보레', name: '콜로라도',   category: '상용',   aliases: ['콜로라도', 'colorado'] },
  { slug: 'chevy-camaro',      maker: '쉐보레', name: '카마로',     category: '스포츠', aliases: ['카마로', 'camaro'] },
  { slug: 'chevy-impala',      maker: '쉐보레', name: '임팔라',     category: '준대형', aliases: ['임팔라', 'impala'] },

  // ── 영국·유럽 기타 ─────────────────────────────────────────────────
  { slug: 'jaguar-xe',      maker: '재규어',   name: 'XE · XF',     category: '중형',   aliases: ['XE', 'XF', 'XJ'] },
  { slug: 'jaguar-fpace',   maker: '재규어',   name: 'F-PACE',      category: 'SUV',    aliases: ['F-PACE', 'FPACE', 'E-PACE', 'EPACE'] },
  { slug: 'landrover-discovery',  maker: '랜드로버', name: '디스커버리',   category: 'SUV', aliases: ['디스커버리', 'discovery'] },
  { slug: 'landrover-rangerover', maker: '랜드로버', name: '레인지로버',   category: 'SUV', aliases: ['레인지로버', '이보크', '벨라', 'evoque', 'velar'] },
  { slug: 'volvo-s60',   maker: '볼보',   name: 'S60 · S90',  category: '중형',   aliases: ['S60', 'S90', 'V60', 'V90'] },
  { slug: 'volvo-xc40',  maker: '볼보',   name: 'XC40',       category: 'SUV',    aliases: ['XC40'] },
  { slug: 'peugeot-3008', maker: '푸조',  name: '3008',       category: 'SUV',    aliases: ['3008', '2008', '5008'] },
  { slug: 'mini-countryman', maker: 'MINI', name: '컨트리맨', category: 'SUV',    aliases: ['컨트리맨', '클럽맨', 'countryman', 'clubman'] },
  { slug: 'porsche-cayenne',   maker: '포르쉐', name: '카이엔',   category: 'SUV',    aliases: ['카이엔', 'cayenne'] },
  { slug: 'porsche-macan',     maker: '포르쉐', name: '마칸',     category: 'SUV',    aliases: ['마칸', 'macan'] },
  { slug: 'porsche-panamera',  maker: '포르쉐', name: '파나메라', category: '대형',   aliases: ['파나메라', 'panamera'] },
  { slug: 'polestar-2',        maker: '폴스타', name: '폴스타 2', category: '중형',   aliases: ['폴스타', 'polestar'] },

  // ── 국산 보강 ──────────────────────────────────────────────────────
  { slug: 'renault-qm3',   maker: '르노코리아', name: 'QM3',     category: 'SUV',    aliases: ['QM3', 'QM5'] },
  { slug: 'renault-clio',  maker: '르노코리아', name: '클리오',  category: '소형',   aliases: ['클리오', '캡처', 'captur'] },
  { slug: 'renault-master', maker: '르노코리아', name: '마스터', category: '상용',   aliases: ['마스터'] },
  { slug: 'kgm-actyon',    maker: 'KG모빌리티', name: '액티언',  category: 'SUV',    aliases: ['액티언', 'actyon'] },
  { slug: 'kgm-kyron',     maker: 'KG모빌리티', name: '카이런',  category: 'SUV',    aliases: ['카이런', 'kyron'] },
  { slug: 'kgm-rodius',    maker: 'KG모빌리티', name: '로디우스', category: 'RV',    aliases: ['로디우스', '코란도투리스모', 'rodius'] },
  { slug: 'kgm-chairman',  maker: 'KG모빌리티', name: '체어맨',  category: '대형',   aliases: ['체어맨', 'chairman'] },
  { slug: 'hyundai-nexo',  maker: '현대', name: '넥쏘',         category: 'SUV',    aliases: ['넥쏘', 'nexo'] },
  { slug: 'hyundai-solati', maker: '현대', name: '쏠라티',      category: '상용',   aliases: ['쏠라티', 'solati'] },
  { slug: 'hyundai-i40',   maker: '현대', name: 'i40',          category: '중형',   aliases: ['i40'] },
  { slug: 'kia-pride',     maker: '기아', name: '프라이드',     category: '소형',   aliases: ['프라이드', '리오'] },
  { slug: 'kia-cerato',    maker: '기아', name: '쎄라토',       category: '준중형', aliases: ['쎄라토', '세라토'] },
  { slug: 'kia-opirus',    maker: '기아', name: '오피러스',     category: '대형',   aliases: ['오피러스', 'opirus'] },
  { slug: 'kia-carens',    maker: '기아', name: '카렌스',       category: 'RV',     aliases: ['카렌스', 'carens'] },
  { slug: 'hyundai-accent', maker: '현대',   name: '엑센트',    category: '소형', aliases: ['엑센트', 'accent'] },
  { slug: 'chevy-tahoe',    maker: '쉐보레', name: '타호',      category: 'SUV',  aliases: ['타호', 'tahoe'] },
];

export const ALL_CAR_MODELS: CarModelEntry[] = [
  ...DOMESTIC_MODELS,
  ...MORE_MODELS,
  ...EXTRA_MODELS,
  ...EXTRA_MODELS_2,
];

// ── 정규화 ────────────────────────────────────────────────────────────

/**
 * 비교용 축약형. 띄어쓰기·하이픈·점을 다 털고 소문자로 맞춘다.
 * "더 뉴 그랜저 IG" → "더뉴그랜저ig"
 */
// 띄어쓰기를 살린 판본. 짧은 별칭의 앞뒤 경계를 보려면 공백이 남아 있어야 한다.
function spaced(s: string): string {
  return (s ?? '')
    .normalize('NFC')
    .replace(/[^0-9a-zA-Z가-힣ㄱ-ㅎㅏ-ㅣ]+/g, ' ')
    .trim()
    .toLowerCase();
}

function squash(s: string): string {
  return (s ?? '')
    .normalize('NFC')
    .replace(/[\s\-_.()[\]/,]/g, '')
    .toLowerCase();
}

/**
 * 흔한 오타·이표기를 먼저 통일한다. 별칭을 무한정 늘리는 것보다 여기서 한 번에 잡는 게 낫다.
 * (사전에 모델마다 "그랜져"를 다 적어 넣을 수는 없다)
 */
const TYPO_FIXES: [RegExp, string][] = [
  [/그랜져/g, '그랜저'],
  [/산타페/g, '싼타페'],
  [/소나타/g, '쏘나타'],
  [/소렌토/g, '쏘렌토'],
  [/소울/g, '쏘울'],
  [/아반테/g, '아반떼'],
  [/투산/g, '투싼'],
  [/가니발/g, '카니발'],
  [/랙스턴/g, '렉스턴'],
  [/펠리세이드|팰리세이트/g, '팰리세이드'],
  // 실제 접수 데이터에서 나온 것들 — 사전을 늘리는 것보다 여기서 한 번에 펴는 게 싸다
  [/아반뗴|아반떄/g, '아반떼'],
  [/스포티쥐/g, '스포티지'],
  [/티구왕/g, '티구안'],
  [/노틸어스/g, '노틸러스'],
];

// 긴 별칭이 먼저 걸리도록 미리 정렬해 둔다 — "모델 3"이 "모델"보다 먼저 맞아야 한다.
//
// needsEdge — 영문·숫자가 섞인 짧은 별칭(K5, X3, IG, A6 …)은 남의 이름 한가운데
//   우연히 박힐 수 있어서, 앞뒤가 영문·숫자가 아닐 때만 인정한다.
//     "더뉴k5" → k5 앞이 '뉴'(한글)라 통과
//     "ix35"   → x3 뒤가 '5'라 탈락 (X3로 오인하지 않는다)
//
//   한글 별칭(모닝, 레이, 니로 …)은 그냥 부분일치다. 전엔 두 글자짜리를 전부 "토막이
//   통째로 같을 때만"으로 묶었는데, 그러면 "올뉴모닝"이 모닝으로 안 걸린다(토막이
//   '올뉴모닝' 하나라서). 실제 접수 728건을 돌려보고 찾은 구멍이다.
const ALIAS_INDEX: { alias: string; needsEdge: boolean; re: RegExp | null; entry: CarModelEntry }[] =
  ALL_CAR_MODELS
    .flatMap((entry) =>
      entry.aliases.map((a) => {
        const alias = squash(a);
        // squash()가 기호를 이미 다 털어내서 alias는 영문·숫자·한글뿐이다.
        // 그래서 정규식에 그대로 넣어도 안전하다(이스케이프 불필요).
        const needsEdge = alias.length <= 3 && /[a-z0-9]/.test(alias);
        // 오른쪽 경계는 별칭의 끝 글자에 따라 다르다.
        //   끝이 숫자(K5, X5, A6 …) → 뒤에 숫자가 더 붙으면 다른 차다. x5는 x55가 아니다.
        //   끝이 글자(GLC, EQS, RX …) → 뒤에 숫자가 붙는 게 정상이다(GLC250, EQS450, RX350).
        //     이걸 막아놨더니 "GLC 250d"·"EQS450"이 통째로 안 걸렸다.
        const endsDigit = /[0-9]$/.test(alias);
        const re = needsEdge
          ? new RegExp('(^|[^a-z0-9])' + alias + (endsDigit ? '([^a-z0-9]|$)' : '([^a-z]|$)'))
          : null;
        return { alias, needsEdge, re, entry };
      }),
    )
    .filter((x) => x.alias.length > 0)
    .sort((a, b) => b.alias.length - a.alias.length);

const BY_SLUG = new Map(ALL_CAR_MODELS.map((m) => [m.slug, m]));

export function findBySlug(slug: string): CarModelEntry | null {
  return BY_SLUG.get(slug) ?? null;
}

/**
 * 자유 텍스트 차량명 → 차종. 못 알아보면 null.
 *
 * null을 "기타"로 뭉뚱그리지 않는 이유: 못 알아본 차를 한 칸에 모아두면 그 칸이
 * 제일 큰 차종처럼 보인다. 모르면 집계에서 빼고, 대신 로그로 남겨 사전을 늘린다.
 */
export function matchCarModel(...texts: (string | null | undefined)[]): CarModelEntry | null {
  const joined = texts.filter(Boolean).join(' ');
  if (!joined.trim()) return null;

  let fixed = joined;
  for (const [re, to] of TYPO_FIXES) fixed = fixed.replace(re, to);

  // 긴 별칭은 공백을 턴 쪽에서 찾는다 — "더 뉴 그랜저"를 한 덩어리로 봐야 하니까.
  // 짧은 별칭은 공백을 살린 쪽에서 본다 — "BMW X5 30d"의 x5는 앞뒤가 떨어져 있어야
  // 하는데, 공백을 털면 'bmwx530d'가 되어 경계가 사라진다. 그래서 둘을 나눠 둔다.
  const hay = squash(fixed);
  const loose = spaced(fixed);
  if (!hay) return null;
  for (const { alias, needsEdge, re, entry } of ALIAS_INDEX) {
    if (needsEdge) {
      if (re!.test(loose) || re!.test(hay)) return entry;
    } else if (hay.includes(alias)) {
      return entry;
    }
  }
  return null;
}
