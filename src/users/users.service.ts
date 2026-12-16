import { BadRequestException, Injectable, ConflictException, UnauthorizedException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { JwtService } from '@nestjs/jwt';
import { User } from './entities/user.entity';
import * as bcrypt from 'bcryptjs';

@Injectable()
export class UsersService {
  constructor(
    @InjectRepository(User)
    private readonly repo: Repository<User>,
    private readonly jwt: JwtService,
  ) {}

  // 고객용 네이티브 앱 전용 — 웹은 계속 NextAuth 자체 세션을 쓰므로 영향 없음.
  // JWT_SECRET이 서버 .env에 없으면 jwt.sign()이 그대로 던져서 로그인 자체가 500으로
  // 죽는 사고가 있었음(2026-08-18) — 토큰 발급 실패가 로그인 성공 여부를 막으면 안 되므로
  // 반드시 여기서 흡수하고 빈 문자열로 대체한다(고객앱 토큰 저장만 실패, 웹 로그인은 정상).
  private issueToken(userId: number): string {
    try {
      return this.jwt.sign({ sub: userId });
    } catch (e) {
      // 조용히 ''을 돌려주면 "계정을 못 찾았다"로 오해된다. 로그에는 반드시 남긴다.
      console.error(
        '[users] JWT 서명 실패 — 서버 .env의 JWT_SECRET 확인 필요.',
        (e as Error)?.message,
      );
      return '';
    }
  }

  /**
   * 이메일로 채팅용 토큰만 다시 발급한다(내부 호출 전용).
   *
   * 웹은 NextAuth 세션을 쓰는데, 토큰은 로그인하는 순간에만 세션에 실린다.
   * 그래서 기능이 추가되기 전부터 로그인해 있던 사람은 토큰이 없다 — 다시 로그인하라고
   * 하는 대신, 서버가 세션을 확인한 뒤 이 경로로 토큰을 받아다 쓴다.
   * 비밀번호를 받지 않으므로 반드시 내부키로 막아야 한다(컨트롤러에서 InternalKeyGuard).
   */
  async issueTokenForEmail(email: string): Promise<{ token: string; userId: number } | null> {
    const user = await this.repo.findOne({ where: { email } });
    if (!user) return null;
    return { token: this.issueToken(user.id), userId: user.id };
  }

  // provider+providerId 버전 — 소셜 계정번호만 들고 있을 때 쓴다.
  // 카카오는 이메일 동의를 안 받은 계정이 많아 이메일로는 못 찾는다.
  async issueTokenForSocial(
    provider: string | undefined,
    providerId: string,
  ): Promise<{ token: string; userId: number } | null> {
    if (!providerId) return null;
    if (provider) {
      const exact = await this.repo.findOne({ where: { provider, providerId } });
      if (exact) return { token: this.issueToken(exact.id), userId: exact.id };
    }
    // provider를 모르는 오래된 세션 구제용. providerId만으로 찾되, 짧은 값은 보지 않는다 —
    // 이메일 가입자의 users.id(한두 자리)와 우연히 겹쳐 남의 계정을 내줄 수 있다.
    if (providerId.length < 6) return null;
    const user = await this.repo.findOne({ where: { providerId } });
    if (!user) return null;
    return { token: this.issueToken(user.id), userId: user.id };
  }

  // 같은 목적의 id 버전 — 세션에 있는 userId로 바로 찾는다(이메일이 없는 소셜 계정 대응)
  async issueTokenForUserId(userId: number): Promise<{ token: string; userId: number } | null> {
    if (!userId || Number.isNaN(userId)) return null;
    const user = await this.repo.findOne({ where: { id: userId } });
    if (!user) return null;
    return { token: this.issueToken(user.id), userId: user.id };
  }

  async findByEmail(email: string): Promise<User | null> {
    return this.repo.findOne({ where: { email } });
  }

  async findById(id: number): Promise<User | null> {
    return this.repo.findOne({ where: { id } });
  }

  async register(data: {
    email: string;
    password: string;
    name: string;
    phone?: string;
    role?: string;
    company?: string | null;
    logoUrl?: string | null;
    isExportOnly?: boolean;
    canConfirmBilling?: boolean;
    isPurchaseTeam?: boolean;
    dealerLicenseUrl?: string;
    businessRegUrl?: string;
    businessNumber?: string;
    companyName?: string;
    marketingConsent?: boolean;
    /**
     * 사무장 가입 — 사업자등록증과 사업자등록번호를 들고 온다.
     *
     * role 을 따로 만들지 않는다. 사무장도 딜러일 수 있고, 사무장인지는 officeStatus 가
     * 말한다. role 을 늘리면 권한을 보는 자리마다 갈래가 하나씩 늘어난다.
     */
    officeApply?: boolean;
    shopBizNumber?: string;
  }): Promise<User & { token: string }> {
    const existing = await this.findByEmail(data.email);
    if (existing) throw new ConflictException('이미 사용 중인 이메일입니다.');

    const hashed = await bcrypt.hash(data.password, 10);
    const isDealer = data.role === 'dealer';

    /*
      사무장 신청은 가입과 같이 받는다 — 가입하고 나서 또 한 번 올리게 하면 그 사이에
      나간 분이 '사무장도 딜러도 아닌 계정'으로 남는다.

      여기서 승인하지는 않는다. 사무장은 그 사업자번호의 주인이 되어 남의 소속을
      승인하는 자리라, 카비어 운영자가 사업자등록증을 보고 한 번 확인해야 한다.
    */
    const officeBiz = UsersService.validBizNumber(data.shopBizNumber);
    const wantsOffice = !!data.officeApply && !!officeBiz && !!data.businessRegUrl;
    const user = this.repo.create({
      email:             data.email,
      password:          hashed,
      name:              data.name,
      phone:             data.phone,
      role:              data.role ?? 'user',
      company:           data.company || null,
      logoUrl:           data.logoUrl || null,
      isExportOnly:      data.isExportOnly ?? false,
      canConfirmBilling: data.canConfirmBilling ?? false,
      isPurchaseTeam: data.isPurchaseTeam ?? false,
      provider:          'local',
      dealerLicenseUrl:  data.dealerLicenseUrl,
      businessRegUrl:    data.businessRegUrl,
      businessNumber:    data.businessNumber,
      companyName:       data.companyName,
      dealerStatus:      isDealer ? 'pending' : 'none',
      marketingConsent:  data.marketingConsent ?? false,
      officeStatus:      wantsOffice ? 'pending' : 'none',
      shopBizNumber:     wantsOffice ? officeBiz : null,
      // 승인 전에는 소속도 대기다 — 사무장 승인이 곧 자기 소속 승인이 된다.
      shopStatus:        wantsOffice ? 'pending' : 'none',
    });
    const saved = await this.repo.save(user);
    // save()는 select:false와 무관하게 넘겨받은 객체를 그대로 반환하므로
    // 해시된 비밀번호라도 응답에 남지 않게 명시적으로 제거한다
    const { password: _pw, ...safe } = saved as any;
    return { ...(safe as User), token: this.issueToken(saved.id) };
  }

  async login(email: string, password: string): Promise<User & { token: string }> {
    const user = await this.repo
      .createQueryBuilder('user')
      .addSelect('user.password')
      .where('user.email = :email', { email })
      .getOne();

    if (!user) throw new UnauthorizedException('이메일 또는 비밀번호가 올바르지 않습니다.');
    const ok = await bcrypt.compare(password, user.password ?? '');
    if (!ok)  throw new UnauthorizedException('이메일 또는 비밀번호가 올바르지 않습니다.');

    const { password: _, ...safe } = user as any;
    // 웹은 이 응답에서 자기가 쓰는 필드만 읽고 나머지는 무시하므로 token 필드
    // 추가는 NextAuth CredentialsProvider 쪽에 영향 없음(고객용 앱 전용 필드)
    return { ...(safe as User), token: this.issueToken(user.id) };
  }

  async findOrCreateSocial(data: {
    provider: string;
    providerId: string;
    email?: string;
    name?: string;
    profileImage?: string;
  }): Promise<User & { token: string }> {
    let user = await this.repo.findOne({
      where: { provider: data.provider, providerId: data.providerId },
    });
    if (!user && data.email) {
      user = await this.repo.findOne({ where: { email: data.email } });
    }
    let saved: User;
    if (user) {
      user.provider   = data.provider;
      user.providerId = data.providerId;
      if (data.name)         user.name         = data.name;
      if (data.profileImage) user.profileImage = data.profileImage;
      // 처음 만들 때 카카오가 이메일을 안 줬다면 비어 있다. 나중에 동의해서
      // 들어오면 그때 채워준다 — 비어 있을 때만. 이미 있는 이메일을 덮으면
      // 다른 계정과 충돌하거나 로그인 수단이 바뀐다.
      if (!user.email && data.email) user.email = data.email;
      saved = await this.repo.save(user);
    } else {
      const newUser = this.repo.create({
        provider:     data.provider,
        providerId:   data.providerId,
        email:        data.email,
        name:         data.name,
        profileImage: data.profileImage,
      });
      saved = await this.repo.save(newUser);
    }
    return { ...saved, token: this.issueToken(saved.id) };
  }

  /**
   * 소셜로 들어온 분의 빈 칸을 한 번 채운다.
   *
   * 카카오는 이메일 동의를 안 받은 계정이 많아서 소셜 가입자는 이메일이 비어 있는 일이
   * 흔하다. 번호는 아예 받을 길이 없다. 그 상태로 두면 연락할 방법도, 비밀번호를
   * 되찾을 길도 없는 회원이 쌓인다.
   *
   * **비어 있을 때만 채운다.** 이미 있는 값을 덮으면 로그인 수단이 바뀌어 버린다 —
   * 여기는 "처음 한 번" 자리이지 정보 수정 자리가 아니다.
   * 번호는 문자 인증을 거쳐야 해서 컨트롤러에서 먼저 확인하고 들어온다.
   */
  async completeProfile(
    userId: number,
    data: { email?: string; name?: string; marketingConsent?: boolean },
  ) {
    const user = await this.repo.findOneBy({ id: userId });
    if (!user) throw new UnauthorizedException('회원 정보를 찾을 수 없습니다.');

    const email = (data.email ?? '').trim();
    if (email && !user.email) {
      const taken = await this.repo.findOne({ where: { email } });
      if (taken && taken.id !== user.id) {
        throw new ConflictException('이미 다른 계정이 쓰고 있는 이메일입니다.');
      }
      user.email = email;
    }

    const name = (data.name ?? '').trim();
    if (name && !user.name) user.name = name;
    if (typeof data.marketingConsent === 'boolean') user.marketingConsent = data.marketingConsent;

    const saved = await this.repo.save(user);
    return { ok: true, id: saved.id, email: saved.email, phone: saved.phone, name: saved.name };
  }

  async findAll(): Promise<User[]> {
    return this.repo.find({ order: { createdAt: 'DESC' } });
  }

  async updateRole(id: number, role: string): Promise<User> {
    const user = await this.repo.findOneBy({ id });
    if (!user) throw new UnauthorizedException('유저를 찾을 수 없습니다.');
    user.role = role;
    return this.repo.save(user);
  }

  async updatePassword(id: number, newPassword: string): Promise<void> {
    const user = await this.repo.findOneBy({ id });
    if (!user) throw new UnauthorizedException('유저를 찾을 수 없습니다.');
    user.password = await bcrypt.hash(newPassword, 10);
    await this.repo.save(user);
  }

  // 관리자 계정의 이름/연락처/발주사 코드 수정 — 만들고 나서 코드를 잘못 넣었을 때
  // 계정을 지우고 다시 만들 필요 없이 바로 고칠 수 있게 함
  async updateAdminInfo(id: number, data: { name?: string; phone?: string; company?: string | null; companyName?: string | null; logoUrl?: string | null; profileImage?: string | null; isExportOnly?: boolean; canConfirmBilling?: boolean; isPurchaseTeam?: boolean }): Promise<User> {
    const user = await this.repo.findOneBy({ id });
    if (!user) throw new UnauthorizedException('유저를 찾을 수 없습니다.');
    if (data.name !== undefined) user.name = data.name;
    if (data.phone !== undefined) user.phone = data.phone;
    if (data.company !== undefined) user.company = data.company || null;
    /*
      companyName 은 소속 상호명(라벨)이다 — 바로 위 company(발주사 코드, 대시보드 권한이
      걸린 값)와는 전혀 다른 칸이니 헷갈리지 말 것.
      카비어 비즈가 이 상호로 상사를 가려서 직원을 합류시킨다. 카카오·네이버로 가입한
      사람은 /register 를 안 거쳐 이 칸이 비어 있어서, 계정 설정에서 채울 수 있어야 한다.
    */
    if (data.companyName !== undefined) user.companyName = data.companyName || '';
    if (data.logoUrl !== undefined) user.logoUrl = data.logoUrl || null;
    if (data.profileImage !== undefined) user.profileImage = data.profileImage || null;
    if (data.isExportOnly !== undefined) user.isExportOnly = data.isExportOnly;
    if (data.canConfirmBilling !== undefined) user.canConfirmBilling = data.canConfirmBilling;
    if (data.isPurchaseTeam !== undefined) user.isPurchaseTeam = data.isPurchaseTeam;
    return this.repo.save(user);
  }

  async updateMarketingConsent(id: number, consent: boolean): Promise<User> {
    const user = await this.repo.findOneBy({ id });
    if (!user) throw new UnauthorizedException('유저를 찾을 수 없습니다.');
    user.marketingConsent = consent;
    return this.repo.save(user);
  }

  // 슈퍼관리자(대시보드 하드코딩 계정 'admin')는 users 테이블에 행이 없어서 토큰을 저장할
  // 데가 없다. 로그인 방식은 그대로 두고, 알림을 켜는 순간 전용 행을 만들어 거기에 저장한다.
  // company가 null이라 기존 코드에서 자연스럽게 SUPER_ADMIN으로 취급된다.
  static readonly SUPER_ADMIN_EMAIL = 'superadmin@carvior.store';

  async updateSuperAdminWebPushToken(webPushToken: string): Promise<void> {
    let user = await this.repo.findOne({ where: { email: UsersService.SUPER_ADMIN_EMAIL } });
    if (!user) {
      user = this.repo.create({
        email: UsersService.SUPER_ADMIN_EMAIL,
        name: '슈퍼관리자',
        role: 'admin',
        company: null,
        // 이 행으로는 로그인하지 않는다(로그인은 대시보드 하드코딩 계정). 비밀번호는 쓰이지 않지만
        // 컬럼이 비면 안 되므로 로그인 불가능한 값을 넣어둔다.
        password: 'disabled-login-notification-only',
      });
    }
    user.webPushToken = webPushToken;
    await this.repo.save(user);
  }

  // 슈퍼관리자용 웹 알림 수신 대상 — company가 없는 관리자 계정들
  async findSuperAdminsWithWebPush(): Promise<User[]> {
    const admins = await this.repo.find({ where: { role: 'admin' } });
    return admins.filter(u => !u.company && u.webPushToken);
  }

  async updateWebPushToken(id: number, webPushToken: string): Promise<void> {
    await this.repo.update(id, { webPushToken });
  }

  async updatePushToken(id: number, pushToken: string): Promise<void> {
    await this.repo.update(id, { pushToken });
  }

  async findAdmins(): Promise<User[]> {
    return this.repo.find({ where: { role: 'admin' }, order: { createdAt: 'DESC' } });
  }

  async findDealers(): Promise<User[]> {
    return this.repo.find({ where: { role: 'dealer' }, order: { createdAt: 'DESC' } });
  }

  async updateDealerStatus(id: number, status: string): Promise<User> {
    const ALLOWED = ['none', 'pending', 'approved', 'rejected'];
    if (!ALLOWED.includes(status)) throw new BadRequestException('잘못된 상태값입니다.');
    const user = await this.repo.findOneBy({ id });
    if (!user) throw new UnauthorizedException('유저를 찾을 수 없습니다.');
    user.dealerStatus = status;
    return this.repo.save(user);
  }

  async applyDealer(id: number, data: {
    dealerLicenseUrl: string;
    businessRegUrl?: string;
    businessNumber?: string;
    companyName?: string;
  }): Promise<User> {
    if (!data.dealerLicenseUrl) throw new BadRequestException('자동차 매매종사원증을 업로드해주세요.');
    const user = await this.repo.findOneBy({ id });
    if (!user) throw new UnauthorizedException('유저를 찾을 수 없습니다.');
    user.role             = 'dealer';
    user.dealerLicenseUrl = data.dealerLicenseUrl;
    if (data.businessRegUrl) user.businessRegUrl = data.businessRegUrl;
    if (data.businessNumber) user.businessNumber = data.businessNumber;
    if (data.companyName)    user.companyName    = data.companyName;
    user.dealerStatus = 'pending';
    return this.repo.save(user);
  }

  /* ─────────────────────── 소속 상사 ─────────────────────── */

  /** 사업자등록번호에서 숫자만. 하이픈을 넣어 치신 분과 아닌 분이 같은 값이 되게. */
  private static bizDigits(value: unknown): string {
    return String(value ?? '').replace(/[^0-9]/g, '');
  }

  /** 열 자리가 안 되면 번호로 치지 않는다 — 덜 친 값으로 맞추면 엉뚱한 상사에 붙는다. */
  private static validBizNumber(value: unknown): string {
    const d = UsersService.bizDigits(value);
    return d.length >= 10 ? d.slice(0, 20) : '';
  }

  /**
   * 사무장 신청 — 사업자등록증을 올리고 카비어 운영자의 승인을 기다린다.
   *
   * 여기서 바로 승인하지 않는 이유: 사무장은 그 사업자번호의 주인이 되어 남의 소속을
   * 승인하는 자리다. 자기가 적은 번호로 바로 주인이 되게 두면, 남의 상사 번호를 적고
   * 그 상사 사람들의 소속을 마음대로 승인할 수 있다.
   */
  async applyOfficeManager(id: number, data: {
    businessRegUrl?: string;
    shopBizNumber?: string;
    companyName?: string;
  }): Promise<User> {
    const biz = UsersService.validBizNumber(data.shopBizNumber);
    if (!biz) throw new BadRequestException('사업자등록번호를 정확히 입력해주세요.');
    if (!data.businessRegUrl) throw new BadRequestException('사업자등록증을 업로드해주세요.');

    const user = await this.repo.findOneBy({ id });
    if (!user) throw new UnauthorizedException('유저를 찾을 수 없습니다.');

    /*
      이미 주인이 있는 번호인지 본다.

      한 상사에 사무장이 둘일 수는 있다(실제로 그렇다). 막지 않고 신청만 올린다 —
      누가 진짜 그 사무실 사람인지는 운영자가 사업자등록증을 보고 가린다. 여기서
      막으면 먼저 신청한 사람이 그 상사를 영영 잠가 버린다.
    */
    user.officeStatus   = 'pending';
    user.shopBizNumber  = biz;
    user.businessRegUrl = data.businessRegUrl;
    if (data.companyName) user.companyName = data.companyName;
    return this.repo.save(user);
  }

  /** 운영자 화면이 읽는 사무장 목록 — 승인대기가 먼저 보이게 정렬은 화면에서 한다. */
  async findOfficeManagers(): Promise<User[]> {
    return this.repo.find({
      where: [{ officeStatus: 'pending' }, { officeStatus: 'approved' }, { officeStatus: 'rejected' }],
      order: { createdAt: 'DESC' },
    });
  }

  /**
   * 사무장 자격 승인·거절 — 카비어 운영자만.
   *
   * 승인하면 그 사람의 소속도 같이 확정한다. 사무장은 자기 상사의 주인인데, 정작
   * 자기 소속은 '대기'로 남아 있으면 자기 자신을 승인해야 하는 모양이 된다.
   */
  async updateOfficeStatus(id: number, status: string, approverId?: number): Promise<User> {
    const ALLOWED = ['none', 'pending', 'approved', 'rejected'];
    if (!ALLOWED.includes(status)) throw new BadRequestException('잘못된 상태값입니다.');

    const user = await this.repo.findOneBy({ id });
    if (!user) throw new UnauthorizedException('유저를 찾을 수 없습니다.');
    if (status === 'approved' && !UsersService.validBizNumber(user.shopBizNumber)) {
      throw new BadRequestException('사업자등록번호가 없는 계정은 사무장으로 승인할 수 없습니다.');
    }

    user.officeStatus = status;
    if (status === 'approved') {
      user.shopStatus     = 'approved';
      user.shopApprovedBy = approverId ?? null;
      user.shopApprovedAt = new Date();
    }
    return this.repo.save(user);
  }

  /**
   * 소속 신청 — 사업자등록번호와 상호를 적어 "이 상사 사람입니다"를 올린다.
   *
   * 여기서 하는 일은 신청을 올리는 것뿐이다. 번호가 맞아도 아무것도 열리지 않는다 —
   * 그게 이 기능의 전부다. 값이 같은 것과 그 상사 사람인 것은 다르고, 확인은 사람이 한다.
   */
  async applyShopMembership(id: number, data: {
    shopBizNumber?: string;
    companyName?: string;
  }): Promise<{ shopStatus: string; hasManager: boolean }> {
    const biz = UsersService.validBizNumber(data.shopBizNumber);
    if (!biz) throw new BadRequestException('사업자등록번호를 정확히 입력해주세요.');

    const user = await this.repo.findOneBy({ id });
    if (!user) throw new UnauthorizedException('유저를 찾을 수 없습니다.');

    /*
      사무장이 자기 번호를 다시 올리는 경우는 그냥 둔다.

      이미 그 상사의 주인인데 '대기'로 떨어뜨리면, 승인해 줄 사람이 자기밖에 없는
      상태로 자기가 잠긴다.
    */
    if (user.officeStatus === 'approved' && UsersService.bizDigits(user.shopBizNumber) === biz) {
      return { shopStatus: user.shopStatus, hasManager: true };
    }

    user.shopBizNumber  = biz;
    user.shopStatus     = 'pending';
    user.shopApprovedBy = null;
    user.shopApprovedAt = null;
    if (data.companyName) user.companyName = data.companyName;
    await this.repo.save(user);

    /*
      승인해 줄 사무장이 있는지 알려 준다.

      없으면 신청은 올라가 있는데 아무도 안 보는 상태가 된다 — 그게 조용한 실패라,
      화면에서 "아직 사무장이 등록되지 않은 상사입니다. 카비어가 확인해 드립니다"를
      말해 줘야 한다. 그때는 운영팀이 대신 승인한다.
    */
    const manager = await this.repo.count({
      where: { officeStatus: 'approved', shopBizNumber: biz },
    });
    return { shopStatus: 'pending', hasManager: manager > 0 };
  }

  /**
   * 사무장이 보는 "우리 상사로 온 소속 신청" 목록.
   *
   * ⚠ 번호를 화면에서 받지 않는다. 부르는 사람의 계정에서 읽는다 — 번호를 받으면
   *   아무 번호나 적어 넣고 남의 상사 신청자 명단(이름·연락처)을 꺼내 볼 수 있다.
   */
  async findShopApplicants(managerId: number): Promise<User[]> {
    const manager = await this.repo.findOneBy({ id: managerId });
    if (!manager || manager.officeStatus !== 'approved') {
      throw new UnauthorizedException('사무장으로 승인된 계정만 볼 수 있습니다.');
    }
    const biz = UsersService.validBizNumber(manager.shopBizNumber);
    if (!biz) return [];

    return this.repo.find({
      where: { shopBizNumber: biz },
      order: { shopStatus: 'ASC', createdAt: 'DESC' },
    });
  }

  /**
   * 소속 승인·거절.
   *
   * 사무장이 누르거나(그 상사 번호가 같을 때만), 카비어 운영자가 대신 누른다.
   * 운영자 대행이 필요한 이유 — 사무장이 아직 없는 상사는 승인할 사람이 없다.
   *
   * @param byOperator 카비어 운영자가 내부 열쇠로 부른 경우. 번호 검사를 건너뛴다.
   */
  async reviewShopMembership(
    approverId: number | null,
    targetId: number,
    action: 'approve' | 'reject',
    byOperator = false,
  ): Promise<User> {
    const target = await this.repo.findOneBy({ id: targetId });
    if (!target) throw new UnauthorizedException('유저를 찾을 수 없습니다.');

    if (!byOperator) {
      const manager = approverId ? await this.repo.findOneBy({ id: approverId }) : null;
      if (!manager || manager.officeStatus !== 'approved') {
        throw new UnauthorizedException('사무장으로 승인된 계정만 할 수 있습니다.');
      }
      /*
        남의 상사 신청을 승인하지 못하게 번호를 맞춰 본다.

        이 한 줄이 없으면 승인된 사무장 아무나 다른 상사 사람을 자기 밑으로 끌어올 수
        있다 — 그러면 그쪽 매물이 통째로 열린다.
      */
      const mine = UsersService.validBizNumber(manager.shopBizNumber);
      if (!mine || mine !== UsersService.bizDigits(target.shopBizNumber)) {
        throw new UnauthorizedException('우리 상사로 온 신청이 아닙니다.');
      }
    }

    target.shopStatus     = action === 'approve' ? 'approved' : 'rejected';
    target.shopApprovedBy = action === 'approve' ? approverId : null;
    target.shopApprovedAt = action === 'approve' ? new Date() : null;
    return this.repo.save(target);
  }

  /** 카비어 운영팀·개발자가 보는 전체 소속 현황 — 상사를 가리지 않는다. */
  async findAllShopMemberships(): Promise<User[]> {
    return this.repo.find({
      where: [{ shopStatus: 'pending' }, { shopStatus: 'approved' }, { shopStatus: 'rejected' }],
      order: { shopStatus: 'ASC', createdAt: 'DESC' },
    });
  }

  /**
   * 승인된 소속의 사업자등록번호 — 같은 상사 자료를 열어도 되는지 가리는 **한 곳**.
   *
   * 매물 묶기·검차 무료가 전부 이 함수를 본다. 조건을 여러 군데 적으면 한쪽만 고치는
   * 날이 오고, 그러면 한 화면은 열리고 다른 화면은 안 열린다.
   */
  async approvedShopBizNumber(userId: number): Promise<string> {
    const user = await this.repo.findOneBy({ id: userId });
    if (!user || user.shopStatus !== 'approved') return '';
    return UsersService.validBizNumber(user.shopBizNumber);
  }
}
