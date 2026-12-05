/**
 * 예매 상태 전이 동시성 테스트 (docs/plan.md AC16~AC21)
 *
 * - 시나리오마다 전용 구역을 새로 만들고 같은 시나리오를 REPEAT회 반복한다.
 * - 한 번 반복할 때마다 실패 사유를 모으고, 마지막에 "실패 0회"를 단언한다.
 *   (첫 실패에서 바로 멈추지 않도록 해서, 20회 중 몇 회가 어떤 이유로 실패했는지 남긴다)
 * - 재고 불변식: Redis 재고 == DB remainQuantity − Σ(PENDING 예매 수량)
 *   한 번 반복할 때 불변식 차이(gap)가 변했는지로 판정한다 (앞선 반복의 실패가 누적돼 보이지 않도록)
 */
import request from 'supertest';
import pino from 'pino';
import app from '../../src/index';
import { prisma } from '../../src/utils/prisma';
import { redis } from '../../src/utils/redis';
import * as reservationRepo from '../../src/repositories/reservation.repository';
import { stockKey, lockKey } from '../../src/repositories/reservation.repository';
import { completeReservation } from '../../src/services/reservation.service';
import { admittedKey } from '../../src/repositories/queue.repository';
import {
  expireReservation,
  expiryQueue,
  type ReservationExpiryPayload,
} from '../../src/queues/workers/reservation.worker';
import logger from '../../src/utils/logger';
import { closeTestConnections } from '../testTeardown';

jest.setTimeout(180_000);

const USER_EMAIL = 'conc_user@test.com';
const ADMIN_EMAIL = 'conc_admin@test.com';
const PASSWORD = 'password123';

const REPEAT = 20;
const QTY = 2;
const PRICE = 10_000;
const ZONE_TOTAL = 100;

/**
 * 순서 뒤집기: 앞 절반은 동시에 출발, 뒤 절반은 "원래 먼저 이기던 쪽"의 호출 시작만 늦춘다.
 * (src 코드나 구현 내부는 건드리지 않고, 테스트에서 호출을 시작하는 시점만 지연)
 * 뒤 절반 i번째 반복의 지연값 = FLIP_DELAYS_MS[i - REPEAT/2]
 */
const FLIP_DELAYS_MS = [2, 4, 6, 8, 10, 15, 20, 30, 40, 50];

let userToken: string;
let userId: string;
let adminToken: string;
let concertId: string;

// ──────────────────────────────────────────
// Setup / Teardown
// ──────────────────────────────────────────

async function cleanDb(): Promise<void> {
  await prisma.payment.deleteMany({});
  await prisma.reservation.deleteMany({});
  await prisma.concertZone.deleteMany({});
  await prisma.concert.deleteMany({});
  await prisma.refreshToken.deleteMany({});
  await prisma.user.deleteMany({ where: { email: { in: [USER_EMAIL, ADMIN_EMAIL] } } });
}

beforeAll(async () => {
  await cleanDb();

  await request(app).post('/api/auth/register').send({
    email: ADMIN_EMAIL,
    password: PASSWORD,
    nickname: 'concadmin',
    role: 'ADMIN',
  });
  const adminLogin = await request(app)
    .post('/api/auth/login')
    .send({ email: ADMIN_EMAIL, password: PASSWORD });
  adminToken = adminLogin.body.data.accessToken;

  await request(app).post('/api/auth/register').send({
    email: USER_EMAIL,
    password: PASSWORD,
    nickname: 'concuser',
  });
  const userLogin = await request(app)
    .post('/api/auth/login')
    .send({ email: USER_EMAIL, password: PASSWORD });
  userToken = userLogin.body.data.accessToken;
  userId = userLogin.body.data.user.id;

  const concertRes = await request(app)
    .post('/api/admin/concerts')
    .set('Authorization', `Bearer ${adminToken}`)
    .send({
      title: '동시성 테스트 콘서트',
      artist: '테스트 아티스트',
      venue: '테스트 홀',
      concertDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      saleStartAt: new Date(Date.now() - 60_000).toISOString(),
    });
  concertId = concertRes.body.data.id;
  await prisma.concert.update({ where: { id: concertId }, data: { status: 'ON_SALE' } });
});

afterEach(() => {
  jest.restoreAllMocks();
});

afterAll(async () => {
  // 반복 테스트가 만든 delayed 만료 job 정리 (테스트 환경에서는 Worker가 돌지 않아 그대로 남는다)
  await expiryQueue.drain(true);
  await cleanDb();
  const zoneKeys = await redis.keys('zone:*');
  const queueKeys = await redis.keys('queue:*');
  const holdKeys = await redis.keys('reservation:*:hold');
  if (zoneKeys.length > 0) await redis.del(...zoneKeys);
  if (queueKeys.length > 0) await redis.del(...queueKeys);
  if (holdKeys.length > 0) await redis.del(...holdKeys);
  await closeTestConnections();
});

// ──────────────────────────────────────────
// Helpers
// ──────────────────────────────────────────

function delayFor(i: number): number {
  const half = REPEAT / 2;
  return i < half ? 0 : FLIP_DELAYS_MS[i - half];
}

/** ms 뒤에 호출을 시작한다 (supertest 요청은 then 시점에 전송되므로 fn 안에서 만들어야 함) */
function later<T>(ms: number, fn: () => PromiseLike<T>): Promise<T> {
  if (ms === 0) return Promise.resolve().then(fn);
  return new Promise<void>((r) => setTimeout(r, ms)).then(fn);
}

