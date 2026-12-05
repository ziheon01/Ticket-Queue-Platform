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

  // Lua 스크립트: 재고 확인 + 차감 + lock 설정 원자 처리
  const result = await reservationRepo.preemptStock(
    input.concertZoneId,
    userId,
    input.quantity,
    LOCK_TTL,
    reservation.id,
  );

  if (result === -1) {
    // 재고 부족 → DB 롤백 + admitted 키 삭제 (입장 슬롯 소진)
    await reservationRepo.updateReservationStatus(reservation.id, 'CANCELLED');
    await deleteAdmittedKey(zone.concertId, userId);
    throw new AppError(409, '해당 구역의 재고가 부족합니다');
  }

  if (result === -2) {
    // 이미 선점 중 → DB 롤백 + admitted 키 삭제 (입장 슬롯 소진)
    await reservationRepo.updateReservationStatus(reservation.id, 'CANCELLED');
    await deleteAdmittedKey(zone.concertId, userId);
    throw new AppError(409, '이미 진행 중인 예매가 있습니다');
  }

  // preemptStock 성공 이후 구간: 실패 시 재고 유실 방지를 위해 전체를 try/catch로 감싼다
  try {
    // BullMQ 만료 delayed job 등록 (5분) — 안전망을 위험 구간(결제 레코드 생성)보다 먼저 켠다
    await addReservationExpiryJob({
      reservationId: reservation.id,
      concertZoneId: input.concertZoneId,
      userId,
      concertId: zone.concertId,
      quantity: input.quantity,
    });

    // 결제 레코드 생성
    await reservationRepo.createPayment(reservation.id, totalPrice);

    // admitted 키 삭제 (이중 예매 방지)
    await deleteAdmittedKey(zone.concertId, userId);

    return { reservationId: reservation.id, totalPrice, remainSeconds: LOCK_TTL };
  } catch (err) {
    try {
      await reservationRepo.releaseStock(input.concertZoneId, userId, input.quantity);
      await reservationRepo.updateReservationStatus(reservation.id, 'CANCELLED');
    } catch (releaseErr) {
      logger.error(
        { err: releaseErr, reservationId: reservation.id, concertZoneId: input.concertZoneId, userId },
        '[createReservation] preemptStock 이후 실패 처리 중 releaseStock/상태 롤백 실패 — 재고 유실 가능성',
      );
    }
    throw err;
  }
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
      // Redis lock 해제 (재고는 차감된 상태 유지)
      await reservationRepo.deleteLock(confirmed.concertZoneId, confirmed.userId);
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
    await reservationRepo.releaseStock(reservation.concertZoneId, reservation.userId, reservation.quantity);
  } catch (err) {
    logger.error(
      { err, reservationId: reservation.id, concertZoneId: reservation.concertZoneId },
      `[${caller}] 상태 전이 후 재고 복구 실패 — 재고 유실 가능성`,
    );
  }
}
