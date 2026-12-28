/**
 * Правила доставки пачек событий на сервер.
 *
 * Модуль не зависит от 'vscode' — чистые функции для очереди в extension.ts.
 */
import type { AgentSource } from './lineOrigin';
import { L, isEnglish } from './i18n';

/** Не больше событий в пачке (MAX_EVENTS_PER_REQUEST сервера). */
export const MAX_BATCH_EVENTS = 500;
/**
 * Не больше байт в теле пачки. Лимит сервера — 1 МБ; при превышении он отвечает 413 (limitBytes),
 * тогда пачка делится пополам; держим запас.
 */
export const MAX_BATCH_BYTES = 512 * 1024;

/** Пауза перед первым повтором; дальше удваивается. */
export const BACKOFF_BASE_MS = 2_000;
/** Потолок паузы между повторами. */
export const BACKOFF_MAX_MS = 5 * 60_000;
/** Случайный разброс паузы: ±20 %. */
export const BACKOFF_JITTER = 0.2;
/** Потолок ожидания по Retry-After / RateLimit-Reset (защита от абсурдных значений). */
export const RETRY_AFTER_MAX_MS = 60 * 60_000;

/** Максимум поля size (MAX_EVENT_SIZE_CHARS сервера). */
export const MAX_EVENT_SIZE_CHARS = 200_000;
/** Старше этого возраста события сервер отклоняет (MAX_EVENT_AGE_DAYS). */
export const MAX_EVENT_AGE_DAYS = 30;
export const MAX_EVENT_AGE_MS = MAX_EVENT_AGE_DAYS * 24 * 60 * 60_000;
/** Расхождение часов, больше которого показываем предупреждение (окно вперёд у сервера — 10 минут). */
export const CLOCK_SKEW_WARN_MS = 5 * 60_000;

/** ISO 8601 с обязательной зоной: Z или ±hh:mm. */
const ISO_WITH_ZONE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

export function isIsoTimestampWithZone(value: unknown): value is string {
    return typeof value === 'string' && ISO_WITH_ZONE_RE.test(value) && !Number.isNaN(Date.parse(value));
}

/** Размер для отправки: целое число 0…max (по умолчанию MAX_EVENT_SIZE_CHARS или лимит сервера). */
export function clampEventSize(size: unknown, max: number = MAX_EVENT_SIZE_CHARS): number {
    const n = typeof size === 'number' && Number.isFinite(size) ? Math.floor(size) : 0;
    return Math.min(max, Math.max(0, n));
}

/** Верхняя граница числа событий в пачке, даже если сервер разрешает больше (его потолок — 2000). */
export const MAX_BATCH_EVENTS_HARD = 2000;

/**
 * Необязательные лимиты сервера из GET /api/settings, поле limits:
 * { maxEventSizeChars, maxBatchEvents }. Значения вне диапазонов сервера (MAX_EVENT_SIZE_CHARS 1–1 000 000,
 * MAX_EVENTS_PER_REQUEST 1–2000) игнорируются; поля нет (старый сервер) — действуют 200 000 и 500.
 */
export interface ServerLimits {
    maxBatchEvents?: number;
    maxEventSizeChars?: number;
}

export function parseServerLimits(data: unknown): ServerLimits | undefined {
    const raw = (data as { limits?: unknown } | undefined)?.limits;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return undefined;
    }
    const r = raw as Record<string, unknown>;
    const int = (v: unknown, min: number, max: number) =>
        typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : undefined;
    const limits: ServerLimits = {
        maxBatchEvents: int(r.maxBatchEvents, 1, MAX_BATCH_EVENTS_HARD),
        maxEventSizeChars: int(r.maxEventSizeChars, 1, 1_000_000)
    };
    return Object.values(limits).some(v => v !== undefined) ? limits : undefined;
}

/** Итог запроса GET /api/settings. */
export type SettingsOutcome =
    | { kind: 'ok'; data: unknown }
    /** 401 после обновления токена, 403, 404: повторять до следующего входа бессмысленно. */
    | { kind: 'blocked' }
    /** Сеть, 5xx и прочее: попробуем позже. */
    | { kind: 'unavailable' };

/** 400 на конверт из-за числа событий (details: code too_many или путь events). */
export function isTooManyEventsError(data: unknown): boolean {
    const details = (data as { details?: unknown } | undefined)?.details;
    return Array.isArray(details) && details.some(d => {
        const { path, code } = (d ?? {}) as { path?: unknown; code?: unknown };
        return code === 'too_many' || (path === 'events' && (code === 'too_big' || code === 'too_many'));
    });
}