async function createZone(name: string): Promise<string> {
  const res = await request(app)
    .post(`/api/admin/concerts/${concertId}/zones`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ name, price: PRICE, totalQuantity: ZONE_TOTAL });
  if (res.status !== 201) throw new Error(`구역 생성 실패: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data.id as string;
}

/** 실제 API로 PENDING 예매를 만든다 (Redis 선점 + lock + Payment READY + 만료 job 등록) */
async function createPending(zoneId: string): Promise<string> {
  // 앞선 반복에서 PENDING으로 남은 예매의 lock 때문에 -2(이미 선점 중)가 나지 않도록 lock만 지운다.
  // lock 삭제는 재고 수치를 바꾸지 않으므로 불변식에 영향 없음.
  await redis.del(lockKey(zoneId, userId));
  await redis.set(admittedKey(concertId, userId), '1', 'EX', 300);
  const res = await request(app)
    .post('/api/reservations')
    .set('Authorization', `Bearer ${userToken}`)
    .send({ concertZoneId: zoneId, quantity: QTY });
  if (res.status !== 201) throw new Error(`예매 생성 실패: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data.reservationId as string;
}

function expiryPayload(reservationId: string, zoneId: string): ReservationExpiryPayload {
  return { reservationId, concertZoneId: zoneId, userId, concertId, quantity: QTY };
}

function sendWebhook(reservationId: string, status: 'DONE' | 'FAILED', paymentKey: string) {
  return request(app)
    .post('/api/payments/webhook')
    .send({
      eventType: 'PAYMENT_STATUS_CHANGED',
      data: { paymentKey, orderId: reservationId, orderName: '', status, totalAmount: PRICE * QTY },
    });
}

function sendCancel(reservationId: string) {
  return request(app)
    .delete(`/api/reservations/${reservationId}`)
    .set('Authorization', `Bearer ${userToken}`);
}

function sendExtend(reservationId: string) {
  return request(app)
    .post(`/api/reservations/${reservationId}/extend`)
    .set('Authorization', `Bearer ${userToken}`);
}

interface State {
  status: string;
  extendedAt: Date | null;
  paymentStatus: string;
  remain: number;
  stock: number;
  lock: boolean;
}

async function readState(reservationId: string, zoneId: string): Promise<State> {
  const [reservation, payment, zone, stockRaw, lockExists] = await Promise.all([
    prisma.reservation.findUniqueOrThrow({ where: { id: reservationId } }),
    prisma.payment.findUniqueOrThrow({ where: { reservationId } }),
    prisma.concertZone.findUniqueOrThrow({ where: { id: zoneId } }),
    redis.get(stockKey(zoneId)),
    redis.exists(lockKey(zoneId, userId)),
  ]);
  lastFinalStatus = reservation.status;
  return {
    status: reservation.status,
    extendedAt: reservation.extendedAt,
    paymentStatus: payment.status,
    remain: zone.remainQuantity,
    stock: Number(stockRaw),
    lock: lockExists === 1,
  };
}

/** Redis 재고 − (DB remainQuantity − Σ PENDING 수량). 정상이면 0 */
async function invariantGap(zoneId: string): Promise<number> {
  const [zone, pending, stockRaw] = await Promise.all([
    prisma.concertZone.findUniqueOrThrow({ where: { id: zoneId } }),
    prisma.reservation.aggregate({
      where: { concertZoneId: zoneId, status: 'PENDING' },
      _sum: { quantity: true },
    }),
    redis.get(stockKey(zoneId)),
  ]);
  return Number(stockRaw) - (zone.remainQuantity - (pending._sum.quantity ?? 0));
}

/** 수량 변화량을 q(=QTY) 단위 문자열로 */
function q(delta: number): string {
  const n = delta / QTY;
  return `${n >= 0 ? '+' : ''}${n}q`;
}

interface FinalExpectation {
  payment: string;
  dStock: number;
  dRemain: number;
  lock: boolean;
}

/** 최종 상태별 기대값과 비교해 실패 사유를 모은다 */
function checkFinal(
  before: State,
  after: State,
  expectations: Record<string, FinalExpectation>,
  f: string[],
): void {
  const exp = expectations[after.status];
  if (!exp) {
    f.push(`예상 밖 최종 상태 ${after.status}`);
    return;
  }
  const dStock = after.stock - before.stock;
  const dRemain = after.remain - before.remain;
  if (after.paymentStatus !== exp.payment) {
    f.push(`${after.status}인데 Payment ${after.paymentStatus} (기대 ${exp.payment})`);
  }
  if (dStock !== exp.dStock) {
    const note = dStock === 2 * QTY ? ', 재고 복구 2회' : '';
    f.push(`${after.status}인데 Redis 재고 ${q(dStock)} (기대 ${q(exp.dStock)}${note})`);
  }
  if (dRemain !== exp.dRemain) {
    f.push(`${after.status}인데 DB 잔량 ${q(dRemain)} (기대 ${q(exp.dRemain)})`);
  }
  if (after.lock !== exp.lock) {
    f.push(`${after.status}인데 lock ${after.lock ? '남음' : '없음'}`);
  }
}

function describeOutcome(r: PromiseSettledResult<{ status: number }>, label: string, f: string[]): number | null {
  if (r.status === 'rejected') {
    f.push(`${label} 예외: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`);
    return null;
  }
  return r.value.status;
}

function describeVoid(r: PromiseSettledResult<void>, label: string, f: string[]): void {
  if (r.status === 'rejected') {
    f.push(`${label} 예외: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`);
  }
}

interface ScenarioSummary {
  시나리오: string;
  반복: number;
  실패: number;
  사유: Record<string, number>;
  최종상태: Record<string, number>;
  지연별: Record<string, string[]>;
}

/** 반복마다 최종 예매 상태를 기록 (어느 쪽이 이겼는지 분포 확인용) */
let lastFinalStatus = '';

