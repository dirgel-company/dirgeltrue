/**
 * Разбор адреса сервера из настройки dirgeltrue.serverUrl.
 *
 *  - пустое значение — режим «только локально» (kind: 'none');
 *  - адрес без схемы получает https:// (раньше подставлялся http://);
 *  - http:// разрешён только для localhost, 127.0.0.1 и ::1 (локальный сервер разработки);
 *    для остальных хостов — kind: 'insecure': логин, пароль и токены ушли бы открытым текстом;
 *  - другие схемы (ftp:, javascript: …) и неразбираемые адреса — kind: 'invalid'.
 *
 * Модуль не зависит от 'vscode'.
 */

export type ServerUrlResult =
    | { kind: 'none' }
    | { kind: 'ok'; url: string }
    | { kind: 'insecure'; url: string; host: string }
    | { kind: 'invalid'; raw: string };

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

export function isLoopbackHost(hostname: string): boolean {
    return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

export function normalizeServerUrl(raw: unknown): ServerUrlResult {
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (!value) {
        return { kind: 'none' };
    }

    // Схема есть, только если строка начинается с «<схема>://» — иначе «localhost:3000»
    // разобралось бы как схема «localhost:».
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`;

    let parsed: URL;
    try {
        parsed = new URL(withScheme);
    } catch {
        return { kind: 'invalid', raw: value };
    }

    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        return { kind: 'invalid', raw: value };
    }
    if (!parsed.hostname) {
        return { kind: 'invalid', raw: value };
    }

    // Без query/hash; путь сохраняется (сервер может стоять за прокси под префиксом).
    const url = `${parsed.protocol}//${parsed.host}${parsed.pathname}`.replace(/\/+$/, '');

    if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
        return { kind: 'insecure', url, host: parsed.hostname };
    }
    return { kind: 'ok', url };
}
