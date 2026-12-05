import { AppError } from '../utils/errors';
import { isAdmitted, deleteAdmittedKey } from '../repositories/queue.repository';
import * as reservationRepo from '../repositories/reservation.repository';
import type { CreateReservationInput, TossWebhookBody } from '../dtos/reservation.dto';
import {
  addReservationExpiryJob,
  removeReservationExpiryJob,
  removeReservationExpiryJobs,
} from '../queues/workers/reservation.worker';
import { io } from '../utils/socket';
import logger from '../utils/logger';

const LOCK_TTL = 300; // 5분
const EXTEND_TTL = 300; // 연장 시 5분
const EXTEND_THRESHOLD = 60; // 연장 가능 잔여 시간 기준 (1분 이하)

export async function createReservation(userId: string, input: CreateReservationInput) {
  const zone = await reservationRepo.findZoneById(input.concertZoneId);
  if (!zone) throw new AppError(404, '존재하지 않는 구역입니다');

  const admitted = await isAdmitted(zone.concertId, userId);
  if (!admitted) throw new AppError(403, '입장 권한이 없습니다. 대기열을 통해 입장해주세요');

  const totalPrice = zone.price * input.quantity;

  // DB에 reservation 레코드 먼저 생성 (Lua 스크립트에서 reservationId 필요)
  const reservation = await reservationRepo.createReservation(userId, input, totalPrice);

  return completeReservation({
    reservationId: reservation.id,
    userId,
    concertId: zone.concertId,
    input,
    totalPrice,
  });
}

export interface CompleteReservationParams {
  reservationId: string;
  userId: string;
  concertId: string;
  input: CreateReservationInput;
  totalPrice: number;
}

/**
 * 예매 행(+ 결제 레코드) 생성 이후 단계: Redis 선점 → 만료 job → 상태 재확인 후 응답
 * (createReservation에서 분리 — 생성 도중 끼어든 취소를 테스트에서 결정적으로 재현하기 위함)
 *
 * 생성 도중 취소/실패 webhook이 끼어들어도
 * - 선점 전에 끼어든 취소: 선점 기록(hold)이 없어 재고를 늘리지 않음
 * - 선점 후에 끼어든 취소: hold 기준으로 정확히 1회 복구 (어느 쪽이 먼저 호출하든)
 * - 마지막에 상태를 다시 읽어 PENDING이 아니면 정산 후 409 → 취소된 예매에 201이 나가지 않음
 */
export async function completeReservation(params: CompleteReservationParams) {
  const { reservationId, userId, concertId, input, totalPrice } = params;

  // Lua 스크립트: 재고 확인 + 차감 + lock 설정 + 선점 기록 원자 처리
  const result = await reservationRepo.preemptStock(
    input.concertZoneId,
    userId,
    input.quantity,
    LOCK_TTL,
    reservationId,
  );

  if (result === -1 || result === -2) {
    // 재고 부족 / 이미 선점 중 → 조건부 롤백 (이미 다른 경로로 전이됐으면 그대로 둠) + 입장 슬롯 소진
    await reservationRepo.transitionFromPending(reservationId, { to: 'CANCELLED', paymentStatus: 'CANCELLED' });
    await deleteAdmittedKey(concertId, userId);
    throw new AppError(409, result === -1 ? '해당 구역의 재고가 부족합니다' : '이미 진행 중인 예매가 있습니다');
  }

  // preemptStock 성공 이후 구간: 실패 시 재고 유실 방지를 위해 전체를 try/catch로 감싼다
  try {
    // BullMQ 만료 delayed job 등록 (5분)
    await addReservationExpiryJob({
      reservationId,
      concertZoneId: input.concertZoneId,
      userId,
      concertId,
      quantity: input.quantity,
    });

    // admitted 키 삭제 (이중 예매 방지)
    await deleteAdmittedKey(concertId, userId);
  } catch (err) {
    try {
      // 조건부 롤백: 이긴 경우에만 재고 복구. 졌으면(확정/취소가 먼저) 그 상태에 맞게 정산
      const rolledBack = await reservationRepo.transitionFromPending(reservationId, {
        to: 'CANCELLED',
        paymentStatus: 'CANCELLED',
      });
      if (rolledBack) {
        await reservationRepo.releaseStock(input.concertZoneId, userId, reservationId);
        await removeReservationExpiryJobs(reservationId);
      } else {
        await settleNonPending(reservationId, input.concertZoneId, userId);
      }
    } catch (releaseErr) {
      logger.error(
        { err: releaseErr, reservationId, concertZoneId: input.concertZoneId, userId },
        '[createReservation] preemptStock 이후 실패 처리 중 재고 복구/상태 롤백 실패 — 재고 유실 가능성',
      );
    }
    throw err;
  }

  // 생성 도중 취소·실패 webhook 등으로 이미 다른 상태가 됐는지 마지막에 확인
  const settled = await settleNonPending(reservationId, input.concertZoneId, userId);
  if (settled === 'CANCELLED' || settled === 'EXPIRED') {
    throw new AppError(409, '예매가 처리 도중 취소되었습니다');
  }

  return { reservationId, totalPrice, remainSeconds: LOCK_TTL };
}