async function runScenario(
  name: string,
  iterate: (i: number) => Promise<string[]>,
): Promise<ScenarioSummary> {
  const reasons: Record<string, number> = {};
  const finals: Record<string, number> = {};
  const byDelay: Record<string, string[]> = {};
  let failed = 0;
  for (let i = 0; i < REPEAT; i++) {
    lastFinalStatus = '(확인 전 예외)';
    let labels: string[];
    try {
      labels = await iterate(i);
    } catch (err) {
      labels = [`반복 실행 예외: ${err instanceof Error ? err.message : String(err)}`];
    }
    finals[lastFinalStatus] = (finals[lastFinalStatus] ?? 0) + 1;
    const dKey = `${delayFor(i)}ms`;
    (byDelay[dKey] ??= []).push(lastFinalStatus);
    const unique = [...new Set(labels)];
    if (unique.length > 0) {
      failed++;
      for (const l of unique) reasons[l] = (reasons[l] ?? 0) + 1;
    }
  }
  const summary: ScenarioSummary = {
    시나리오: name,
    반복: REPEAT,
    실패: failed,
    사유: reasons,
    최종상태: finals,
    지연별: byDelay,
  };
  // 결과 기록용 (progress.txt 작성 시 참고)
  console.log(`[CONCURRENCY] ${JSON.stringify(summary)}`);
  return summary;
}

function expectNoFailures(s: ScenarioSummary): void {
  expect({ 실패: s.실패, 사유: s.사유 }).toEqual({ 실패: 0, 사유: {} });
}

/** 양쪽 승리 경로가 각각 1회 이상 실제로 실행됐는지 */
function expectBothOutcomes(s: ScenarioSummary, a: string, b: string): void {
  expect({ [a]: (s.최종상태[a] ?? 0) >= 1, [b]: (s.최종상태[b] ?? 0) >= 1 }).toEqual({ [a]: true, [b]: true });
}

const CONFIRMED_EXP: FinalExpectation = { payment: 'DONE', dStock: 0, dRemain: -QTY, lock: false };
const EXPIRED_EXP: FinalExpectation = { payment: 'FAILED', dStock: QTY, dRemain: 0, lock: false };

// ──────────────────────────────────────────
// 시나리오 본문 (Promise.all 버전과 지연 주입 버전이 공유)
// ──────────────────────────────────────────

async function iterDoneVsExpire(zoneId: string, i: number, tag: string): Promise<string[]> {
  const d = delayFor(i); // 뒤집기: 만료 쪽을 늦춤
  const f: string[] = [];
  const id = await createPending(zoneId);
  const before = await readState(id, zoneId);
  const gapBefore = await invariantGap(zoneId);

  const [wh, ex] = await Promise.allSettled([
    sendWebhook(id, 'DONE', `pk_${tag}_${i}`),
    later(d, () => expireReservation(expiryPayload(id, zoneId))),
  ]);
  const whStatus = describeOutcome(wh, 'webhook', f);
  if (whStatus !== null && whStatus !== 200) f.push(`webhook 응답 ${whStatus} (기대 200)`);
  describeVoid(ex, '만료 처리', f);

  const after = await readState(id, zoneId);
  checkFinal(before, after, { CONFIRMED: CONFIRMED_EXP, EXPIRED: EXPIRED_EXP }, f);
  if ((await invariantGap(zoneId)) !== gapBefore) f.push('재고 불변식 깨짐');
  return f;
}

async function iterDoneVsCancel(zoneId: string, i: number, tag: string): Promise<string[]> {
  const d = delayFor(i); // 뒤집기: webhook 쪽을 늦춤
  const f: string[] = [];
  const id = await createPending(zoneId);
  const before = await readState(id, zoneId);
  const gapBefore = await invariantGap(zoneId);

  const [wh, cc] = await Promise.allSettled([
    later(d, () => sendWebhook(id, 'DONE', `pk_${tag}_${i}`)),
    sendCancel(id),
  ]);
  const whStatus = describeOutcome(wh, 'webhook', f);
  if (whStatus !== null && whStatus !== 200) f.push(`webhook 응답 ${whStatus} (기대 200)`);
  const cancelStatus = describeOutcome(cc, '취소 요청', f);

  const after = await readState(id, zoneId);
  checkFinal(
    before,
    after,
    {
      CONFIRMED: CONFIRMED_EXP,
      CANCELLED: { payment: 'CANCELLED', dStock: QTY, dRemain: 0, lock: false },
    },
    f,
  );
  if (after.status === 'CONFIRMED' && cancelStatus !== null && cancelStatus !== 400) {
    f.push(`CONFIRMED인데 취소 응답 ${cancelStatus} (기대 400)`);
  }
  if (after.status === 'CANCELLED' && cancelStatus !== null && cancelStatus !== 200) {
    f.push(`CANCELLED인데 취소 응답 ${cancelStatus} (기대 200)`);
  }
  if ((await invariantGap(zoneId)) !== gapBefore) f.push('재고 불변식 깨짐');
  return f;
}

async function iterFailedVsExpire(zoneId: string, i: number, tag: string): Promise<string[]> {
  const d = delayFor(i); // 뒤집기: 만료 쪽을 늦춤
  const f: string[] = [];
  const id = await createPending(zoneId);
  const before = await readState(id, zoneId);
  const gapBefore = await invariantGap(zoneId);

  const [wh, ex] = await Promise.allSettled([
    sendWebhook(id, 'FAILED', `pk_${tag}_${i}`),
    later(d, () => expireReservation(expiryPayload(id, zoneId))),
  ]);
  const whStatus = describeOutcome(wh, 'webhook', f);
  if (whStatus !== null && whStatus !== 200) f.push(`webhook 응답 ${whStatus} (기대 200)`);
  describeVoid(ex, '만료 처리', f);

  const after = await readState(id, zoneId);
  checkFinal(
    before,
    after,
    {
      CANCELLED: { payment: 'FAILED', dStock: QTY, dRemain: 0, lock: false },
      EXPIRED: EXPIRED_EXP,
    },
    f,
  );
  if ((await invariantGap(zoneId)) !== gapBefore) f.push('재고 불변식 깨짐');
  return f;
}

