/**
 * Безопасность: middleware для защиты HTTP-заголовков и CSP.
 */

import crypto from 'crypto';
import type { Request, Response, NextFunction } from 'express';

/**
 * Content-Security-Policy: разрешаем только свои скрипты и стили.
 * Без inline-скриптов (кроме nonce).
 * Чужих адресов нет: шрифты лежат в public/fonts, посетители не обращаются к Google.
 */
const CSP_VALUE = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'"
].join('; ');

/**
 * Security headers middleware.
 * Устанавливает заголовки, рекомендованные OWASP.
 */
export function securityHeaders(req: Request, res: Response, next: NextFunction): void {
  // CSP
  res.setHeader('Content-Security-Policy', CSP_VALUE);

  // Запрещаем MIME-sniffing
  res.setHeader('X-Content-Type-Options', 'nosniff');

  // Защита от clickjacking
  res.setHeader('X-Frame-Options', 'DENY');

  // Включаем XSS-фильтр в браузерах (устаревший, но дополнительный слой)
  res.setHeader('X-XSS-Protection', '1; mode=block');

  // Referrer-Policy: не передаём URL с секретами
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');

  // Permissions-Policy: отключаем ненужные API
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');

  // Cross-Origin-* защита
  res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');

  // Cache-Control для API (не кешировать)
  if (req.originalUrl.startsWith('/api/')) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  }

  next();
}

/**
 * Пароль, сгенерированный сервером: криптостойкий ГСЧ
 * (crypto.randomInt), в пароле всегда есть строчная и заглавная буква, цифра
 * и спецсимвол — он проходит validatePasswordStrength.
 */
export function generatePassword(length = 12): string {
  const lower = 'abcdefghijklmnopqrstuvwxyz';
  const upper = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const digits = '0123456789';
  const special = '!@#$%';
  const all = lower + upper + digits + special;
  const pick = (set: string): string => set.charAt(crypto.randomInt(set.length));
  const chars = [pick(lower), pick(upper), pick(digits), pick(special)];
  while (chars.length < Math.max(length, 8)) {
    chars.push(pick(all));
  }
  // Перемешивание Фишера — Йетса тем же ГСЧ: обязательные классы не стоят на фиксированных местах.
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j] as string, chars[i] as string];
  }
  return chars.join('');
}

/**
 * Проверяет сложность пароля.
 * Возвращает null, если пароль корректен, или строку с описанием ошибки.
 */
export function validatePasswordStrength(password: string): string | null {
  if (password.length < 8) {
    return 'Пароль должен содержать минимум 8 символов';
  }
  if (password.length > 128) {
    return 'Пароль не должен превышать 128 символов';
  }

  let hasUpper = false;
  let hasLower = false;
  let hasDigit = false;
  let hasSpecial = false;

  for (const char of password) {
    if (char >= 'A' && char <= 'Z') hasUpper = true;
    else if (char >= 'a' && char <= 'z') hasLower = true;
    else if (char >= '0' && char <= '9') hasDigit = true;
    else hasSpecial = true;
  }

  const missing: string[] = [];
  if (!hasUpper) missing.push('заглавную букву');
  if (!hasLower) missing.push('строчную букву');
  if (!hasDigit) missing.push('цифру');
  if (!hasSpecial) missing.push('специальный символ');

  if (missing.length > 0) {
    return `Пароль должен содержать хотя бы одну ${missing.join(', ')}`;
  }

  // Проверка на распространённые пароли
  const commonPasswords = [
    'password', 'password1', 'password123',
    '12345678', '123456789', '1234567890',
    'qwerty123', 'qwerty1', 'admin123',
    'letmein', 'welcome', 'monkey',
    'dragon', 'master', 'abc123'
  ];

  if (commonPasswords.includes(password.toLowerCase())) {
    return 'Этот пароль слишком распространённый. Выберите другой.';
  }

  return null;
}