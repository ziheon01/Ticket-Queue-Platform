import { Worker } from 'bullmq';
import logger from '../../utils/logger';
import { tickConcertStatus } from '../../services/concert.service';
import { CONCERT_STATUS_QUEUE } from '../concertStatus.queue';

const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6380';
const url = new URL(redisUrl);

const connection = {
  host: url.hostname,
  port: Number(url.port) || 6379,
  ...(url.password && { password: url.password }),
};

export function startConcertStatusWorker(): Worker {
  const worker = new Worker(
    CONCERT_STATUS_QUEUE,
    async () => {
      const count = await tickConcertStatus();
      if (count > 0) {
        logger.info({ count }, '[ConcertStatusWorker] 공연을 ON_SALE로 전환');
      }
    },
    { connection },
  );

  worker.on('failed', (job, err) => {
    logger.error({ err, jobId: job?.id }, '[ConcertStatusWorker] job 실패');
  });

  return worker;
}