async function iterCancelVsExpire(zoneId: string, i: number): Promise<string[]> {
  const d = delayFor(i); // 뒤집기: 만료 쪽을 늦춤
  const f: string[] = [];
  const id = await createPending(zoneId);
  const before = await readState(id, zoneId);
  const gapBefore = await invariantGap(zoneId);

  const [cc, ex] = await Promise.allSettled([
    sendCancel(id),
    later(d, () => expireReservation(expiryPayload(id, zoneId))),
  ]);
  const cancelStatus = describeOutcome(cc, '취소 요청', f);
  describeVoid(ex, '만료 처리', f);

  const after = await readState(id, zoneId);
  checkFinal(
    before,
    after,
    {
      CANCELLED: { payment: 'CANCELLED', dStock: QTY, dRemain: 0, lock: false },
      EXPIRED: EXPIRED_EXP,
    },
    f,
  );
  if (after.status === 'CANCELLED' && cancelStatus !== null && cancelStatus !== 200) {
    f.push(`CANCELLED인데 취소 응답 ${cancelStatus} (기대 200)`);
  }
  if (after.status === 'EXPIRED' && cancelStatus !== null && cancelStatus !== 400) {
    f.push(`EXPIRED인데 취소 응답 ${cancelStatus} (기대 400)`);
  }
  if ((await invariantGap(zoneId)) !== gapBefore) f.push('재고 불변식 깨짐');
  return f;
}

async function iterExtendVsExpire(zoneId: string, i: number): Promise<string[]> {
  const d = delayFor(i); // 뒤집기: 만료 쪽을 늦춤
  const f: string[] = [];
  const id = await createPending(zoneId);
  await redis.expire(lockKey(zoneId, userId), 55); // 연장 가능 구간(≤ 60초)으로 맞춤
  const before = await readState(id, zoneId);
  const gapBefore = await invariantGap(zoneId);

  const [ext, ex] = await Promise.allSettled([
    sendExtend(id),
    later(d, () => expireReservation(expiryPayload(id, zoneId))),
  ]);
  const extStatus = describeOutcome(ext, '연장 요청', f);
  describeVoid(ex, '만료 처리', f);

  const after = await readState(id, zoneId);
  // 만료가 반영됐는데(Payment FAILED / 재고 복구) 상태가 PENDING이면 "되살아남"
  if (after.status === 'PENDING' && (after.paymentStatus === 'FAILED' || after.stock !== before.stock)) {
    f.push('EXPIRED 예매가 PENDING으로 되살아남');
  }
  checkFinal(
    before,
    after,
    {
      PENDING: { payment: 'READY', dStock: 0, dRemain: 0, lock: true },
      EXPIRED: EXPIRED_EXP,
    },
    f,
  );
  if (extStatus === 200 && after.status !== 'PENDING') {
    f.push(`연장 응답 200인데 최종 상태 ${after.status}`);
  }
  if (extStatus === 200 && !after.extendedAt) f.push('연장 응답 200인데 extendedAt 없음');
  lastFinalStatus = `${after.status}(연장 ${extStatus ?? '예외'})`;
  if ((await invariantGap(zoneId)) !== gapBefore) f.push('재고 불변식 깨짐');
  return f;
}

async function iterExtendVsExtend(zoneId: string): Promise<string[]> {
  const f: string[] = [];
  const id = await createPending(zoneId);
  await redis.expire(lockKey(zoneId, userId), 55);
  const gapBefore = await invariantGap(zoneId);

  const [a, b] = await Promise.allSettled([sendExtend(id), sendExtend(id)]);
  const sa = describeOutcome(a, '연장 요청 A', f);
  const sb = describeOutcome(b, '연장 요청 B', f);
  const codes = [sa, sb];
  const okCount = codes.filter((c) => c === 200).length;
  if (okCount === 2) f.push('연장 2건 모두 200 (연장 2회 적용)');
  if (okCount === 0) f.push(`연장 2건 모두 실패 (${codes.join(', ')})`);
  if (okCount === 1) {
    const other = codes.find((c) => c !== 200);
    if (other !== 409 && other !== 400) f.push(`진 쪽 연장 응답 ${other} (기대 409 또는 400)`);
  }

  const after = await readState(id, zoneId);
  if (after.status !== 'PENDING') f.push(`최종 상태 ${after.status} (기대 PENDING)`);
  if (!after.extendedAt) f.push('extendedAt 없음');

  // 연장이 한 번만 적용됐는지 관찰 가능한 결과로 확인 (결정 1)
  const ttl = await redis.ttl(lockKey(zoneId, userId));
  if (ttl > 300) f.push(`lock TTL ${ttl}초 (300초 초과 — 두 번 연장됨)`);
  const extJobs = (await expiryQueue.getDelayed()).filter(
    (j) => j.data?.reservationId === id && j.id === `expiry_${id}_ext`,
  );
  if (extJobs.length !== 1) f.push(`_ext 만료 job ${extJobs.length}개 (기대 1개)`);
  if ((await invariantGap(zoneId)) !== gapBefore) f.push('재고 불변식 깨짐');
  return f;
}

// ──────────────────────────────────────────
// 보조: 결제 레코드 없는 상태 전이 (createReservation 도중 Payment 생성 전 구간)
// ──────────────────────────────────────────