/**
 * 예매가 PENDING이 아니면 현재 상태에 맞게 Redis를 정산한다 (hold 기준이라 다른 경로와 중복돼도 1회만 반영)
 * - CANCELLED/EXPIRED: 선점 재고 복구 + 만료 job 제거
 * - CONFIRMED: 재고는 유지하고 선점 기록·lock 정리
 * 반환: 현재 상태
 */
async function settleNonPending(
  reservationId: string,
  zoneId: string,
  userId: string,
): Promise<'PENDING' | 'CONFIRMED' | 'CANCELLED' | 'EXPIRED' | null> {
  const current = await reservationRepo.findReservationById(reservationId);
  if (!current) return null;
  if (current.status === 'CANCELLED' || current.status === 'EXPIRED') {
    await reservationRepo.releaseStock(zoneId, userId, reservationId);
    await removeReservationExpiryJobs(reservationId);
  } else if (current.status === 'CONFIRMED') {
    await reservationRepo.commitStock(zoneId, userId, reservationId);
  }
  return current.status;
}

export async function getMyReservations(userId: string) {
  return reservationRepo.findReservationsByUser(userId);
}

export async function getReservationDetail(reservationId: string, requesterId: string) {
  const reservation = await reservationRepo.findReservationById(reservationId);
  if (!reservation) throw new AppError(404, '예매를 찾을 수 없습니다');
  if (reservation.userId !== requesterId) throw new AppError(403, '접근 권한이 없습니다');
  return reservation;
}

export async function cancelReservation(reservationId: string, requesterId: string) {
  const reservation = await reservationRepo.findReservationById(reservationId);
  if (!reservation) throw new AppError(404, '예매를 찾을 수 없습니다');
  if (reservation.userId !== requesterId) throw new AppError(403, '접근 권한이 없습니다');

  // 상태 변경을 먼저: PENDING일 때만 CANCELLED (동시에 확정/만료되면 null)
  const cancelled = await reservationRepo.transitionFromPending(reservationId, {
    to: 'CANCELLED',
    paymentStatus: 'CANCELLED',
  });
  if (!cancelled) throw new AppError(400, '결제 대기 중인 예매만 취소할 수 있습니다');

  // 전이에 성공한 쪽만 Redis 선점 해제 + 재고 복구
  await releaseStockOrLog(cancelled, 'cancelReservation');

  // BullMQ 만료 job 취소 (원래 + 연장)
  await removeReservationExpiryJobs(reservationId);
}

export async function extendReservation(reservationId: string, requesterId: string) {
  const reservation = await reservationRepo.findReservationById(reservationId);
  if (!reservation) throw new AppError(404, '예매를 찾을 수 없습니다');
  if (reservation.userId !== requesterId) throw new AppError(403, '접근 권한이 없습니다');
  if (reservation.status !== 'PENDING') throw new AppError(400, '결제 대기 중인 예매가 아닙니다');
  if (reservation.extendedAt) throw new AppError(409, '이미 결제 시간을 연장하셨습니다');

  const ttl = await reservationRepo.getLockTtl(reservation.concertZoneId, requesterId);
  if (ttl < 0) throw new AppError(400, '선점이 이미 만료되었습니다');
  if (ttl > EXTEND_THRESHOLD) throw new AppError(400, `결제 시간이 ${ttl}초 남았습니다. 1분 이하일 때만 연장 가능합니다`);

  // 1) 연장 만료 job(_ext)을 먼저 등록 — 이후 어느 단계에서 실패해도 만료 job이 최소 하나는 남는다.
  //    권한 확보에 실패해도 지우지 않는다 (동시 연장에서 진 쪽이 이긴 쪽의 같은 jobId job을 지우는 것 방지)
  await addReservationExpiryJob({
    reservationId: reservation.id,
    concertZoneId: reservation.concertZoneId,
    userId: requesterId,
    concertId: reservation.concertZone.concertId,
    quantity: reservation.quantity,
    jobKind: 'extended',
  });

  // 2) 연장 권한 확보: PENDING & 미연장일 때만 extendedAt 기록 (원래 job의 만료 전이와 상호 배제)
  const claimed = await reservationRepo.claimExtension(reservationId, new Date());
  if (!claimed) {
    const current = await reservationRepo.findReservationById(reservationId);
    if (!current || current.status !== 'PENDING') throw new AppError(400, '결제 대기 중인 예매가 아닙니다');
    throw new AppError(409, '이미 결제 시간을 연장하셨습니다');
  }

  // 3) Redis lock TTL 연장. lock이 이미 없으면 400 (이 예매는 _ext job이 만료시킨다)
  const extended = await reservationRepo.extendLock(reservation.concertZoneId, requesterId, EXTEND_TTL);
  if (!extended) throw new AppError(400, '선점이 이미 만료되었습니다');

  // 4) 원래 만료 job 제거 (남아 있어도 연장된 예매는 만료시키지 못함)
  await removeReservationExpiryJob(reservationId, 'original');

  // WebSocket: 연장된 타이머 전송
  io?.to(`user:${requesterId}`).emit('queue:extended', { remainSeconds: EXTEND_TTL });

  return { remainSeconds: EXTEND_TTL };
}

