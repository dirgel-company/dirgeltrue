/**
 * Запасная защита: вырезает секреты, если в записи для сервера окажется текст.
 * Сейчас текста там нет: содержимое файлов расширение не отправляет.
 *
 * Принципы:
 *  - секреты (API-ключи, токены, пароли, SSH-ключи, приватные данные) заменяются
 *    на плейсхолдер [REDACTED] ДО того, как данные покинут редактор;
 *  - маскируются только поля text и content (пути файлов обрабатывает paths.ts);
 *  - регулярные выражения покрывают распространённые форматы секретов;
 *  - функция идемпотентна: повторное применение не ломает уже замаскированный текст.
 */

/** Плейсхолдер, которым заменяются секреты. */
export const REDACTED = '[REDACTED]';

/**
 * Регулярные выражения для вырезания секретов.
 * Каждое правило: { name, pattern } — name для диагностики, pattern для замены.
 */
interface MaskRule {
  readonly name: string;
  readonly pattern: RegExp;
}

const MASK_RULES: readonly MaskRule[] = [
  // API-ключи: sk-..., pk-..., xoxb-... (Slack), AIza... (Google), AKIA... (AWS)
  {
    name: 'api-key',
    pattern: /\b(?:sk|pk|rk|ak|AIza|AKIA|ASIA|xox[baprs]|ghp_|gho_|github_pat_|glpat-|xoxb-)[A-Za-z0-9_\-]{8,}\b/g
  },
  // JWT / Bearer токены
  {
    name: 'jwt',
    pattern: /\beyJ[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+\b/g
  },
  // Пароли в формате key=value или key: value
  {
    name: 'password',
    pattern: /\b(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret)\s*[=:]\s*["']?[^\s"',;]+/gi
  },
  // SSH-ключи (приватные)
  {
    name: 'ssh-private-key',
    pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/g
  },
  // AWS Access Key ID (20 символов, начинается с AKIA/ASIA)
  {
    name: 'aws-access-key',
    pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g
  },
  // AWS Secret Access Key (40 символов base64)
  {
    name: 'aws-secret-key',
    pattern: /\b(?:aws_secret_access_key|AWS_SECRET_ACCESS_KEY)\s*[=:]\s*["']?[A-Za-z0-9/+=]{40}["']?/g
  },
  // GitHub / GitLab токены
  {
    name: 'github-token',
    pattern: /\b(?:ghp_|gho_|ghu_|ghs_|ghr_|github_pat_)[A-Za-z0-9_]{20,}\b/g
  },
  // Общие длинные hex/base64 строки (вероятные секреты)
  {
    name: 'long-secret',
    pattern: /\b[0-9a-fA-F]{32,}\b/g
  },
  // Строки вида "Bearer <token>"
  {
    name: 'bearer-token',
    pattern: /\bBearer\s+[A-Za-z0-9_\-\.]{20,}\b/g
  }
];

/**
 * Маскирует секреты в тексте.
 * @param text Исходный текст (содержимое изменения или путь к файлу).
 * @returns Текст с заменёнными секретами.
 */
export function maskSecrets(text: string): string {
  if (!text) {
    return text;
  }

  let result = text;
  for (const rule of MASK_RULES) {
    result = result.replace(rule.pattern, REDACTED);
  }
  return result;
}

/**
 * Маскирует секреты в объекте события перед отправкой.
 * Применяется к полям text и content, если они есть; сейчас расширение их не передаёт.
 *
 * filePath сюда НЕ передаётся на маскирование — регулярные выражения для секретов
 * портили обычные пути (node_modules\@types\… → types\…, skeletonLoader.tsx → [REDACTED].tsx).
 * Приватность пути обеспечивает toReportedPath() из paths.ts (путь относительно рабочей папки).
 */
export function maskEventPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const masked: Record<string, unknown> = { ...payload };

  if (typeof masked.text === 'string') {
    masked.text = maskSecrets(masked.text);
  }
  if (typeof masked.content === 'string') {
    masked.content = maskSecrets(masked.content);
  }

  return masked;
}

/**
 * Проверяет, содержит ли текст потенциальный секрет (для диагностики).
 * Используется в тестах и при отладке.
 */
export function containsSecret(text: string): boolean {
  // Шаблоны с флагом /g хранят lastIndex между вызовами .test(), и повторная
  // проверка той же строки давала false. Для проверки используем копию без флага g.
  return MASK_RULES.some((rule) => new RegExp(rule.pattern.source, rule.pattern.flags.replace('g', '')).test(text));
}