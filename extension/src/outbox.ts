/**
 * Открытые часовые корзины для отправки на сервер (контракт 2).
 *
 * Корзина — ключ владелец × сервер × файл × тип (как уйдёт на сервер) × час, поля: size (сумма), count (число
 * событий), maxSize (крупнейшее событие), eventId (UUID, создаётся один раз вместе с корзиной), notBefore
 * (конец часа + случайная задержка 0–15 мин, выбирается при создании).
 *
 * Пока час не закрыт, корзина живёт только здесь: в памяти и в снимке окна outbox.<pid>.<session>.json
 * (атомарная замена не чаще раза в persistMs). В журнал очереди (queue.*.jsonl) открытые корзины не пишутся:
 * построчный журнал выдавал бы ритм работы. Когда час закрыт, вызывающий переносит корзину в очередь, сохраняет
 * очередь на диск и только потом удаляет корзину отсюда (remove). Если процесс упал между этими шагами, корзина
 * вернётся из снимка с тем же eventId: в очереди она схлопнется по eventId, а сервер ответит duplicates.
 *
 * Закрытый час не меняется: событие, пришедшее в час, корзина которого уже ушла (часы перевели назад),
 * попадает в новую корзину с новым eventId — сервер её сложит. Корзина больше maxSize символов делится на
 * части, у каждой свой eventId и count ≥ 1.
 *
 * Записанное агентом (AGENT_WRITE) копится в отдельных корзинах: в ключе есть ещё и имя агента.
 *
 * Файлы окон, процесса которых нет (или та же pid, но другая сессия), подхватываются при запуске (adoptOrphans).
 *
 * Модуль не зависит от 'vscode'.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { HOUR_MS, hourStartOf, writeFileAtomicSync } from './hourlyStore';
import { isProcessAlive } from './multiWindow';
import { L } from './i18n';

/** Случайная задержка отправки после конца часа: 0…15 мин. */
export const SEND_JITTER_MS = 15 * 60_000;
export const OUTBOX_PERSIST_MS = 2000;

const OUTBOX_FILE_RE = /^outbox\.(\d+)\.([A-Za-z0-9-]+)\.json$/;
const HOUR_START_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:00:00\.000Z$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function outboxFileName(pid: number, session: string): string {
    return `outbox.${pid}.${session}.json`;
}

export interface OutboxBucket {
    owner: string;
    server: string;
    filePath: string;
    /** Тип, как он уйдёт на сервер (после wireEventType). */
    eventType: string;
    /** Только у AGENT_WRITE: имя агента, как его знает сервер. */
    agent?: string;
    hourStart: string;
    eventId: string;
    size: number;
    count: number;
    maxSize: number;
    /** Не отправлять раньше (мс): конец часа + случайная задержка. */
    notBefore: number;
}

export interface OutboxInput {
    owner: string;
    server: string;
    filePath: string;
    eventType: string;
    agent?: string;
    size: number;
    /** Час события, если не текущий. */
    hourStart?: string;
}

/** Событие для POST /api/events (контракт 2). При size ≥ 1 count не больше size (правило сервера). */
export function bucketToWireEvent(b: OutboxBucket): Record<string, unknown> {
    const count = b.size >= 1 ? Math.max(1, Math.min(b.count, b.size)) : Math.max(1, b.count);
    return {
        eventId: b.eventId,
        filePath: b.filePath,
        eventType: b.eventType,
        ...(b.agent !== undefined ? { agent: b.agent } : {}),
        size: b.size,
        count,
        maxSize: Math.min(b.maxSize, b.size),
        timestamp: b.hourStart
    };
}

const isNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

function isBucket(x: unknown): x is OutboxBucket {
    const b = x as Record<string, unknown> | null;
    return !!b && typeof b === 'object'
        && typeof b.owner === 'string' && b.owner.length > 0
        && typeof b.server === 'string' && b.server.length > 0
        && typeof b.filePath === 'string' && b.filePath.length > 0
        && typeof b.eventType === 'string' && b.eventType.length > 0
        && (b.agent === undefined || typeof b.agent === 'string')
        && typeof b.hourStart === 'string' && HOUR_START_RE.test(b.hourStart)
        && typeof b.eventId === 'string' && UUID_RE.test(b.eventId)
        && isNonNegInt(b.size) && isNonNegInt(b.count) && b.count >= 1 && isNonNegInt(b.maxSize)
        && typeof b.notBefore === 'number' && Number.isFinite(b.notBefore);
}