/** Сколько сервер разрешает событиям быть впереди его часов (MAX_CLOCK_SKEW_FUTURE_SECONDS). */
export const FUTURE_ALLOWANCE_MS = 10 * 60_000;
/** Запас к расчётному моменту повторной отправки и минимальная пауза. */
export const DEFER_MARGIN_MS = 30_000;
export const DEFER_MIN_MS = 60_000;
/** Событие, ожидающее дольше этого с постановки в очередь, удаляется (с записью в журнал). */
export const MAX_DEFER_MS = 30 * 24 * 60 * 60_000;

/**
 * Когда (по часам компьютера) отправить снова событие, отклонённое как timestamp_in_future.
 * Сервер примет его, когда его часы дойдут до timestamp − 10 мин. Часы сервера = часы компьютера + skew,
 * skew = serverTime − время компьютера (clockSkewMs: положительное — часы компьютера отстают).
 * Отсюда: notBefore = timestamp − 10 мин − skew (+ запас), но не раньше чем через DEFER_MIN_MS.
 */
export function notBeforeForFutureEvent(timestamp: unknown, skewMs: number | undefined, now: number = Date.now()): number {
    const ts = isIsoTimestampWithZone(timestamp) ? Date.parse(timestamp) : now;
    const at = ts - FUTURE_ALLOWANCE_MS - (skewMs ?? 0) + DEFER_MARGIN_MS;
    return Math.max(now + DEFER_MIN_MS, at);
}

/** Отклонено только из-за времени впереди часов сервера (других причин нет). */
export function isOnlyFutureRejection(issues: unknown): boolean {
    const codes = rejectionIssueCodes(issues);
    return codes.length > 0 && codes.every(c => c === 'timestamp_in_future');
}

/** Отклонено только из-за size больше лимита сервера. */
export function isOnlySizeTooBig(issues: unknown): boolean {
    if (!Array.isArray(issues) || issues.length === 0) {
        return false;
    }
    return issues.every(i => {
        const { path, code } = (i ?? {}) as { path?: unknown; code?: unknown };
        return path === 'size' && code === 'too_big';
    });
}

/** Событие старше 30 дней: сервер отклонит его как timestamp_too_old, отправлять незачем. */
export function isEventTooOld(event: unknown, now: number = Date.now()): boolean {
    const ts = (event as { timestamp?: unknown } | undefined)?.timestamp;
    if (!isIsoTimestampWithZone(ts)) {
        return false;
    }
    return now - Date.parse(ts) > MAX_EVENT_AGE_MS;
}

/** Типы событий, которые принимает любой сервер (набор до объявления возможностей). */
export const LEGACY_EVENT_TYPES = ['MANUAL_TYPE', 'USER_PASTE', 'AI_GENERATED', 'UNKNOWN_BULK'] as const;
/** Записано агентом: считается отдельно от человека. */
export const AGENT_WRITE = 'AGENT_WRITE';
/** Имена агентов для сервера: список закрытый, другое имя он отклонит. */
export const AGENT_WIRE_NAMES: Record<AgentSource, string> = { C: 'claude', D: 'codex', L: 'cline', T: 'copilot', A: 'other' };
/** Все типы, которые знает клиент. Какие из них принимает сервер — из features.eventTypes. */
export const EVENT_TYPES = [...LEGACY_EVENT_TYPES, 'PROGRAMMATIC_EDIT', 'EXTERNAL_CHANGE', 'AGENT_WRITE'] as const;
export type EventType = typeof EVENT_TYPES[number];

/**
 * Возможности сервера из GET /api/settings.
 *  - features.eventTypes: string[] — принимаемые типы событий; поля нет или форма неверная — старый набор;
 *  - contractVersion: целое ≥ 0 (верхний уровень ответа) — клиент хранит, поведение от неё пока не зависит.
 */
export interface ServerFeatures {
    readonly eventTypes: readonly string[];
    /** true — сервер прислал корректный features.eventTypes. */
    readonly declared: boolean;
    readonly contractVersion?: number;
    /** Виды замечаний проверки кода, которые сервер принимает; нет поля — замечания не отправляются. */
    readonly findingRules?: readonly string[];
}