describe('결제 레코드가 없는 PENDING 예매의 상태 전이', () => {
  /** Payment 없이 PENDING 예매만 만든다 (방어 경로: 현재 createReservation은 Payment를 행과 함께 생성하므로 정상 흐름에선 생기지 않음) */
  async function createPendingWithoutPayment(zoneId: string): Promise<string> {
    const r = await prisma.reservation.create({
      data: { userId, concertZoneId: zoneId, quantity: QTY, totalPrice: PRICE * QTY, status: 'PENDING' },
    });
    return r.id;
  }

  it('DONE webhook → 확정하지 않고 롤백 (PENDING 유지, DB 잔량 변화 없음)', async () => {
    const zoneId = await createZone('NOPAY-DONE');
    const id = await createPendingWithoutPayment(zoneId);
    const remainBefore = (await prisma.concertZone.findUniqueOrThrow({ where: { id: zoneId } })).remainQuantity;

    const res = await sendWebhook(id, 'DONE', 'pk_nopay_done');

    expect(res.status).toBe(500);
    const reservation = await prisma.reservation.findUniqueOrThrow({ where: { id } });
    expect(reservation.status).toBe('PENDING');
    const remainAfter = (await prisma.concertZone.findUniqueOrThrow({ where: { id: zoneId } })).remainQuantity;
    expect(remainAfter).toBe(remainBefore);
  });

  it('만료 처리 → EXPIRED로 전이하고 logger.warn에 reservationId를 남김', async () => {
    const zoneId = await createZone('NOPAY-EXP');
    const id = await createPendingWithoutPayment(zoneId);
    const warnSpy = jest.spyOn(logger, 'warn');

    await expireReservation(expiryPayload(id, zoneId));

    const reservation = await prisma.reservation.findUniqueOrThrow({ where: { id } });
    expect(reservation.status).toBe('EXPIRED');
    expect(warnSpy).toHaveBeenCalledWith(expect.objectContaining({ reservationId: id }), expect.any(String));
  });
});

// ──────────────────────────────────────────
// AC16~AC21: Promise.all 동시 실행 ×20
// ──────────────────────────────────────────

describe('예매 상태 전이 동시성 (×20: 10회 동시 출발 + 10회 순서 뒤집기)', () => {
  it('AC16: DONE webhook ∥ 만료 처리 → 정확히 한쪽만 반영', async () => {
    const zoneId = await createZone('AC16');
    const s = await runScenario('AC16', (i) => iterDoneVsExpire(zoneId, i, 'ac16'));
    expectNoFailures(s);
    expectBothOutcomes(s, 'CONFIRMED', 'EXPIRED');
  });

  it('AC17: DONE webhook ∥ 사용자 취소 → 정확히 한쪽만 반영', async () => {
    const zoneId = await createZone('AC17');
    const s = await runScenario('AC17', (i) => iterDoneVsCancel(zoneId, i, 'ac17'));
    expectNoFailures(s);
    expectBothOutcomes(s, 'CONFIRMED', 'CANCELLED');
  });

  it('AC18: FAILED webhook ∥ 만료 처리 → 재고 복구 정확히 1회', async () => {
    const zoneId = await createZone('AC18');
    const s = await runScenario('AC18', (i) => iterFailedVsExpire(zoneId, i, 'ac18'));
    expectNoFailures(s);
    expectBothOutcomes(s, 'CANCELLED', 'EXPIRED');
  });

  it('AC19: 사용자 취소 ∥ 만료 처리 → 정확히 한쪽만 반영', async () => {
    const zoneId = await createZone('AC19');
    const s = await runScenario('AC19', (i) => iterCancelVsExpire(zoneId, i));
    expectNoFailures(s);
    expectBothOutcomes(s, 'CANCELLED', 'EXPIRED');
  });

  it('AC20: 연장 ∥ 만료 처리 → EXPIRED 예매가 PENDING으로 되살아나지 않음', async () => {
    const zoneId = await createZone('AC20');
    const s = await runScenario('AC20', (i) => iterExtendVsExpire(zoneId, i));
    expectNoFailures(s);
    // 핵심 경로: 연장이 먼저 권한을 확보 → 200 + PENDING 유지 (원래 job 만료는 no-op)
    expectBothOutcomes(s, 'PENDING(연장 200)', 'EXPIRED(연장 400)');
  });

  it('AC21: 같은 예매 연장 2건 동시 → 정확히 1건만 200', async () => {
    const zoneId = await createZone('AC21');
    expectNoFailures(await runScenario('AC21', () => iterExtendVsExtend(zoneId)));
  });
});

// ──────────────────────────────────────────
// AC25: 연장 후 만료 job 존재 (연장 job은 별도 jobId expiry_{id}_ext)
// ──────────────────────────────────────────