const clean = (b: OutboxBucket): OutboxBucket => ({
    owner: b.owner, server: b.server, filePath: b.filePath, eventType: b.eventType, hourStart: b.hourStart,
    eventId: b.eventId, size: b.size, count: b.count, maxSize: b.maxSize, notBefore: b.notBefore,
    ...(b.agent !== undefined ? { agent: b.agent } : {})
});

/** Корзины из текста снимка; некорректные записи пропускаются. */
export function parseOutboxFile(text: string): OutboxBucket[] {
    try {
        const data = JSON.parse(text) as { buckets?: unknown };
        return Array.isArray(data?.buckets) ? data.buckets.filter(isBucket).map(clean) : [];
    } catch {
        return [];
    }
}

export interface OutboxOptions {
    now?: () => number;
    random?: () => number;
    persistMs?: number;
    isAlive?: (pid: number) => boolean;
}

export class HourlyOutbox {
    public readonly file: string;
    private buckets: OutboxBucket[] = [];
    private dirty = false;
    private timer: NodeJS.Timeout | undefined;
    private disposed = false;
    private readonly now: () => number;
    private readonly random: () => number;
    private readonly persistMs: number;
    private readonly isAlive: (pid: number) => boolean;

    constructor(private readonly dir: string, private readonly me: { pid: number; session: string }, opts: OutboxOptions = {}) {
        this.file = path.join(dir, outboxFileName(me.pid, me.session));
        this.now = opts.now ?? Date.now;
        this.random = opts.random ?? Math.random;
        this.persistMs = opts.persistMs ?? OUTBOX_PERSIST_MS;
        this.isAlive = opts.isAlive ?? isProcessAlive;
    }

    public get size(): number {
        return this.buckets.length;
    }

    /** Учесть одно событие в корзине текущего часа. maxSize — лимит size сервера. Возвращает eventId корзины. */
    public add(input: OutboxInput, maxSize: number): string {
        const limit = Math.max(1, Math.floor(maxSize));
        const raw = typeof input.size === 'number' && Number.isFinite(input.size) ? Math.floor(input.size) : 0;
        const size = Math.min(limit, Math.max(0, raw));
        const hourStart = input.hourStart ?? hourStartOf(this.now());
        let cur: OutboxBucket | undefined;
        for (let i = this.buckets.length - 1; i >= 0; i--) {
            const b = this.buckets[i]!;
            if (b.hourStart === hourStart && b.owner === input.owner && b.server === input.server
                && b.filePath === input.filePath && b.eventType === input.eventType && b.agent === input.agent) {
                cur = b;
                break;
            }
        }
        if (!cur || cur.size + size > limit) {
            const hourEnd = Date.parse(hourStart) + HOUR_MS;
            cur = {
                owner: input.owner, server: input.server, filePath: input.filePath, eventType: input.eventType,
                hourStart, eventId: crypto.randomUUID(), size: 0, count: 0, maxSize: 0,
                notBefore: hourEnd + Math.floor(Math.min(0.999999, Math.max(0, this.random())) * SEND_JITTER_MS),
                ...(input.agent !== undefined ? { agent: input.agent } : {})
            };
            this.buckets.push(cur);
        }
        cur.size += size;
        cur.count += 1;
        cur.maxSize = Math.max(cur.maxSize, size);
        this.markDirty();
        return cur.eventId;
    }

    /**
     * Оставить в корзине только события этих размеров (остальные оказались правками агента). Возвращает час корзины;
     * undefined — корзина уже ушла в очередь, и менять её поздно.
     */
    public keepOnly(eventId: string, sizes: readonly number[]): string | undefined {
        const b = this.buckets.find(x => x.eventId === eventId);
        if (!b) { return undefined; }
        b.size = sizes.reduce((sum, s) => sum + s, 0);
        b.count = sizes.length;
        b.maxSize = sizes.reduce((max, s) => Math.max(max, s), 0);
        if (sizes.length === 0) { this.buckets = this.buckets.filter(x => x !== b); }
        this.markDirty();
        return b.hourStart;
    }