export function parseServerFeatures(data: unknown): ServerFeatures {
    const d = (data && typeof data === 'object' && !Array.isArray(data)) ? data as Record<string, unknown> : {};
    const f = d.features;
    let eventTypes: string[] | undefined;
    let findingRules: string[] | undefined;
    if (f && typeof f === 'object' && !Array.isArray(f)) {
        const rules = (f as Record<string, unknown>).findingRules;
        if (Array.isArray(rules) && rules.length > 0 && rules.every(t => typeof t === 'string')) {
            findingRules = rules as string[];
        }
        const raw = (f as Record<string, unknown>).eventTypes;
        // Пустой список — ошибка сервера, а не «ничего не принимаю»: иначе всё ушло бы типом, которого он не объявлял.
        if (Array.isArray(raw) && raw.length > 0 && raw.every(t => typeof t === 'string')) {
            eventTypes = [...new Set(raw as string[])];
        }
    }
    const cv = d.contractVersion;
    const contractVersion = typeof cv === 'number' && Number.isInteger(cv) && cv >= 0 ? cv : undefined;
    return {
        eventTypes: eventTypes ?? [...LEGACY_EVENT_TYPES], declared: eventTypes !== undefined, contractVersion,
        ...(findingRules ? { findingRules } : {})
    };
}

/** Возможности до первого ответа сервера: старый набор типов. */
export const DEFAULT_SERVER_FEATURES: ServerFeatures = parseServerFeatures(undefined);

/**
 * Тип события для очереди отправки. Локально тип хранится настоящим.
 *  - EXTERNAL_CHANGE на сервер не отправляется никогда (null), даже если сервер его объявил: изменение файла
 *    вне редактора (git pull) — не данные человека;
 *  - AGENT_WRITE (записано агентом) — только серверу, который его объявил, и никогда под видом другого типа;
 *  - объявленный сервером тип уходит как есть;
 *  - прочие необъявленные типы — UNKNOWN_BULK.
 */
export function wireEventType(type: string, features: ServerFeatures): string | null {
    if (type === 'EXTERNAL_CHANGE') {
        return null;
    }
    if (features.eventTypes.includes(type)) {
        return type;
    }
    return type === AGENT_WRITE ? null : 'UNKNOWN_BULK';
}

/**
 * Версия контракта, которую требует клиент: 2 — часовые агрегаты с count и maxSize.
 * Сервер с меньшей версией или без поля contractVersion событий от клиента не получает.
 */
export const REQUIRED_CONTRACT_VERSION = 2;

/**
 * Совместим ли сервер по ответу GET /api/settings:
 *  - 'unknown' — ответа ещё не было (сеть, 5xx, нет входа): отправка ждёт;
 *  - 'incompatible' — ответ есть, а contractVersion нет или он меньше REQUIRED_CONTRACT_VERSION;
 *  - 'ok' — можно отправлять.
 */
export type ContractState = 'ok' | 'incompatible' | 'unknown';

export function contractStateOf(features: ServerFeatures | undefined): ContractState {
    if (!features) {
        return 'unknown';
    }
    return features.contractVersion !== undefined && features.contractVersion >= REQUIRED_CONTRACT_VERSION ? 'ok' : 'incompatible';
}

/** Начало часа UTC в ISO с миллисекундами: так клиент контракта 2 пишет timestamp. */
const HOUR_START_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:00:00\.000Z$/;

export function isHourStartTimestamp(value: unknown): boolean {
    return typeof value === 'string' && HOUR_START_ISO_RE.test(value) && !Number.isNaN(Date.parse(value));
}

/**
 * Привести поля корзины к правилам сервера после ужатия size до лимита:
 * maxSize ≤ size, count ≥ 1 и при size ≥ 1 — count ≤ size.
 */
export function fitBucketFields(event: Record<string, any>): void {
    const size = typeof event.size === 'number' ? event.size : 0;
    if (typeof event.maxSize === 'number' && event.maxSize > size) {
        event.maxSize = size;
    }
    if (typeof event.count === 'number') {
        event.count = Math.max(1, size >= 1 ? Math.min(event.count, size) : event.count);
    }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
    return typeof value === 'string' && UUID_RE.test(value);
}

/**
 * Пауза перед повтором номер attempt (1, 2, 3…): экспонента с разбросом и потолком.
 * attempt=1 → 2 с ±20 %, 2 → 4 с, 3 → 8 с … не больше BACKOFF_MAX_MS.
 */