describe('AC25: 연장 후 만료 job', () => {
  async function getJobPayload(jobId: string): Promise<ReservationExpiryPayload | null> {
    const job = await expiryQueue.getJob(jobId);
    return job ? (job.data as ReservationExpiryPayload) : null;
  }

  async function stockOf(zoneId: string): Promise<number> {
    return Number(await redis.get(stockKey(zoneId)));
  }

  it('AC25(a): 연장 200 후 expiry_{id}_ext job이 delayed 상태로 존재', async () => {
    const zoneId = await createZone('AC25-a');
    const id = await createPending(zoneId);
    await redis.expire(lockKey(zoneId, userId), 55);

    const res = await sendExtend(id);

    expect(res.status).toBe(200);
    const extJob = await expiryQueue.getJob(`expiry_${id}_ext`);
    expect(extJob).toBeDefined();
    expect(await extJob?.getState()).toBe('delayed');
    expect((extJob?.data as ReservationExpiryPayload).jobKind).toBe('extended');
  });

  it('AC25(b): 원래 job 제거가 실패해도 연장은 200, ext job 존재, 원래 job 실행은 no-op', async () => {
    const zoneId = await createZone('AC25-b');
    const id = await createPending(zoneId);
    await redis.expire(lockKey(zoneId, userId), 55);

    // 장애 주입: 원래 job 조회(제거 경로)만 실패시킨다 (BullMQ Queue 객체 — 외부 의존성 장애 재현)
    const originalGetJob = expiryQueue.getJob.bind(expiryQueue);
    const getJobSpy = jest.spyOn(expiryQueue, 'getJob').mockImplementation(async (jobId: string) => {
      if (jobId === `expiry_${id}`) throw new Error('주입된 job 제거 실패');
      return originalGetJob(jobId);
    });

    const res = await sendExtend(id);
    getJobSpy.mockRestore();

    expect(res.status).toBe(200);
    expect(await expiryQueue.getJob(`expiry_${id}_ext`)).toBeDefined();

    // 제거에 실패한 원래 job이 그대로 남아 있고, 그 payload로 실행해도 아무것도 바뀌지 않음
    const originalPayload = await getJobPayload(`expiry_${id}`);
    expect(originalPayload).not.toBeNull();
    const stockBefore = await stockOf(zoneId);

    await expireReservation(originalPayload as ReservationExpiryPayload);

    const reservation = await prisma.reservation.findUniqueOrThrow({ where: { id } });
    expect(reservation.status).toBe('PENDING');
    expect(await stockOf(zoneId)).toBe(stockBefore);
  });

  it('AC25(c): ext job payload로 만료 처리 → EXPIRED + 재고 복구 정확히 1회', async () => {
    const zoneId = await createZone('AC25-c');
    const id = await createPending(zoneId);
    await redis.expire(lockKey(zoneId, userId), 55);
    expect((await sendExtend(id)).status).toBe(200);

    const extPayload = await getJobPayload(`expiry_${id}_ext`);
    expect(extPayload).not.toBeNull();
    const stockBefore = await stockOf(zoneId);

    await expireReservation(extPayload as ReservationExpiryPayload);
    // 같은 ext job이 한 번 더 실행돼도 재고는 다시 복구되지 않음
    await expireReservation(extPayload as ReservationExpiryPayload);

    const reservation = await prisma.reservation.findUniqueOrThrow({ where: { id } });
    expect(reservation.status).toBe('EXPIRED');
    expect(await stockOf(zoneId)).toBe(stockBefore + QTY);
  });

  it('AC25(d): 권한은 확보했지만 lock이 이미 없어 400 → 원래 job은 no-op, ext job이 EXPIRED + 재고 복구 1회', async () => {
    const zoneId = await createZone('AC25-d');

    // lock을 수 ms 뒤 사라지게 해서 "TTL 검사는 통과(0초) → 권한 확보 → EXPIRE 시점엔 lock 없음" 순서를 만든다.
    // 타이밍에 의존하므로 PX 값을 바꿔 가며 해당 상태(400 + extendedAt 기록)가 나올 때까지 시도한다.
    const PX_CANDIDATES = [1, 2, 3, 4, 5, 6, 8, 10, 12, 15, 20, 25, 30, 40];
    let hit: { id: string; px: number } | null = null;
    const attempts: string[] = [];
    for (const px of PX_CANDIDATES) {
      const candidateId = await createPending(zoneId);
      await redis.pexpire(lockKey(zoneId, userId), px);
      const res = await sendExtend(candidateId);
      const r = await prisma.reservation.findUniqueOrThrow({ where: { id: candidateId } });
      attempts.push(`PX ${px}ms → 응답 ${res.status}, extendedAt ${r.extendedAt ? '기록됨' : '없음'}, ${r.status}`);
      if (res.status === 400 && r.extendedAt !== null && r.status === 'PENDING') {
        hit = { id: candidateId, px };
        break;
      }
    }
    // 재현 실패 시 검증 없이 통과하지 않도록 명시적으로 실패시킨다
    if (!hit) {
      throw new Error(
        'AC25(d) 전제 상태 재현 실패: 모든 PX 후보에서 "400 + extendedAt 기록 + PENDING" 상태가 나오지 않아 ' +
          '이후 단언을 검증하지 못함. 환경 속도에 맞게 PX_CANDIDATES 조정 필요.\n' +
          attempts.join('\n'),
      );
    }
    const id = hit.id;
    console.log(`[AC25-d] lock PX ${hit.px}ms에서 "권한 확보 + lock 없음 → 400" 상태 재현`);

    // 원래 job → 연장된 예매라 no-op
    const originalPayload = await getJobPayload(`expiry_${id}`);
    expect(originalPayload).not.toBeNull();
    const stockBefore = await stockOf(zoneId);
    await expireReservation(originalPayload as ReservationExpiryPayload);
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id } })).status).toBe('PENDING');
    expect(await stockOf(zoneId)).toBe(stockBefore);

    // ext job → EXPIRED + 재고 복구 정확히 1회
    const extPayload = await getJobPayload(`expiry_${id}_ext`);
    expect(extPayload).not.toBeNull();
    await expireReservation(extPayload as ReservationExpiryPayload);
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id } })).status).toBe('EXPIRED');
    expect(await stockOf(zoneId)).toBe(stockBefore + QTY);
  });
});

// ──────────────────────────────────────────
// AC22~AC23: 종료된 예매에 도착한 DONE webhook
// ──────────────────────────────────────────

