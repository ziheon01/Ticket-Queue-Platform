import { prisma } from '../utils/prisma';
import { redis } from '../utils/redis';
import logger from '../utils/logger';
import type { CreateReservationInput } from '../dtos/reservation.dto';

// ── Redis Key helpers ────────────────────────────────────

export const stockKey = (zoneId: string) => `zone:${zoneId}:stock`;
export const lockKey = (zoneId: string, userId: string) => `zone:${zoneId}:lock:${userId}`;
/** 선점 기록: 이 예매가 실제로 차감한 수량. 있으면 "돌려받을 재고가 있다"는 뜻 */
export const holdKey = (reservationId: string) => `reservation:${reservationId}:hold`;

/**
 * hold 키 TTL (안전장치). 정상 경로에서는 재고 복구/확정 스크립트가 즉시 지운다.
 * 예매가 PENDING으로 있을 수 있는 최대 시간(선점 5분 + 연장 5분 = 10분)보다 충분히 길게 잡아,
 * 워커 장애로 만료 처리가 늦어져도 재고를 돌려받을 수 있게 하고, 예상 못 한 경로로 남은 키만 정리되게 한다.
 */
export const HOLD_TTL_SECONDS = 24 * 60 * 60;

// ── Lua script: 재고 확인 + 차감 + lock 설정 + 선점 기록 원자 처리 ──
// KEYS: 1=stock, 2=lock, 3=hold / ARGV: 1=수량, 2=lock TTL, 3=reservationId, 4=hold TTL
// Returns: 1=성공, -1=재고부족, -2=이미선점중
const PREEMPT_SCRIPT = `
local stock = tonumber(redis.call('GET', KEYS[1]))
if stock == nil then
  return -1
end
if stock < tonumber(ARGV[1]) then
  return -1
end
if redis.call('EXISTS', KEYS[2]) == 1 then
  return -2
end
redis.call('DECRBY', KEYS[1], tonumber(ARGV[1]))
redis.call('SET', KEYS[2], ARGV[3], 'EX', tonumber(ARGV[2]))
redis.call('SET', KEYS[3], ARGV[1], 'EX', tonumber(ARGV[4]))
return 1
`;

// ── Lua script: 재고 복구 (선점 기록이 있을 때만, 정확히 1회) ─────
// KEYS: 1=stock, 2=lock, 3=hold / ARGV: 1=reservationId
// - hold가 있으면 지우고 그 수량만큼 INCRBY → 선점하지 않은 예매는 재고를 늘리지 않음, 중복 호출해도 1회만 복구
// - lock은 값이 이 예매일 때만 삭제 → 같은 사용자·구역의 다른 예매 lock 보호
// - lock 존재 여부로 판단하지 않는 이유: lock TTL(5분)이 만료 job보다 먼저 끝나 만료 시점엔 lock이 없음
// Returns: 1=복구함, 0=복구할 선점 없음
const RELEASE_SCRIPT = `
-- release-stock
local held = redis.call('GET', KEYS[3])
if redis.call('GET', KEYS[2]) == ARGV[1] then
  redis.call('DEL', KEYS[2])
end
if held then
  redis.call('DEL', KEYS[3])
  redis.call('INCRBY', KEYS[1], tonumber(held))
  return 1
end
return 0
`;

// ── Lua script: 확정 (재고는 차감된 채 유지, 선점 기록·lock 정리) ──
// KEYS: 1=lock, 2=hold / ARGV: 1=reservationId
const COMMIT_SCRIPT = `
-- commit-stock
redis.call('DEL', KEYS[2])
if redis.call('GET', KEYS[1]) == ARGV[1] then
  redis.call('DEL', KEYS[1])
end
return 1
`;

// ── Redis stock / lock ───────────────────────────────────

export async function preemptStock(
  zoneId: string,
  userId: string,
  quantity: number,
  ttlSeconds: number,
  reservationId: string,
): Promise<number> {
  const result = await redis.eval(
    PREEMPT_SCRIPT,
    3,
    stockKey(zoneId),
    lockKey(zoneId, userId),
    holdKey(reservationId),
    String(quantity),
    String(ttlSeconds),
    reservationId,
    String(HOLD_TTL_SECONDS),
  );
  return result as number;
}

/** 이 예매가 선점한 재고를 돌려준다 (선점 기록이 있을 때만, 정확히 1회). 복구했으면 true */
export async function releaseStock(
  zoneId: string,
  userId: string,
  reservationId: string,
): Promise<boolean> {
  const result = await redis.eval(
    RELEASE_SCRIPT,
    3,
    stockKey(zoneId),
    lockKey(zoneId, userId),
    holdKey(reservationId),
    reservationId,
  );
  return result === 1;
}

/** 결제 확정: 차감한 재고는 그대로 두고 선점 기록과 (이 예매의) lock을 정리한다 */
export async function commitStock(zoneId: string, userId: string, reservationId: string): Promise<void> {
  await redis.eval(COMMIT_SCRIPT, 2, lockKey(zoneId, userId), holdKey(reservationId), reservationId);
}

export async function getLockTtl(zoneId: string, userId: string): Promise<number> {
  return redis.ttl(lockKey(zoneId, userId));
}

/** lock TTL 재설정. lock이 이미 없으면 false */
export async function extendLock(
  zoneId: string,
  userId: string,
  ttlSeconds: number,
): Promise<boolean> {
  const result = await redis.expire(lockKey(zoneId, userId), ttlSeconds);
  return result === 1;
}

// ── ConcertZone ──────────────────────────────────────────

export async function findZoneById(zoneId: string) {
  return prisma.concertZone.findUnique({
    where: { id: zoneId },
    include: { concert: true },
  });
}