export function backoffDelayMs(attempt: number, random: () => number = Math.random): number {
    const n = Math.max(1, Math.floor(attempt));
    const exp = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (n - 1));
    const jitter = 1 + (random() * 2 - 1) * BACKOFF_JITTER;
    return Math.min(BACKOFF_MAX_MS, Math.max(1, Math.round(exp * jitter)));
}

interface HeaderSource {
    get(name: string): string | null;
}

/**
 * Сколько ждать по ответу сервера: Retry-After (секунды или HTTP-дата),
 * затем RateLimit-Reset (секунды, его шлёт лимитер на 429), затем retryAfterSeconds в теле.
 * undefined — сервер срок не указал.
 */
export function parseRetryAfterMs(headers: HeaderSource, body?: unknown, now: number = Date.now()): number | undefined {
    const clamp = (ms: number) => Math.min(RETRY_AFTER_MAX_MS, Math.max(1_000, Math.round(ms)));

    const retryAfter = headers.get('retry-after')?.trim();
    if (retryAfter) {
        if (/^\d+(\.\d+)?$/.test(retryAfter)) {
            return clamp(Number(retryAfter) * 1000);
        }
        const date = Date.parse(retryAfter);
        if (!Number.isNaN(date)) {
            return clamp(date - now);
        }
    }

    const reset = headers.get('ratelimit-reset')?.trim();
    if (reset && /^\d+(\.\d+)?$/.test(reset)) {
        return clamp(Number(reset) * 1000);
    }

    const fromBody = (body as { retryAfterSeconds?: unknown } | undefined)?.retryAfterSeconds;
    if (typeof fromBody === 'number' && Number.isFinite(fromBody) && fromBody >= 0) {
        return clamp(fromBody * 1000);
    }
    return undefined;
}

/**
 * Таймаут запроса входа. Сервер может намеренно отвечать с задержкой ~2 с
 * (LOGIN_GLOBAL_DELAY_MS) и рекомендует таймаут не меньше 10 с.
 */
export const LOGIN_TIMEOUT_MS = 20_000;

/** «45 с», «15 мин», «1 ч 5 мин» — время ожидания для сообщения пользователю. */
export function formatWait(ms: number): string {
    const totalSeconds = Math.max(1, Math.ceil(ms / 1000));
    if (totalSeconds < 60) {
        return L(`${totalSeconds} с`, `${totalSeconds} s`);
    }
    const minutes = Math.ceil(totalSeconds / 60);
    if (minutes < 60) {
        return L(`${minutes} мин`, `${minutes} min`);
    }
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    return rest > 0 ? L(`${hours} ч ${rest} мин`, `${hours} h ${rest} min`) : L(`${hours} ч`, `${hours} h`);
}

/** Машиночитаемый КОД ошибки из тела ответа (поле error, если это код, а не текст). */
export function errorCodeOf(data: unknown): string | undefined {
    const error = (data as { error?: unknown } | undefined)?.error;
    return typeof error === 'string' && /^[A-Z][A-Z0-9_]+$/.test(error) ? error : undefined;
}

/** Текст для человека из тела ошибки (поле message). Поле error — это код, его пользователю не показываем. */
export function humanMessageOf(data: unknown): string | undefined {
    const message = (data as { message?: unknown } | undefined)?.message;
    return typeof message === 'string' && message.trim() ? message.trim() : undefined;
}

/** Подробности 400 VALIDATION_FAILED: «path: message» через «; ». */
export function describeDetails(data: unknown): string | undefined {
    const details = (data as { details?: unknown } | undefined)?.details;
    if (!Array.isArray(details)) {
        return undefined;
    }
    const parts = details.flatMap(d => {
        if (!d || typeof d !== 'object') { return []; }
        const { path, message, code } = d as Record<string, unknown>;
        const text = typeof message === 'string' ? message : typeof code === 'string' ? code : '';
        const where = typeof path === 'string' && path ? path : '';
        return where || text ? [where && text ? `${where}: ${text}` : where || text] : [];
    });
    return parts.length > 0 ? parts.slice(0, 5).join('; ') : undefined;
}

/**
 * Сообщение об отказе во входе, только для не-2xx ответа.
 *  - 401 ACCOUNT_LOCKED + Retry-After: учётная запись заблокирована, это НЕ «неверный пароль»;
 *  - 429 (RATE_LIMITED или ответ лимитера): слишком много попыток;
 *  - 401 INVALID_CREDENTIALS: неверный логин или пароль.
 * Автоматических повторов (и refresh) для входа нет: ответ показывается пользователю.
 */