describe('AC22~AC23: 이미 종료된 예매에 DONE webhook', () => {
  async function zoneNumbers(zoneId: string): Promise<{ stock: number; remain: number }> {
    const zone = await prisma.concertZone.findUniqueOrThrow({ where: { id: zoneId } });
    return { stock: Number(await redis.get(stockKey(zoneId))), remain: zone.remainQuantity };
  }

  it.each([
    ['EXPIRED', 'FAILED'],
    ['CANCELLED', 'CANCELLED'],
  ] as const)(
    'AC22: %s 예매에 DONE → 200, 상태 유지, Payment status 유지(%s) + paymentKey만 저장, 재고 불변, logger.error 1회',
    async (finalStatus, paymentStatus) => {
      const zoneId = await createZone(`AC22-${finalStatus}`);
      const id = await createPending(zoneId);
      if (finalStatus === 'EXPIRED') {
        await expireReservation(expiryPayload(id, zoneId));
      } else {
        expect((await sendCancel(id)).status).toBe(200);
      }
      const before = await zoneNumbers(zoneId);
      const errorSpy = jest.spyOn(logger, 'error');
      const paymentKey = `pk_ac22_late_${finalStatus}`;

      const res = await sendWebhook(id, 'DONE', paymentKey);

      expect(res.status).toBe(200);
      const reservation = await prisma.reservation.findUniqueOrThrow({ where: { id } });
      expect(reservation.status).toBe(finalStatus);
      const payment = await prisma.payment.findUniqueOrThrow({ where: { reservationId: id } });
      expect(payment.status).toBe(paymentStatus);
      expect(payment.paymentKey).toBe(paymentKey);
      expect(await zoneNumbers(zoneId)).toEqual(before);
      const lateDoneLogs = errorSpy.mock.calls.filter(
        ([obj]) =>
          typeof obj === 'object' &&
          obj !== null &&
          (obj as Record<string, unknown>).reservationId === id &&
          (obj as Record<string, unknown>).paymentKey === paymentKey,
      );
      expect(lateDoneLogs).toHaveLength(1);
    },
  );

  it('AC23: CONFIRMED 예매에 DONE 재전송 → 200, 아무 변화 없음, logger.error 호출 없음', async () => {
    const zoneId = await createZone('AC23');
    const id = await createPending(zoneId);
    expect((await sendWebhook(id, 'DONE', 'pk_ac23_first')).status).toBe(200);
    const before = await zoneNumbers(zoneId);
    const paymentBefore = await prisma.payment.findUniqueOrThrow({ where: { reservationId: id } });
    const errorSpy = jest.spyOn(logger, 'error');

    const res = await sendWebhook(id, 'DONE', 'pk_ac23_retry');

    expect(res.status).toBe(200);
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id } })).status).toBe('CONFIRMED');
    const paymentAfter = await prisma.payment.findUniqueOrThrow({ where: { reservationId: id } });
    expect(paymentAfter.status).toBe('DONE');
    expect(paymentAfter.paymentKey).toBe(paymentBefore.paymentKey);
    expect(paymentAfter.paidAt?.getTime()).toBe(paymentBefore.paidAt?.getTime());
    expect(await zoneNumbers(zoneId)).toEqual(before);
    expect(errorSpy).not.toHaveBeenCalled();
  });
});

// ──────────────────────────────────────────
// AC24: Authorization 헤더 값이 로그에 남지 않음
// ──────────────────────────────────────────

describe('AC24: Authorization 헤더 로그 미기록', () => {
  /**
   * pino는 메인 스레드에서 직렬화·redact를 마친 JSON 한 줄을 출력 스트림에 write한다
   * (pino-http의 요청 단위 child logger도 같은 스트림 공유). 그 write를 가로채 실제 출력 내용을 확인한다.
   */
  function captureLogOutput(): { lines: string[]; restore: () => void } {
    const stream = (logger as unknown as Record<symbol, { write: (chunk: string) => boolean }>)[
      pino.symbols.streamSym
    ];
    const lines: string[] = [];
    const spy = jest.spyOn(stream, 'write').mockImplementation(function (this: unknown, chunk: string) {
      lines.push(String(chunk));
      return true;
    });
    return { lines, restore: () => spy.mockRestore() };
  }

  /** pino-http는 응답 finish 이벤트에서 로그를 쓰므로 한 틱 기다린다 */
  const flush = () => new Promise((r) => setTimeout(r, 50));

  it('AC24(a): webhook 요청의 Authorization 값이 어떤 로그에도 남지 않음', async () => {
    const zoneId = await createZone('AC24-a');
    const id = await createPending(zoneId);
    const secret = 'Basic dGVzdF9zZWNyZXRfa2V5X2FjMjQ6';
    const capture = captureLogOutput();

    const res = await request(app)
      .post('/api/payments/webhook')
      .set('Authorization', secret)
      .send({
        eventType: 'PAYMENT_STATUS_CHANGED',
        data: { paymentKey: 'pk_ac24', orderId: id, orderName: '', status: 'DONE', totalAmount: PRICE * QTY },
      });
    await flush();
    capture.restore();

    expect(res.status).toBe(200);
    expect(capture.lines.length).toBeGreaterThan(0); // 로그 캡처 자체가 동작했는지
    expect(capture.lines.filter((l) => l.includes(secret))).toEqual([]);
  });

  it('AC24(b): 일반 인증 API 요청(GET /api/reservations)의 Bearer 토큰이 로그에 남지 않고 [Redacted]로 치환', async () => {
    const capture = captureLogOutput();

    const res = await request(app).get('/api/reservations').set('Authorization', `Bearer ${userToken}`);
    await flush();
    capture.restore();

    expect(res.status).toBe(200);
    const requestLogs = capture.lines.filter((l) => l.includes('/api/reservations'));
    expect(requestLogs.length).toBeGreaterThan(0); // pino-http 요청 로그가 실제로 캡처됐는지
    expect(capture.lines.filter((l) => l.includes(userToken))).toEqual([]);
    expect(requestLogs.some((l) => l.includes('"authorization":"[Redacted]"'))).toBe(true);
  });
});

// ──────────────────────────────────────────
// 11. 리뷰 반영: 예매 생성 도중(Redis 선점 전) 들어온 취소
//   createReservation은 PENDING 행을 먼저 만들고 그 뒤에 Redis 재고를 선점한다.
//   그 사이 상태를 DB에 직접 만들어(선점 전 PENDING 행: Redis 차감·lock 없음) 결정적으로 재현한다.
// ──────────────────────────────────────────