export async function handleWebhook(body: TossWebhookBody) {
  const reservationId = body.orderId;

  if (body.status === 'DONE') {
    // PENDING일 때만 확정 (예매·결제 상태 + DB 잔량 차감을 한 트랜잭션에서)
    const confirmed = await reservationRepo.transitionFromPending(reservationId, {
      to: 'CONFIRMED',
      paymentKey: body.paymentKey,
      paidAt: new Date(),
    });
    if (confirmed) {
      // 선점 기록·lock 정리 (재고는 차감된 상태 유지). 확정은 이미 커밋됐으므로 실패해도 요청을 실패시키지 않음
      try {
        await reservationRepo.commitStock(confirmed.concertZoneId, confirmed.userId, confirmed.id);
      } catch (err) {
        logger.warn(
          { err, reservationId: confirmed.id, concertZoneId: confirmed.concertZoneId },
          '[handleWebhook] 확정 후 lock·선점 기록 정리 실패 (lock은 TTL로 만료됨)',
        );
      }
      // BullMQ 만료 job 취소 (원래 + 연장)
      await removeReservationExpiryJobs(reservationId);
      return;
    }
    await handleDoneForNonPending(reservationId, body.paymentKey);
    return;
  }

  if (body.status === 'CANCELLED' || body.status === 'FAILED' || body.status === 'EXPIRED') {
    const target =
      body.status === 'EXPIRED'
        ? ({ to: 'EXPIRED', requireNotExtended: false } as const)
        : ({ to: 'CANCELLED', paymentStatus: body.status === 'CANCELLED' ? 'CANCELLED' : 'FAILED' } as const);
    const released = await reservationRepo.transitionFromPending(reservationId, target);
    if (released) {
      // 전이에 성공한 쪽만 재고 복구
      await releaseStockOrLog(released, 'handleWebhook');
      await removeReservationExpiryJobs(reservationId);
      return;
    }
    await ensureReservationExists(reservationId);
  }
}

/**
 * PENDING이 아닌 예매에 DONE이 도착한 경우
 * - CONFIRMED: Toss 재전송 → 정상 멱등 처리 (아무것도 하지 않음)
 * - EXPIRED/CANCELLED: 결제는 됐는데 표가 없는 이상 상태 → 에러 로그 + paymentKey만 기록 (status 유지)
 *   200으로 응답해 Toss 재시도가 반복되지 않게 한다
 */
async function handleDoneForNonPending(reservationId: string, paymentKey: string): Promise<void> {
  const reservation = await reservationRepo.findReservationById(reservationId);
  if (!reservation) throw new AppError(404, '예매를 찾을 수 없습니다');
  if (reservation.status === 'CONFIRMED' || reservation.status === 'PENDING') return;

  logger.error(
    { reservationId, paymentKey, currentStatus: reservation.status },
    '[handleWebhook] 종료된 예매에 결제 완료(DONE) 도착 — 결제됐지만 예매 없음, 환불 확인 필요',
  );
  await reservationRepo.recordLatePaymentKey(reservationId, paymentKey);
}

async function ensureReservationExists(reservationId: string): Promise<void> {
  const reservation = await reservationRepo.findReservationById(reservationId);
  if (!reservation) throw new AppError(404, '예매를 찾을 수 없습니다');
}

/** 상태 전이 커밋 후 Redis 재고 복구. 실패하면 재고 유실 가능성을 기록한다 (DB·Redis는 한 트랜잭션으로 묶을 수 없음) */
async function releaseStockOrLog(
  reservation: reservationRepo.TransitionedReservation,
  caller: string,
): Promise<void> {
  try {
    await reservationRepo.releaseStock(reservation.concertZoneId, reservation.userId, reservation.id);
  } catch (err) {
    logger.error(
      { err, reservationId: reservation.id, concertZoneId: reservation.concertZoneId },
      `[${caller}] 상태 전이 후 재고 복구 실패 — 재고 유실 가능성`,
    );
  }
}