export function describeLoginFailure(status: number, data: unknown, headers: HeaderSource, now: number = Date.now()): string {
    const code = errorCodeOf(data);
    const waitMs = parseRetryAfterMs(headers, data, now);
    const wait = waitMs !== undefined ? L(`Повторите попытку через ${formatWait(waitMs)}.`, `Try again in ${formatWait(waitMs)}.`) : L('Повторите попытку позже.', 'Try again later.');

    if (code === 'ACCOUNT_LOCKED') {
        return L(`Вход временно заблокирован после нескольких неудачных попыток. ${wait}`, `Sign-in is temporarily blocked after several failed attempts. ${wait}`);
    }
    if (status === 429 || code === 'RATE_LIMITED') {
        const base = serverMessage(humanMessageOf(data)) ?? L('Слишком много попыток входа.', 'Too many sign-in attempts.');
        return `${base.replace(/\s*$/, '')}${/[.!?]$/.test(base) ? '' : '.'} ${wait}`;
    }
    if (code === 'INVALID_CREDENTIALS') {
        return L('Неверный логин или пароль.', 'Wrong login or password.');
    }
    if (code === 'ACCOUNT_DISABLED') {
        // 403 при верном пароле: учётную запись отключил администратор. Повтор входа не поможет.
        // Текст берём из message.
        const base = serverMessage(humanMessageOf(data)) ?? L('Учётная запись отключена администратором компании', 'The account has been disabled by the company administrator');
        return L(`${base.replace(/[.!]+$/, '')}. Вход невозможен, обратитесь к администратору компании.`, `${base.replace(/[.!]+$/, '')}. You cannot sign in, contact your company administrator.`);
    }
    const d = (data && typeof data === 'object' ? data : {}) as { error?: unknown; message?: unknown };
    const fromServer = serverMessage(code ? d.message : (d.error || d.message));
    if (fromServer) { return fromServer; }
    if (isEnglish() && code === 'LICENSE_EXPIRED') { return 'The company license has expired. Contact your company administrator.'; }
    return L(`Статус ответа: ${status}`, `Response status: ${status}${code ? ` (${plainServerText(code)})` : ''}`);
}

/**
 * Коды 401 на /api/auth/refresh, которыми сервер ЯВНО сообщает, что сессия недействительна.
 * Только они завершают вход на клиенте.
 */
export const REFRESH_INVALID_CODES: readonly string[] = ['TOKEN_INVALID', 'SESSION_REVOKED', 'TOKEN_EXPIRED'];

/**
 * Быстрые повторы refresh тем же токеном при сетевой ошибке или таймауте.
 * Все попытки укладываются в окно терпимости сервера (REFRESH_REUSE_GRACE_SECONDS = 30 с):
 * таймаут попытки короче обычного, новая попытка не начинается позже REFRESH_RETRY_BUDGET_MS
 * от первой. Повтор в окне не отзывает цепочку на сервере (нет ложного session.reuse_detected).
 */
export const REFRESH_ATTEMPT_TIMEOUT_MS = 6_000;
export const REFRESH_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000, 10_000];
export const REFRESH_RETRY_BUDGET_MS = 25_000;

export type RefreshVerdict =
    | { kind: 'ok'; token: string; refreshToken?: string }
    /** Сервер явно сказал: сессия недействительна (401 + JSON + код из REFRESH_INVALID_CODES). */
    | { kind: 'invalid'; code: string }
    /** 403 LICENSE_EXPIRED от сервера (JSON): токены сохраняются, отправка на паузе. */
    | { kind: 'license'; code: string; message?: string }
    /** Всё остальное (прокси, HTML, 2xx без токена, 5xx, 429, прочие 4xx): повтор с паузой. */
    | { kind: 'temporary'; status: number };

/**
 * Разбор ответа POST /api/auth/refresh. json — тело разобралось как JSON
 * (у страницы прокси это не так). Токены можно стирать только при kind === 'invalid'.
 */