describe('리뷰 반영: Redis 선점 전 PENDING 예매에 취소', () => {
  /** createReservation이 행만 만들고 preemptStock은 아직 실행하지 않은 상태 */
  async function createRowBeforePreempt(zoneId: string): Promise<string> {
    const r = await prisma.reservation.create({
      data: { userId, concertZoneId: zoneId, quantity: QTY, totalPrice: PRICE * QTY, status: 'PENDING' },
    });
    return r.id;
  }

  it('R1: 선점 전 예매 취소 → 받은 적 없는 재고를 돌려주지 않음 (Redis 재고 불변, 불변식 유지)', async () => {
    const zoneId = await createZone('R1');
    // 불변식 기준값은 행 생성 전에 잰다 (선점 전 PENDING 행은 그 자체로 일시적 불일치 상태)
    const gapBefore = await invariantGap(zoneId);
    const id = await createRowBeforePreempt(zoneId);
    const stockBefore = Number(await redis.get(stockKey(zoneId)));

    const res = await sendCancel(id);

    expect(res.status).toBe(200);
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id } })).status).toBe('CANCELLED');
    expect(Number(await redis.get(stockKey(zoneId)))).toBe(stockBefore);
    expect(await invariantGap(zoneId)).toBe(gapBefore);
  });

  it('R1b: 같은 사용자·구역의 다른 PENDING 예매가 잡은 lock을 지우지 않음', async () => {
    const zoneId = await createZone('R1b');
    const holderId = await createPending(zoneId); // 실제 선점: lock 값 = holderId
    const id = await createRowBeforePreempt(zoneId);
    const stockBefore = Number(await redis.get(stockKey(zoneId)));

    const res = await sendCancel(id);

    expect(res.status).toBe(200);
    expect(await redis.get(lockKey(zoneId, userId))).toBe(holderId);
    expect(Number(await redis.get(stockKey(zoneId)))).toBe(stockBefore);
  });
});

describe('리뷰 반영: 취소가 끼어든 뒤 예매 생성의 나머지 단계가 이어지는 경우', () => {
  it('R2: 행 생성 → 취소 → 선점 이후 단계 실행 → 201 대신 409, 재고 누수 없음, lock 남지 않음', async () => {
    const zoneId = await createZone('R2');
    const zone = await prisma.concertZone.findUniqueOrThrow({ where: { id: zoneId } });
    const input = { concertZoneId: zoneId, quantity: QTY };
    const totalPrice = zone.price * QTY;
    const stockBefore = Number(await redis.get(stockKey(zoneId)));
    const gapBefore = await invariantGap(zoneId);

    // 1) createReservation의 첫 단계와 똑같이 예매 행 생성 (실제 repository 함수 사용)
    await redis.del(lockKey(zoneId, userId));
    await redis.set(admittedKey(concertId, userId), '1', 'EX', 300);
    const reservation = await reservationRepo.createReservation(userId, input, totalPrice);
    // 2) 선점 전에 사용자가 취소
    expect((await sendCancel(reservation.id)).status).toBe(200);
    // 3) createReservation의 나머지 단계가 이어서 실행됨
    const outcome = await completeReservation({
      reservationId: reservation.id,
      userId,
      concertId,
      input,
      totalPrice,
    }).then(
      (value) => ({ ok: true as const, value }),
      (err: unknown) => ({ ok: false as const, err }),
    );

    expect(outcome.ok).toBe(false); // 취소된 예매에 201(성공 응답)이 나가면 안 됨
    if (!outcome.ok) expect(outcome.err).toMatchObject({ statusCode: 409 });
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: reservation.id } })).status).toBe('CANCELLED');
    const payment = await prisma.payment.findUnique({ where: { reservationId: reservation.id } });
    expect(payment?.status ?? null).not.toBe('READY'); // 취소된 예매에 결제 대기 레코드가 생기면 안 됨
    expect(Number(await redis.get(stockKey(zoneId)))).toBe(stockBefore); // 선점한 재고는 돌려받음
    expect(await redis.get(lockKey(zoneId, userId))).toBeNull();
    expect(await invariantGap(zoneId)).toBe(gapBefore);
  });
});

describe('리뷰 반영: DONE 확정 후 lock 정리 실패', () => {
  it('L1: 확정 후 Redis lock 정리만 실패해도 200, 확정 유지, logger.warn에 reservationId', async () => {
    const zoneId = await createZone('L1');
    const id = await createPending(zoneId);
    const warnSpy = jest.spyOn(logger, 'warn');

    // 장애 주입 범위: "확정 후 lock 정리" 호출 하나만 실패시키고 나머지 Redis 호출은 원래대로 통과
    //   - 수정 후: 확정 Lua 스크립트(본문에 '-- commit-stock' 표식) 실행
    //   - 수정 전: 이 예매 lock 키에 대한 DEL
    const originalEval = redis.eval.bind(redis) as (...a: unknown[]) => Promise<unknown>;
    const originalDel = redis.del.bind(redis) as (...a: unknown[]) => Promise<number>;
    const evalSpy = jest.spyOn(redis, 'eval').mockImplementation(((...args: unknown[]) => {
      if (typeof args[0] === 'string' && args[0].includes('-- commit-stock')) {
        return Promise.reject(new Error('주입된 확정 스크립트 실패'));
      }
      return originalEval(...args);
    }) as typeof redis.eval);
    const delSpy = jest.spyOn(redis, 'del').mockImplementation(((...args: unknown[]) => {
      if (args[0] === lockKey(zoneId, userId)) return Promise.reject(new Error('주입된 lock 삭제 실패'));
      return originalDel(...args);
    }) as typeof redis.del);

    const res = await sendWebhook(id, 'DONE', 'pk_l1');
    evalSpy.mockRestore();
    delSpy.mockRestore();

    expect(res.status).toBe(200);
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id } })).status).toBe('CONFIRMED');
    expect((await prisma.payment.findUniqueOrThrow({ where: { reservationId: id } })).status).toBe('DONE');
    expect(warnSpy).toHaveBeenCalledWith(expect.objectContaining({ reservationId: id }), expect.any(String));
  });
});
