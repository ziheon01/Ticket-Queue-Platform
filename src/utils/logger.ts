import pino from 'pino';

// 인증 정보는 로그에 남기지 않는다 (pino-http 요청 로그의 헤더 포함). 값은 "[Redacted]"로 치환된다.
const redact = ['req.headers.authorization', 'req.headers.cookie'];

const logger = pino(
  process.env.NODE_ENV === 'production'
    ? { level: 'info', redact }
    : {
        level: 'debug',
        redact,
        transport: {
          target: 'pino-pretty',
          options: { colorize: true, translateTime: 'SYS:HH:MM:ss', ignore: 'pid,hostname' },
        },
      },
);

export default logger;
