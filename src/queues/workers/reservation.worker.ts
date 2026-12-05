import { Queue, Worker } from 'bullmq';
import { releaseStock, transitionFromPending } from '../../repositories/reservation.repository';
import { admitNextUser } from '../../services/queue.service';
import { io } from '../../utils/socket';
import logger from '../../utils/logger';

const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6380';
const url = new URL(redisUrl);

const connection = {
  host: url.hostname,
  port: Number(url.port) || 6379,
  ...(url.password && { password: url.password }),
};

export const QUEUE_RESERVATION_EXPIRY = 'reservation-expiry';

export const expiryQueue = new Queue(QUEUE_RESERVATION_EXPIRY, { connection });

/** original: 예매 생성 시 등록한 job / extended: 결제 시간 연장 시 등록한 job */
export type ExpiryJobKind = 'original' | 'extended';

export interface ReservationExpiryPayload {
  reservationId: string;
  concertZoneId: string;
  userId: string;
  concertId: string;
  quantity: number;
  /** 없으면 original (필드 추가 전에 등록된 job 호환) */
  jobKind?: ExpiryJobKind;
}

/** BullMQ job ID에는 ':' 사용 불가 → '_' 구분자 */
export function expiryJobId(reservationId: string, kind: ExpiryJobKind): string {
  return kind === 'extended' ? `expiry_${reservationId}_ext` : `expiry_${reservationId}`;
}

export async function addReservationExpiryJob(payload: ReservationExpiryPayload): Promise<void> {
  const kind = payload.jobKind ?? 'original';
  await expiryQueue.add('expire', payload, {
    jobId: expiryJobId(payload.reservationId, kind),
    delay: 300_000, // 5분
    removeOnComplete: 5,
    removeOnFail: 5,
  });
}

/**
 * 만료 job 제거 (best-effort): 실패해도 예외를 던지지 않고 warn만 남긴다.
 * - job이 active(Worker가 처리 중)이면 BullMQ remove()가 예외를 던진다.
 *   이미 커밋한 상태 전이 요청을 job 정리 실패 때문에 500으로 만들지 않기 위함.
 * - 남은 job은 실행돼도 조건부 전이라 no-op이다.
 */
export async function removeReservationExpiryJob(
  reservationId: string,
  kind: ExpiryJobKind = 'original',
): Promise<void> {
  const jobId = expiryJobId(reservationId, kind);
  try {
    const job = await expiryQueue.getJob(jobId);
    if (job) await job.remove();
  } catch (err) {
    logger.warn({ err, jobId, reservationId }, '[removeReservationExpiryJob] 만료 job 제거 실패 (무시하고 진행)');
  }
}

/** 원래 job과 연장 job을 모두 제거 */
export async function removeReservationExpiryJobs(reservationId: string): Promise<void> {
  await removeReservationExpiryJob(reservationId, 'original');
  await removeReservationExpiryJob(reservationId, 'extended');
}

/** 결제 타이머 만료 처리 (Worker에서 분리 — 테스트에서 직접 호출 가능) */
export async function expireReservation(payload: ReservationExpiryPayload): Promise<void> {
  const kind = payload.jobKind ?? 'original';

  // PENDING일 때만 EXPIRED로 전이 (원래 job은 연장되지 않은 예매만 — 연장된 예매는 _ext job이 만료시킴)
  const reservation = await transitionFromPending(payload.reservationId, {
    to: 'EXPIRED',
    requireNotExtended: kind === 'original',
  });
  if (!reservation) return; // 이미 확정/취소/만료됐거나, 연장된 예매 → 아무것도 하지 않음

  // 전이에 성공한 쪽만 재고 복구 (payload가 아니라 DB 값 사용)
  try {
    await releaseStock(reservation.concertZoneId, reservation.userId, reservation.quantity);
  } catch (err) {
    logger.error(
      { err, reservationId: reservation.id, concertZoneId: reservation.concertZoneId },
      '[expireReservation] EXPIRED 전이 후 재고 복구 실패 — 재고 유실 가능성',
    );
  }

  // 남은 다른 만료 job 제거 (자기 자신은 Worker가 처리 중이라 제거하지 않음)
  await removeReservationExpiryJob(reservation.id, kind === 'original' ? 'extended' : 'original');

  // 다음 대기자 입장 처리
  await admitNextUser(reservation.concertId);

  // WebSocket: 만료 알림
  io?.to(`user:${reservation.userId}`).emit('queue:expired');
}

export function startReservationExpiryWorker(): Worker {
  const worker = new Worker(
    QUEUE_RESERVATION_EXPIRY,
    async (job) => {
      await expireReservation(job.data as ReservationExpiryPayload);
    },
    { connection },
  );

  worker.on('failed', (job, err) => {
    logger.error({ err, jobId: job?.id }, '[ReservationExpiryWorker] job 실패');
  });

  return worker;
}
