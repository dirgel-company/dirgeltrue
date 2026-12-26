/**
 * Без https сервер принимает только запросы с этого же компьютера: по обычному http
 * пароль и токены видны каждому в той же сети.
 *
 * Сам сервер говорит по http, шифрует веб-сервер перед ним (nginx). Поэтому https
 * подтверждает X-Forwarded-Proto, и только от адреса из TRUST_PROXY.
 */
import type { Request, RequestHandler } from 'express';
import { isLoopbackHost } from '../config';
import { HttpsRequiredError, HTTPS_REQUIRED_MESSAGE } from './errors';
import type { Logger } from './logger';

/** Любой из этих заголовков значит, что запрос пришёл через прокси, а не от программы на этом компьютере. */
const FORWARDING_HEADERS = ['x-forwarded-for', 'x-forwarded-proto', 'x-forwarded-host', 'x-real-ip', 'forwarded', 'via'];

/** Проверки живости без секретов: их вызывают Docker и балансировщики внутри сети. */
const OPEN_PATHS = new Set(['/api/health', '/health']);

const PAGE = `<!DOCTYPE html>
<html lang="ru"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Нужен https — DirgelTrue</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0d14;color:#e7e9ee;font:16px/1.6 sans-serif}main{max-width:34rem;padding:2rem}p{color:#a9b0c0}</style>
</head><body><main><h1>Нужен https</h1>
<p>${HTTPS_REQUIRED_MESSAGE}</p>
<p>Откройте тот же адрес, но начните его с https://. Если он уже такой или не открывается, обратитесь к администратору сервера: причина записана в журнале сервера, настройка описана в README, раздел «TRUST_PROXY».</p>
<p lang="en">This server accepts network connections over https only.</p>
</main></body></html>`;

type TrustFn = (address: string, hop: number) => boolean;

/** Запрос к самому компьютеру: localhost, 127.x или [::1]. Домен значит, что впереди стоит прокси. */
function isLocalHostHeader(host: string | undefined): boolean {
  try {
    const { hostname } = new URL(`http://${host ?? ''}`);
    return hostname === 'localhost' || isLoopbackHost(hostname.replace(/^\[|\]$/g, ''));
  } catch {
    return false;
  }
}

/** Что доверенный прокси передал в X-Forwarded-Proto; undefined — прокси не доверенный или заголовка нет. */
function trustedProto(req: Request): string | undefined {
  const peer = req.socket.remoteAddress ?? '';
  const proto = req.headers['x-forwarded-proto'];
  return peer && (req.app.get('trust proxy fn') as TrustFn)(peer, 0) && proto !== undefined ? String(proto) : undefined;
}

/**
 * Запрос пришёл по https. req.secure из Express не подходит: он смотрит только на первое значение
 * и различает регистр, поэтому расходился бы с тем, что пропускает requireHttps.
 */
export function isHttps(req: Request): boolean {
  // В цепочке прокси шифрован должен быть каждый участок: клиент мог дописать https первым.
  return trustedProto(req)?.split(',').every((value) => value.trim().toLowerCase() === 'https') ?? false;
}

/** Почему запрос отклонён (для журнала), или null, если он принят. */
function refusalReason(req: Request): string | null {
  const peer = req.socket.remoteAddress ?? '';
  if (trustedProto(req) !== undefined) {
    return isHttps(req) ? null : 'прокси из TRUST_PROXY передал X-Forwarded-Proto не https';
  }
  const viaProxy = FORWARDING_HEADERS.some((name) => req.headers[name] !== undefined);
  if (isLoopbackHost(peer.replace(/^::ffff:/i, '')) && !viaProxy && isLocalHostHeader(req.headers.host)) {
    return null;
  }
  return viaProxy
    ? 'запрос пришёл через прокси, но его адреса нет в TRUST_PROXY или он не передал X-Forwarded-Proto: https'
    : 'запрос пришёл из сети без https, через прокси без X-Forwarded-Proto или на этом компьютере не по адресу localhost';
}

export function requireHttps(logger: Logger): RequestHandler {
  // Каждая причина пишется один раз за запуск: запросы из сети не должны раздувать журнал.
  const logged = new Set<string>();
  return (req, res, next) => {
    const read = req.method === 'GET' || req.method === 'HEAD';
    const reason = read && OPEN_PATHS.has(req.path) ? null : refusalReason(req);
    if (reason === null) {
      return next();
    }
    if (!logged.has(reason)) {
      logged.add(reason);
      logger.warn(`HTTPS_REQUIRED: ${reason}. Настройка — README, раздел «TRUST_PROXY»`);
    }
    // Заголовка Upgrade нет намеренно: через nginx с HTTP/2 он ломает ответ в некоторых браузерах.
    if (read && !/^\/api(\/|$)/i.test(req.path)) {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(426).type('html').send(PAGE);
    }
    return next(new HttpsRequiredError());
  };
}