export function classifyRefreshResponse(status: number, json: boolean, data: unknown): RefreshVerdict {
    const code = json ? errorCodeOf(data) : undefined;
    if (status >= 200 && status < 300) {
        const d = (json && data && typeof data === 'object' ? data : {}) as { token?: unknown; accessToken?: unknown; refreshToken?: unknown };
        const token = typeof d.token === 'string' && d.token ? d.token : typeof d.accessToken === 'string' && d.accessToken ? d.accessToken : undefined;
        if (!token) {
            return { kind: 'temporary', status };
        }
        return { kind: 'ok', token, refreshToken: typeof d.refreshToken === 'string' && d.refreshToken ? d.refreshToken : undefined };
    }
    if (status === 401 && code && REFRESH_INVALID_CODES.includes(code)) {
        return { kind: 'invalid', code };
    }
    if (status === 403 && code === 'LICENSE_EXPIRED') {
        return { kind: 'license', code, message: serverMessage(humanMessageOf(data)) };
    }
    return { kind: 'temporary', status };
}

/**
 * 401 на /api/events считается окончательным отказом, только если это JSON-ответ сервера
 * с кодом недействительной сессии. 401 от прокси (HTML) — временный сбой, токены не трогаем.
 */
export function isExplicitAuthFailure(status: number, json: boolean, data: unknown): boolean {
    if (status !== 401 || !json) {
        return false;
    }
    const code = errorCodeOf(data);
    return code !== undefined && ['TOKEN_INVALID', 'SESSION_REVOKED', 'UNAUTHENTICATED', 'TOKEN_EXPIRED'].includes(code);
}

/** Локальная проверка события по контракту сервера. Пустой массив — событие корректно. */
export function validateEvent(event: unknown, limits?: ServerLimits): string[] {
    const issues: string[] = [];
    if (!event || typeof event !== 'object' || Array.isArray(event)) {
        return [L('событие не является объектом', 'the event is not an object')];
    }
    const e = event as Record<string, unknown>;
    const maxPath = 512;
    const maxSize = limits?.maxEventSizeChars ?? MAX_EVENT_SIZE_CHARS;
    if (!isUuid(e.eventId)) {
        issues.push(L('eventId: ожидается UUID', 'eventId: expected a UUID'));
    }
    if (typeof e.filePath !== 'string' || e.filePath.length < 1 || e.filePath.length > maxPath) {
        issues.push(L(`filePath: строка длиной 1…${maxPath}`, `filePath: a string of length 1…${maxPath}`));
    }
    if (!EVENT_TYPES.includes(e.eventType as typeof EVENT_TYPES[number])) {
        issues.push(L('eventType: неизвестный тип', 'eventType: unknown type'));
    }
    if (e.agent !== undefined && !Object.values(AGENT_WIRE_NAMES).includes(e.agent as string)) {
        issues.push(L('agent: неизвестное имя', 'agent: unknown name'));
    }
    if (typeof e.size !== 'number' || !Number.isInteger(e.size) || e.size < 0 || e.size > maxSize) {
        issues.push(L(`size: целое 0…${maxSize}`, `size: integer 0…${maxSize}`));
    }
    if (!isIsoTimestampWithZone(e.timestamp)) {
        issues.push(L('timestamp: ожидается ISO 8601 с зоной (Z или ±hh:mm)', 'timestamp: expected ISO 8601 with a zone (Z or ±hh:mm)'));
    }
    // Контракт 2: необязательные поля часовой корзины.
    const size = typeof e.size === 'number' ? e.size : 0;
    if (e.count !== undefined && (typeof e.count !== 'number' || !Number.isInteger(e.count) || e.count < 1 || (size >= 1 && e.count > size))) {
        issues.push(L('count: целое ≥ 1, при size ≥ 1 не больше size', 'count: integer ≥ 1, not greater than size when size ≥ 1'));
    }
    if (e.maxSize !== undefined && (typeof e.maxSize !== 'number' || !Number.isInteger(e.maxSize) || e.maxSize < 0 || e.maxSize > size)) {
        issues.push(L('maxSize: целое 0…size', 'maxSize: integer 0…size'));
    }
    return issues;
}

/** Размер тела { "events": [...] } в байтах UTF-8. */
export function batchBytes(events: readonly unknown[]): number {
    return Buffer.byteLength(JSON.stringify({ events }), 'utf-8');
}

/**
 * Берёт из начала очереди пачку не больше maxEvents событий и maxBytes байт.
 * Хотя бы одно событие берётся всегда, чтобы очередь не встала.
 */
