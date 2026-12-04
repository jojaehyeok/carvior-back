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
  { slug: 'hyundai-tucson',    maker: '현대', name: '투싼',       category: 'SUV',    aliases: ['투싼', '투산', 'NX4', 'TL투싼', 'tucson'] },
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
  { slug: 'benz-cclass',   maker: '벤츠',     name: 'C클래스',  category: '중형',   aliases: ['C클래스', 'C200', 'C220', 'C300', '씨클래스'] },
  { slug: 'benz-sclass',   maker: '벤츠',     name: 'S클래스',  category: '대형',   aliases: ['S클래스', 'S500', 'S350', 'S63', '에스클래스'] },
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

export const ALL_CAR_MODELS: CarModelEntry[] = [...DOMESTIC_MODELS, ...MORE_MODELS];

// ── 정규화 ────────────────────────────────────────────────────────────

/**
 * 비교용 축약형. 띄어쓰기·하이픈·점을 다 털고 소문자로 맞춘다.
 * "더 뉴 그랜저 IG" → "더뉴그랜저ig"
 */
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
];

// 긴 별칭이 먼저 걸리도록 미리 정렬해 둔다 — "모델 3"이 "모델"보다 먼저 맞아야 한다.
const ALIAS_INDEX: { alias: string; short: boolean; entry: CarModelEntry }[] = ALL_CAR_MODELS
  .flatMap((entry) => entry.aliases.map((a) => ({ alias: squash(a), short: squash(a).length <= 2, entry })))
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

  const hay = squash(fixed);
  if (!hay) return null;
  // 짧은 별칭(IG, K5 …)은 통째로 떨어진 토막일 때만 인정한다 — 두 글자가 남의 이름
  // 한가운데 우연히 들어가 엉뚱한 차종으로 묶이는 걸 막는다.
  const tokens = new Set(fixed.split(/[\s\-_.()[\]/,]+/).map(squash).filter(Boolean));

  for (const { alias, short, entry } of ALIAS_INDEX) {
    if (short) {
      if (tokens.has(alias)) return entry;
    } else if (hay.includes(alias)) {
      return entry;
    }
  }
  return null;
}