    /** Корзины закрытых часов (час кончился по часам компьютера). Из outbox не удаляются — см. remove. */
    public closed(): OutboxBucket[] {
        const current = hourStartOf(this.now());
        return this.buckets.filter(b => b.hourStart < current).map(clean);
    }

    /** Все корзины (копии), в том числе текущего часа. */
    public all(): OutboxBucket[] {
        return this.buckets.map(clean);
    }

    /** Убрать корзины (уже перенесённые в очередь) и сразу записать снимок. */
    public remove(eventIds: Iterable<string>): void {
        const ids = new Set(eventIds);
        const before = this.buckets.length;
        this.buckets = this.buckets.filter(b => !ids.has(b.eventId));
        if (this.buckets.length !== before) {
            this.dirty = true;
            this.flushSync();
        }
    }

    /** Удалить корзины по условию (выход, смена владельца или сервера). */
    public drop(predicate: (b: OutboxBucket) => boolean): void {
        const before = this.buckets.length;
        this.buckets = this.buckets.filter(b => !predicate(b));
        if (this.buckets.length !== before) {
            this.dirty = true;
            this.flushSync();
        }
    }

    public clear(): void {
        this.drop(() => true);
    }

    /** Записать снимок окна, если есть изменения. Пустой снимок — файл удаляется. */
    public flushSync(): void {
        this.cancelTimer();
        if (!this.dirty) {
            return;
        }
        this.dirty = false;
        try {
            if (this.buckets.length === 0) {
                fs.rmSync(this.file, { force: true });
                return;
            }
            writeFileAtomicSync(this.file, `${JSON.stringify({ window: `${this.me.pid}.${this.me.session}`, buckets: this.buckets })}\n`);
        } catch (err) {
            this.dirty = true;
            console.error(L('[DirgelTrue] Ошибка записи корзин отправки:', '[DirgelTrue] Failed to write the send buckets:'), err);
        }
    }

    /**
     * Корзины файлов закрытых окон (процесса нет или та же pid, но другая сессия). Файлы не удаляются:
     * вызывающий удаляет их через removeFiles после того, как корзины сохранены в очереди.
     * reused — файлы, номер процесса которых уже занят другой программой (multiWindow.filesOfReusedPids).
     */
    public adoptOrphans(reused: ReadonlySet<string> = new Set()): { buckets: OutboxBucket[]; files: string[] } {
        let names: string[] = [];
        try {
            names = fs.readdirSync(this.dir);
        } catch {
            return { buckets: [], files: [] };
        }
        const buckets: OutboxBucket[] = [];
        const files: string[] = [];
        const own = path.basename(this.file);
        for (const name of names) {
            const m = OUTBOX_FILE_RE.exec(name);
            if (!m || name === own) {
                continue;
            }
            const pid = Number(m[1]);
            const alive = pid === this.me.pid ? m[2] === this.me.session : !reused.has(name) && this.isAlive(pid);
            if (alive) {
                continue;
            }
            const file = path.join(this.dir, name);
            try {
                buckets.push(...parseOutboxFile(fs.readFileSync(file, 'utf-8')));
                files.push(file);
            } catch {
                // файл занят или исчез — подхватим в следующий раз
            }
        }
        return { buckets, files };
    }

    public removeFiles(files: readonly string[]): void {
        for (const f of files) {
            try { fs.rmSync(f, { force: true }); } catch { /* удалится при следующем запуске */ }
        }
    }

    public dispose(): void {
        this.flushSync();
        this.disposed = true;
        this.cancelTimer();
    }

    private markDirty(): void {
        this.dirty = true;
        if (!this.timer && !this.disposed) {
            this.timer = setTimeout(() => {
                this.timer = undefined;
                this.flushSync();
            }, this.persistMs);
        }
    }

    private cancelTimer(): void {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = undefined;
        }
    }
}