export function takeBatch<T>(items: readonly T[], eventOf: (item: T) => unknown, maxEvents = MAX_BATCH_EVENTS, maxBytes = MAX_BATCH_BYTES): T[] {
    const limit = Math.max(1, Math.min(maxEvents, MAX_BATCH_EVENTS_HARD));
    const envelope = Buffer.byteLength('{"events":[]}', 'utf-8');
    const batch: T[] = [];
    let bytes = envelope;
    for (const item of items) {
        if (batch.length >= limit) {
            break;
        }
        const size = Buffer.byteLength(JSON.stringify(eventOf(item)), 'utf-8') + (batch.length > 0 ? 1 : 0);
        if (batch.length > 0 && bytes + size > maxBytes) {
            break;
        }
        batch.push(item);
        bytes += size;
    }
    return batch;
}

export interface Rejection {
    index: number;
    eventId: string | null;
    reason: string;
    issues?: unknown;
}

/** Коды причин отклонения события в rejections[].issues[].code, которые мы описываем отдельно. */
export function rejectionIssueCodes(issues: unknown): string[] {
    if (!Array.isArray(issues)) {
        return [];
    }
    return issues.flatMap(i => {
        const code = (i as { code?: unknown } | undefined)?.code;
        return typeof code === 'string' ? [code] : [];
    });
}

/** Что не так с полем, которое сервер отклонил как invalid_format. */
const BAD_FORMAT_TEXT: ReadonlyMap<unknown, string> = new Map([
    ['timestamp', L('время события не в формате ISO 8601 с зоной', 'the event time is not in ISO 8601 format with a zone')],
    ['filePath', L('в пути к файлу есть перенос строки, табуляция или другой служебный символ, переименуйте файл или папку', 'the file path contains a line break, tab or another control character; rename the file or folder')],
]);

/** Тексты по полям с кодом invalid_format; незнакомое поле — общая формулировка. */
function badFormatReasons(issues: unknown): string[] {
    const list = Array.isArray(issues) ? issues as ({ code?: unknown; path?: unknown } | undefined)[] : [];
    const texts = list
        .filter(i => i?.code === 'invalid_format')
        .map(i => BAD_FORMAT_TEXT.get(i?.path) ?? L('поле события в неверном формате', 'an event field has the wrong format'));
    return [...new Set(texts)];
}

/** Понятная строка для журнала доставки об отклонённом событии (undefined — особых пояснений нет). */
export function describeRejection(reason: string, issues: unknown): string | undefined {
    const codes = rejectionIssueCodes(issues);
    if (codes.includes('timestamp_too_old')) {
        return L(`Событие отклонено: время события старше ${MAX_EVENT_AGE_DAYS} дней (timestamp_too_old).`, `Event rejected: the event time is older than ${MAX_EVENT_AGE_DAYS} days (timestamp_too_old).`);
    }
    if (codes.includes('timestamp_in_future')) {
        return L('Событие отклонено: время события впереди часов сервера больше чем на 10 минут (timestamp_in_future). Проверьте часы компьютера.', 'Event rejected: the event time is more than 10 minutes ahead of the server clock (timestamp_in_future). Check your computer clock.');
    }
    const badFormat = badFormatReasons(issues);
    if (badFormat.length > 0) {
        return L(`Событие отклонено: ${badFormat.join('; ')} (invalid_format).`, `Event rejected: ${badFormat.join('; ')} (invalid_format).`);
    }
    return reason === 'VALIDATION_FAILED' ? L('Событие отклонено сервером: ошибка проверки полей.', 'The server rejected the event: field validation failed.') : undefined;
}

/**
 * Расхождение часов компьютера и сервера: serverTime из ответа минус локальное время.
 * Положительное — часы компьютера отстают. undefined — serverTime нет или не разбирается.
 * Время запроса не вычитаем: погрешность в секунды, порог — минуты.
 */
export function clockSkewMs(data: unknown, now: number = Date.now()): number | undefined {
    const st = (data as { serverTime?: unknown } | undefined)?.serverTime;
    if (!isIsoTimestampWithZone(st)) {
        return undefined;
    }
    return Date.parse(st) - now;
}