// ── Reservation ──────────────────────────────────────────

export async function createReservation(
  userId: string,
  input: CreateReservationInput,
  totalPrice: number,
) {
  // 결제 레코드를 예매 행과 함께 생성 → "결제 레코드 없는 PENDING" 구간을 없앤다
  return prisma.reservation.create({
    data: {
      userId,
      concertZoneId: input.concertZoneId,
      quantity: input.quantity,
      totalPrice,
      status: 'PENDING',
      payment: { create: { amount: totalPrice, status: 'READY' } },
    },
  });
}

export async function findReservationById(id: string) {
  return prisma.reservation.findUnique({
    where: { id },
    include: {
      concertZone: {
        include: { concert: true },
      },
      payment: true,
    },
  });
}

export async function findReservationsByUser(userId: string) {
  return prisma.reservation.findMany({
    where: { userId },
    include: {
      concertZone: {
        include: { concert: true },
      },
      payment: true,
    },
    orderBy: { createdAt: 'desc' },
  });
}

/** createReservation 실패 롤백 전용 (상태 전이 경로는 transitionFromPending 사용) */
export async function updateReservationStatus(
  id: string,
  status: 'PENDING' | 'CONFIRMED' | 'CANCELLED' | 'EXPIRED',
) {
  return prisma.reservation.update({
    where: { id },
    data: { status },
  });
}

// ── 상태 전이 (PENDING일 때만, 조건부 UPDATE로 동시 요청 중 하나만 성공) ──

export type TransitionTarget =
  /** 결제 확정: Payment DONE + DB 잔량 차감 */
  | { to: 'CONFIRMED'; paymentKey: string; paidAt: Date }
  /** 타이머 만료: Payment FAILED. 원래 만료 job은 requireNotExtended=true (연장된 예매는 _ext job만 만료시킴) */
  | { to: 'EXPIRED'; requireNotExtended: boolean }
  /** 취소/결제 실패 */
  | { to: 'CANCELLED'; paymentStatus: 'CANCELLED' | 'FAILED' };

/** 전이에 성공한 예매 (부수효과는 job payload가 아니라 이 DB 값으로 수행) */
export interface TransitionedReservation {
  id: string;
  userId: string;
  concertZoneId: string;
  concertId: string;
  quantity: number;
}

/**
 * status가 PENDING일 때만 target 상태로 전이한다.
 * 예매 상태·결제 상태·(확정 시) DB 잔량 차감을 한 트랜잭션에서 처리한다.
 * 이미 다른 상태(또는 원래 job인데 연장된 예매)면 아무것도 바꾸지 않고 null을 반환한다.
 */
export async function transitionFromPending(
  id: string,
  target: TransitionTarget,
): Promise<TransitionedReservation | null> {
  return prisma.$transaction(async (tx) => {
    const where =
      target.to === 'EXPIRED' && target.requireNotExtended
        ? { id, status: 'PENDING' as const, extendedAt: null }
        : { id, status: 'PENDING' as const };

    const { count } = await tx.reservation.updateMany({ where, data: { status: target.to } });
    if (count === 0) return null;

    // Payment 레코드는 createReservation 도중 아직 없을 수 있다.
    // - 확정: 결제 레코드 없는 확정은 허용하지 않음 → 예외로 트랜잭션 전체 롤백 (PENDING 유지)
    // - 만료/취소: 예매 상태 전이는 진행하되 기록을 남김
    if (target.to === 'CONFIRMED') {
      const payment = await tx.payment.updateMany({
        where: { reservationId: id },
        data: { status: 'DONE', paymentKey: target.paymentKey, paidAt: target.paidAt },
      });
      if (payment.count === 0) {
        throw new Error(`[transitionFromPending] 결제 레코드가 없어 확정할 수 없습니다 (reservationId: ${id})`);
      }
    } else {
      const paymentStatus = target.to === 'EXPIRED' ? 'FAILED' : target.paymentStatus;
      const payment = await tx.payment.updateMany({
        where: { reservationId: id },
        data: { status: paymentStatus },
      });
      if (payment.count === 0) {
        logger.warn(
          { reservationId: id, to: target.to },
          '[transitionFromPending] 결제 레코드 없이 예매 상태만 전이함',
        );
      }
    }

    const reservation = await tx.reservation.findUniqueOrThrow({
      where: { id },
      include: { concertZone: { select: { concertId: true } } },
    });

    if (target.to === 'CONFIRMED') {
      await tx.concertZone.update({
        where: { id: reservation.concertZoneId },
        data: { remainQuantity: { decrement: reservation.quantity } },
      });
    }

    return {
      id: reservation.id,
      userId: reservation.userId,
      concertZoneId: reservation.concertZoneId,
      concertId: reservation.concertZone.concertId,
      quantity: reservation.quantity,
    };
  });
}

/**
 * 이미 종료(EXPIRED/CANCELLED)된 예매에 결제 완료가 도착했을 때 paymentKey만 기록한다 (status 유지).
 * "status ≠ DONE AND paymentKey IS NOT NULL" 조건으로 환불 확인 대상을 조회할 수 있다.
 */
export async function recordLatePaymentKey(reservationId: string, paymentKey: string): Promise<void> {
  await prisma.payment.updateMany({ where: { reservationId }, data: { paymentKey } });
}

/** 결제 시간 연장 권한 확보: PENDING이고 아직 연장하지 않았을 때만 extendedAt 기록 */
export async function claimExtension(id: string, at: Date): Promise<boolean> {
  const { count } = await prisma.reservation.updateMany({
    where: { id, status: 'PENDING', extendedAt: null },
    data: { extendedAt: at },
  });
  return count === 1;
}