/** Текст предупреждения о часах, если расхождение больше CLOCK_SKEW_WARN_MS, иначе undefined. */
export function clockSkewWarning(skewMs: number | undefined): string | undefined {
    if (skewMs === undefined || Math.abs(skewMs) <= CLOCK_SKEW_WARN_MS) {
        return undefined;
    }
    const direction = skewMs > 0 ? L('отстают', 'behind') : L('спешат', 'ahead of');
    return L(`DirgelTrue: часы компьютера ${direction} от серверных больше чем на ${Math.round(Math.abs(skewMs) / 60_000)} мин, события могут отклоняться. Проверьте дату и время в системе.`, `DirgelTrue: your computer clock is ${direction} the server clock by more than ${Math.round(Math.abs(skewMs) / 60_000)} min, events may be rejected. Check the system date and time.`);
}

export interface IngestResult {
    accepted: number;
    duplicates: number;
    rejected: number;
    rejections: Rejection[];
    /** accepted + duplicates + rejected совпадает с размером пачки. */
    consistent: boolean;
}

/** Разбор тела ответа 200/201. Некорректные поля приводятся к безопасным значениям. */
export function parseIngestResult(data: unknown, batchLength: number): IngestResult {
    const d = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
    const num = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : 0);
    const rejections: Rejection[] = [];
    if (Array.isArray(d.rejections)) {
        for (const r of d.rejections) {
            if (!r || typeof r !== 'object') {
                continue;
            }
            const rr = r as Record<string, unknown>;
            if (typeof rr.index !== 'number' || !Number.isInteger(rr.index) || rr.index < 0 || rr.index >= batchLength) {
                continue;
            }
            rejections.push({
                index: rr.index,
                eventId: typeof rr.eventId === 'string' ? rr.eventId : null,
                reason: typeof rr.reason === 'string' ? rr.reason : 'UNKNOWN',
                issues: rr.issues
            });
        }
    }
    const accepted = num(d.accepted);
    const duplicates = num(d.duplicates);
    const rejected = Math.max(num(d.rejected), rejections.length);
    return {
        accepted,
        duplicates,
        rejected,
        rejections,
        consistent: accepted + duplicates + rejected === batchLength
    };
}

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

/**
 * Ответ на POST /api/events считается успехом (пачку можно удалить) только если это
 * 200/201 и тело — JSON с целыми счётчиками accepted, duplicates, rejected.
 * Страница-заглушка прокси (200 + HTML), 202/204 без тела и прочие 2xx — не успех: пачка остаётся.
 */
export function isProtocolIngestBody(status: number, data: unknown): boolean {
    if (status !== 200 && status !== 201) {
        return false;
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
        return false;
    }
    const d = data as Record<string, unknown>;
    return isCount(d.accepted) && isCount(d.duplicates) && isCount(d.rejected);
}

/**
 * Что делать с ответом /api/events, кроме 2xx, 401 и 403.
 *  - 'quarantine-candidate': 400, 422 — ошибка формата; после проверки и повторной попытки — карантин;
 *  - 'too-large': 413 — делить пачку, одиночное событие — карантин;
 *  - 'not-found': 404 — отправка приостанавливается;
 *  - 'incompatible': 415 — клиент и сервер не понимают друг друга: приостановить до нового входа
 *    или смены адреса, не повторять и не отправлять в карантин;
 *  - 'retry': всё остальное (408, 409, 425, 429, 407 прокси, 5xx …) — повтор с нарастающей паузой,
 *    пачка остаётся в очереди.
 */
export type FailureAction = 'quarantine-candidate' | 'too-large' | 'not-found' | 'incompatible' | 'retry';

export function failureActionFor(status: number): FailureAction {
    if (status === 400 || status === 422) { return 'quarantine-candidate'; }
    if (status === 413) { return 'too-large'; }
    if (status === 404) { return 'not-found'; }
    if (status === 415) { return 'incompatible'; }
    return 'retry';
}

export function serverMessage(value: unknown): string | undefined {
    // Сервер отвечает по-русски: в английском расширении вместо такого текста берётся своё.
    const text = plainServerText(value);
    return text && isEnglish() && /[а-яё]/i.test(text) ? undefined : text;
}

/**
 * Текст с сервера для уведомления: без управляющих символов и переводов строк, без
 * markdown-ссылок (квадратные скобки заменяются круглыми), не длиннее 300 символов.
 */
export function plainServerText(value: unknown): string | undefined {
    if (typeof value !== 'string') {
        return undefined;
    }
    const text = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\[/g, '(').replace(/\]/g, ')').replace(/\s+/g, ' ').trim();
    if (!text) {
        return undefined;
    }
    return text.length > 300 ? `${text.slice(0, 299)}…` : text;
}
