/**
 * Локальный журнал — часовые агрегаты без отдельных событий.
 *
 * Запись: { workspaceId, filePath, hourStart, type, events, size, maxSize }
 *  - hourStart — начало часа UTC (ISO); меток точнее часа, текста кода и eventId в журнале нет;
 *  - events — число событий за час, size — сумма длин, maxSize — крупнейшее событие за час
 *    (для экспорта отчёта). У старых записей maxSize нет: читается как null («неизвестно»),
 *    и сумма с такой записью тоже неизвестна.
 *
 * Файлы в globalStorage:
 *  - hours.<pid>.<session>.jsonl — файл окна: снимок итогов этого окна (заголовок {window, gen} и записи).
 *    Пишет только своё окно, атомарной заменой (временный файл + rename) не чаще раза в persistMs.
 *    Снимок, а не лента дельт: порядок строк не выдаёт ритм работы внутри часа;
 *  - hours.jsonl — общий файл: заголовок {merged:[…]} и суммы по ключу файл × час × тип.
 *    Меняется только под межпроцессной блокировкой hours.lock (multiWindow.withFileLock).
 *
 * Обслуживание (при запуске и на каждой смене часа, значит и не реже раза в сутки), под блокировкой:
 *  1. закрытые часы своего окна переносятся в общий файл, файл окна переписывается без них;
 *  2. файлы закрытых окон (процесса нет или та же pid, но другая сессия) вливаются и удаляются;
 *  3. записи старше RETENTION_DAYS удаляются.
 * Идемпотентность: в заголовке общего файла — метки {window, gen, before}: «записи файла окна поколения
 * gen с hourStart < before уже влиты» (before = null — весь файл). Если процесс умер между записью общего
 * файла и переписыванием файла окна, при вливании файла окна уже учтённые записи пропускаются.
 * Метки, файлов которых больше нет (или поколение сменилось), удаляются при следующем обслуживании.
 *
 * Модуль не зависит от 'vscode'.
 */
import * as fs from 'fs';
import * as path from 'path';
import { parseJsonl } from './bufferedLog';
import { isProcessAlive, LockOptions, withFileLock } from './multiWindow';
import { L } from './i18n';

export const HOUR_MS = 60 * 60 * 1000;
export const RETENTION_DAYS = 90;
export const RETENTION_MS = RETENTION_DAYS * 24 * HOUR_MS;
export const SHARED_HOURS_NAME = 'hours.jsonl';
export const HOURS_LOCK_NAME = 'hours.lock';
/** Как часто файл окна переписывается при изменениях (столько данных максимум теряется при аварии). */
export const HOURS_PERSIST_MS = 2000;

const WINDOW_FILE_RE = /^hours\.(\d+)\.([A-Za-z0-9-]+)\.jsonl$/;
const HOUR_START_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:00:00\.000Z$/;

export interface HourRecord {
    workspaceId: string;
    filePath: string;
    hourStart: string;
    type: string;
    events: number;
    size: number;
    /** Крупнейшее событие за час; null — неизвестно (старая запись). */
    maxSize: number | null;
}

/** Начало часа UTC в ISO. */
export function hourStartOf(ms: number): string {
    return new Date(Math.floor(ms / HOUR_MS) * HOUR_MS).toISOString();
}

export function hoursWindowFileName(pid: number, session: string): string {
    return `hours.${pid}.${session}.jsonl`;
}

function isNonNegInt(v: unknown): v is number {
    return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

/** Строгая проверка записи: hourStart — ровно начало часа UTC. */
export function isHourRecord(x: unknown): x is HourRecord {
    const r = x as Record<string, unknown> | null;
    return !!r && typeof r === 'object'
        && typeof r.workspaceId === 'string'
        && typeof r.filePath === 'string' && r.filePath.length > 0
        && typeof r.hourStart === 'string' && HOUR_START_RE.test(r.hourStart)
        && typeof r.type === 'string' && r.type.length > 0
        && isNonNegInt(r.events) && r.events > 0
        && isNonNegInt(r.size)
        && (r.maxSize === undefined || r.maxSize === null || (isNonNegInt(r.maxSize) && r.maxSize <= r.size));
}

const keyOf = (r: HourRecord) => JSON.stringify([r.workspaceId, r.filePath, r.hourStart, r.type]);

/** Только поля записи — посторонние ключи из файла не переносятся. Нет maxSize — null. */
const clean = (r: HourRecord): HourRecord => ({
    workspaceId: r.workspaceId, filePath: r.filePath, hourStart: r.hourStart, type: r.type, events: r.events, size: r.size,
    maxSize: typeof r.maxSize === 'number' ? r.maxSize : null
});

function mergeInto(map: Map<string, HourRecord>, r: HourRecord): void {
    const k = keyOf(r);
    const cur = map.get(k);
    if (cur) {
        cur.events += r.events;
        cur.size += r.size;
        cur.maxSize = cur.maxSize === null || r.maxSize === null || r.maxSize === undefined ? null : Math.max(cur.maxSize, r.maxSize);
    } else {
        map.set(k, clean(r));
    }
}

interface MergeMarker {
    window: string;
    gen: number;
    /** Влиты записи с hourStart < before; null — все записи файла. */
    before: string | null;
}

export interface ParsedHoursFile {
    window?: { window: string; gen: number };
    merged: MergeMarker[];
    records: HourRecord[];
}

/** Разбор файла журнала (общего или окна): заголовок и корректные записи; остальное пропускается. */
export function parseHoursFile(text: string): ParsedHoursFile {
    const out: ParsedHoursFile = { merged: [], records: [] };
    for (const rec of parseJsonl(text).records) {
        if (isHourRecord(rec)) {
            out.records.push(clean(rec));
        } else if (rec && Array.isArray(rec.merged)) {
            out.merged = rec.merged.filter((m: any) => m && typeof m.window === 'string' && isNonNegInt(m.gen)
                && (m.before === null || (typeof m.before === 'string' && HOUR_START_RE.test(m.before))))
                .map((m: any) => ({ window: m.window, gen: m.gen, before: m.before }));
        } else if (rec && typeof rec.window === 'string' && isNonNegInt(rec.gen)) {
            out.window = { window: rec.window, gen: rec.gen };
        }
    }
    return out;
}

/** Записи файла окна, ещё не влитые в общий файл (по меткам). */
function unmergedRecords(parsed: ParsedHoursFile, merged: readonly MergeMarker[]): HourRecord[] {
    const w = parsed.window;
    const marker = w ? merged.find(m => m.window === w.window && m.gen === w.gen) : undefined;
    if (!marker) {
        return parsed.records;
    }
    return marker.before === null ? [] : parsed.records.filter(r => r.hourStart >= marker.before!);
}

// ---------------------------------------------------------------- атомарная запись

export interface FsOps {
    writeFile(file: string, data: string): Promise<void>;
    rename(from: string, to: string): Promise<void>;
    writeFileSync(file: string, data: string): void;
    renameSync(from: string, to: string): void;
}

export const REAL_FS_OPS: FsOps = {
    writeFile: (file, data) => fs.promises.writeFile(file, data, 'utf-8'),
    rename: (from, to) => fs.promises.rename(from, to),
    writeFileSync: (file, data) => fs.writeFileSync(file, data, 'utf-8'),
    renameSync: (from, to) => fs.renameSync(from, to)
};

/** Паузы между повторами rename. */
export const RENAME_RETRY_DELAYS_MS = [20, 50, 100, 200];

/**
 * Временный отказ rename на Windows: файл назначения открыт антивирусом, индексатором, другим окном
 * VS Code (EPERM, EACCES, EBUSY). Повторяем; не помогло — запасной вариант.
 */
export function isTransientRenameError(err: unknown): boolean {
    const code = (err as { code?: unknown } | undefined)?.code;
    return code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
}

/**
 * Заменить содержимое файла: временный файл + rename, при временном отказе rename — повтор с паузой,
 * при постоянном — запасная запись прямо в файл (не атомарно: при аварии посреди записи оборванная
 * строка при чтении пропускается). Возвращает, каким способом записано.
 */
export async function writeFileAtomic(file: string, content: string, ops: FsOps = REAL_FS_OPS,
    delays: readonly number[] = RENAME_RETRY_DELAYS_MS): Promise<'renamed' | 'fallback'> {
    const tmp = `${file}.${process.pid}.tmp`;
    await ops.writeFile(tmp, content);
    for (let attempt = 0; ; attempt++) {
        try {
            await ops.rename(tmp, file);
            return 'renamed';
        } catch (err) {
            if (!isTransientRenameError(err) || attempt >= delays.length) {
                break;
            }
            await new Promise(resolve => setTimeout(resolve, delays[attempt]));
        }
    }
    await ops.writeFile(file, content);
    await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
    return 'fallback';
}

/** Синхронный вариант для закрытия VS Code: повторы без паузы, затем запасная запись. */
export function writeFileAtomicSync(file: string, content: string, ops: FsOps = REAL_FS_OPS, attempts = 3): 'renamed' | 'fallback' {
    const tmp = `${file}.${process.pid}.tmp`;
    ops.writeFileSync(tmp, content);
    for (let i = 0; i < attempts; i++) {
        try {
            ops.renameSync(tmp, file);
            return 'renamed';
        } catch (err) {
            if (!isTransientRenameError(err)) {
                break;
            }
        }
    }
    ops.writeFileSync(file, content);
    try { fs.rmSync(tmp, { force: true }); } catch { /* не удалось — удалится позже */ }
    return 'fallback';
}

// ---------------------------------------------------------------- чтение всего журнала

async function readText(file: string): Promise<string | undefined> {
    try {
        return await fs.promises.readFile(file, 'utf-8');
    } catch {
        return undefined;
    }
}

/**
 * Все записи журнала (общий файл + файлы окон, без уже влитых), сложенные по ключу.
 * Читает без блокировки — для отчётов и сценария связи с коммитами (там та же логика).
 */
export async function readAllHourRecords(dir: string): Promise<HourRecord[]> {
    const shared = parseHoursFile((await readText(path.join(dir, SHARED_HOURS_NAME))) ?? '');
    const map = new Map<string, HourRecord>();
    for (const r of shared.records) { mergeInto(map, r); }
    let names: string[] = [];
    try { names = await fs.promises.readdir(dir); } catch { /* каталога нет */ }
    for (const name of names) {
        if (!WINDOW_FILE_RE.test(name)) { continue; }
        const text = await readText(path.join(dir, name));
        if (text === undefined) { continue; }
        for (const r of unmergedRecords(parseHoursFile(text), shared.merged)) { mergeInto(map, r); }
    }
    return [...map.values()];
}

/** Синхронный вариант readAllHourRecords (тесты, отчёты). */
export function readAllHourRecordsSync(dir: string): HourRecord[] {
    const read = (file: string) => { try { return fs.readFileSync(file, 'utf-8'); } catch { return undefined; } };
    const shared = parseHoursFile(read(path.join(dir, SHARED_HOURS_NAME)) ?? '');
    const map = new Map<string, HourRecord>();
    for (const r of shared.records) { mergeInto(map, r); }
    let names: string[] = [];
    try { names = fs.readdirSync(dir); } catch { /* каталога нет */ }
    for (const name of names) {
        if (!WINDOW_FILE_RE.test(name)) { continue; }
        const text = read(path.join(dir, name));
        if (text === undefined) { continue; }
        for (const r of unmergedRecords(parseHoursFile(text), shared.merged)) { mergeInto(map, r); }
    }
    return [...map.values()];
}

// ---------------------------------------------------------------- журнал окна

export interface HourlyStoreIdentity {
    pid: number;
    session: string;
}

export interface HourlyStoreOptions {
    now?: () => number;
    persistMs?: number;
    isAlive?: (pid: number) => boolean;
    lock?: LockOptions;
    fsOps?: FsOps;
    retryDelaysMs?: readonly number[];
    /** После обслуживания: граница срока хранения (мс) — например, чтобы обрезать агрегаты в памяти. */
    onMaintained?: (cutoffMs: number) => void;
}

export interface HourInput {
    workspaceId: string;
    filePath: string;
    type: string;
    size: number;
}

export class HourlyStore {
    public readonly ownFile: string;
    public readonly sharedFile: string;
    private readonly lockFile: string;
    private readonly windowId: string;
    private readonly now: () => number;
    private readonly persistMs: number;
    private readonly isAlive: (pid: number) => boolean;
    private readonly ops: FsOps;
    private readonly delays: readonly number[];
    /** Итоги окна, ещё не перенесённые в общий файл. */
    private readonly own = new Map<string, HourRecord>();
    private gen = 0;
    private dirty = false;
    private loaded = false;
    private persistTimer: NodeJS.Timeout | undefined;
    private hourTimer: NodeJS.Timeout | undefined;
    private chain: Promise<unknown> = Promise.resolve();
    private disposed = false;

    constructor(private readonly dir: string, private readonly me: HourlyStoreIdentity, private readonly opts: HourlyStoreOptions = {}) {
        this.windowId = `${me.pid}.${me.session}`;
        this.ownFile = path.join(dir, hoursWindowFileName(me.pid, me.session));
        this.sharedFile = path.join(dir, SHARED_HOURS_NAME);
        this.lockFile = path.join(dir, HOURS_LOCK_NAME);
        this.now = opts.now ?? Date.now;
        this.persistMs = opts.persistMs ?? HOURS_PERSIST_MS;
        this.isAlive = opts.isAlive ?? isProcessAlive;
        this.ops = opts.fsOps ?? REAL_FS_OPS;
        this.delays = opts.retryDelaysMs ?? RENAME_RETRY_DELAYS_MS;
    }

    /** Учесть одно событие в текущем часе. */
    public add(input: HourInput): void {
        const size = typeof input.size === 'number' && Number.isFinite(input.size) ? Math.max(0, Math.floor(input.size)) : 0;
        mergeInto(this.own, {
            workspaceId: input.workspaceId, filePath: input.filePath, hourStart: hourStartOf(this.now()),
            type: input.type, events: 1, size, maxSize: size
        });
        this.dirty = true;
        if (!this.persistTimer && !this.disposed) {
            this.persistTimer = setTimeout(() => {
                this.persistTimer = undefined;
                void this.flush();
            }, this.persistMs);
        }
    }

    /**
     * Запуск: обслуживание и чтение записей на диске (общий файл и файлы других окон) под блокировкой.
     * Свои записи этого запуска не возвращаются — вызывающий учитывает их сам при add().
     */
    public load(): Promise<HourRecord[]> {
        return this.enqueue(async () => {
            const read = async () => {
                await this.maintainLocked();
                return this.readOthers();
            };
            const result = await withFileLock(this.lockFile, read, () => undefined, this.lockOptions());
            this.loaded = true;
            return result ?? this.readOthers();
        }, [] as HourRecord[]);
    }

    /** Таймер обслуживания: на каждой смене часа (перенос закрытых часов, срок хранения). */
    public start(): void {
        if (this.hourTimer || this.disposed) {
            return;
        }
        const now = this.now();
        const next = Math.floor(now / HOUR_MS) * HOUR_MS + HOUR_MS;
        // Небольшой запас после начала часа: часы окон расходятся на доли секунды.
        const delay = Math.max(1000, next - now + 5000);
        this.hourTimer = setTimeout(() => {
            this.hourTimer = undefined;
            void this.maintain().finally(() => this.start());
        }, delay);
    }

    /** Обслуживание под блокировкой (если блокировку не дали — в следующий раз). */
    public maintain(): Promise<void> {
        return this.enqueue(async () => {
            await withFileLock(this.lockFile, () => this.maintainLocked(), () => undefined, this.lockOptions());
        }, undefined);
    }

    /** Переписать файл окна, если есть изменения. */
    public flush(): Promise<void> {
        this.cancelPersistTimer();
        return this.enqueue(async () => {
            if (this.dirty) {
                await this.writeOwn();
            }
        }, undefined);
    }

    /** Синхронно переписать файл окна (закрытие VS Code). */
    public flushSync(): void {
        this.cancelPersistTimer();
        if (!this.dirty) {
            return;
        }
        try {
            this.dirty = false;
            writeFileAtomicSync(this.ownFile, this.snapshot(), this.ops);
        } catch (err) {
            this.dirty = true;
            console.error(L('[DirgelTrue] Ошибка записи журнала часов:', '[DirgelTrue] Failed to write the hourly log:'), err);
        }
    }

    public whenIdle(): Promise<void> {
        return this.chain.then(() => undefined, () => undefined);
    }

    public dispose(): void {
        this.flushSync();
        this.disposed = true;
        this.cancelPersistTimer();
        if (this.hourTimer) {
            clearTimeout(this.hourTimer);
            this.hourTimer = undefined;
        }
    }

    // ------------------------------------------------------------ внутреннее

    private lockOptions(): LockOptions {
        // В lock-файле — настоящий process.pid держателя: проверяется настоящим isProcessAlive
        // (opts.isAlive относится к pid в именах файлов окон).
        return { waitMs: 5_000, ...this.opts.lock };
    }

    private enqueue<T>(op: () => Promise<T>, onError: T): Promise<T> {
        const run = this.chain.then(op).catch(err => {
            console.error(L('[DirgelTrue] Ошибка журнала часов:', '[DirgelTrue] Hourly log error:'), err);
            return onError;
        });
        this.chain = run;
        return run;
    }

    private cancelPersistTimer(): void {
        if (this.persistTimer) {
            clearTimeout(this.persistTimer);
            this.persistTimer = undefined;
        }
    }

    private snapshot(): string {
        const lines = [JSON.stringify({ window: this.windowId, gen: this.gen }), ...[...this.own.values()].map(r => JSON.stringify(r))];
        return `${lines.join('\n')}\n`;
    }

    /**
     * Файл окна пишется синхронно: он маленький (итоги окна до ближайшей смены часа), а синхронная запись
     * не может перемешаться с flushSync при закрытии VS Code (асинхронная могла бы положить старый снимок
     * поверх нового). Отказ rename на Windows — повтор и запасная запись (writeFileAtomicSync).
     */
    private async writeOwn(): Promise<void> {
        this.dirty = false;
        try {
            writeFileAtomicSync(this.ownFile, this.snapshot(), this.ops);
        } catch (err) {
            this.dirty = true;
            throw err;
        }
    }

    /** Файл принадлежит другому живому окну. */
    private ownedByLiveWindow(pid: number, session: string): boolean {
        if (pid === this.me.pid) {
            return session === this.me.session;
        }
        return this.isAlive(pid);
    }

    private async readOthers(): Promise<HourRecord[]> {
        const shared = parseHoursFile((await readText(this.sharedFile)) ?? '');
        const map = new Map<string, HourRecord>();
        for (const r of shared.records) { mergeInto(map, r); }
        for (const name of await this.windowFiles()) {
            if (name === path.basename(this.ownFile)) { continue; }
            const text = await readText(path.join(this.dir, name));
            if (text === undefined) { continue; }
            for (const r of unmergedRecords(parseHoursFile(text), shared.merged)) { mergeInto(map, r); }
        }
        return [...map.values()];
    }

    private async windowFiles(): Promise<string[]> {
        try {
            return (await fs.promises.readdir(this.dir)).filter(n => WINDOW_FILE_RE.test(n));
        } catch {
            return [];
        }
    }

    private async maintainLocked(): Promise<void> {
        const now = this.now();
        const currentHour = hourStartOf(now);
        const cutoffMs = now - RETENTION_MS;
        const shared = parseHoursFile((await readText(this.sharedFile)) ?? '');
        const records = new Map<string, HourRecord>();
        for (const r of shared.records) { mergeInto(records, r); }
        const ownName = path.basename(this.ownFile);

        // Метки, файлы которых больше не существуют или сменили поколение, не нужны.
        const generations = new Map<string, number>();
        const orphans: Array<{ name: string; parsed: ParsedHoursFile }> = [];
        for (const name of await this.windowFiles()) {
            const text = await readText(path.join(this.dir, name));
            if (text === undefined) { continue; }
            const parsed = parseHoursFile(text);
            if (parsed.window) { generations.set(parsed.window.window, parsed.window.gen); }
            const m = WINDOW_FILE_RE.exec(name)!;
            if (name !== ownName && !this.ownedByLiveWindow(Number(m[1]), m[2])) {
                orphans.push({ name, parsed });
            }
        }
        let merged = shared.merged.filter(mk => generations.get(mk.window) === mk.gen);
        let changed = merged.length !== shared.merged.length;

        // 1. Закрытые часы своего окна. Сначала на диске должен лежать файл окна текущего поколения со всеми
        // записями (если процесс умрёт после записи общего файла, его вольют по метке без повторов).
        const closed = [...this.own.values()].filter(r => r.hourStart < currentHour);
        if (closed.length > 0) {
            if (this.dirty) {
                await this.writeOwn();
            }
            for (const r of closed) { mergeInto(records, r); }
            merged = [...merged, { window: this.windowId, gen: this.gen, before: currentHour }];
            changed = true;
        }

        // 2. Файлы закрытых окон.
        for (const o of orphans) {
            for (const r of unmergedRecords(o.parsed, merged)) { mergeInto(records, r); }
            if (o.parsed.window) {
                merged = merged.filter(mk => mk.window !== o.parsed.window!.window);
                merged.push({ window: o.parsed.window.window, gen: o.parsed.window.gen, before: null });
            }
            changed = true;
        }

        // 3. Срок хранения.
        for (const [k, r] of records) {
            if (Date.parse(r.hourStart) < cutoffMs) {
                records.delete(k);
                changed = true;
            }
        }

        if (changed) {
            const lines = [JSON.stringify({ merged }), ...[...records.values()].map(r => JSON.stringify(r))];
            await writeFileAtomic(this.sharedFile, `${lines.join('\n')}\n`, this.ops, this.delays);
        }

        // После записи общего файла: файл окна без закрытых часов (новое поколение), файлы закрытых окон удаляются.
        if (closed.length > 0) {
            for (const r of closed) { this.own.delete(keyOf(r)); }
            this.gen++;
            await this.writeOwn();
        }
        for (const o of orphans) {
            await fs.promises.rm(path.join(this.dir, o.name), { force: true }).catch(() => undefined);
        }
        // Свои записи старше срока (окно открыто дольше 90 дней без смены часа не бывает, но на всякий случай).
        for (const [k, r] of this.own) {
            if (Date.parse(r.hourStart) < cutoffMs) {
                this.own.delete(k);
                this.dirty = true;
            }
        }
        this.opts.onMaintained?.(cutoffMs);
    }
}

// ---------------------------------------------------------------- очистка файлов прежних версий

const LEGACY_PATTERNS = [
    /^events.*\.jsonl(\.tmp)?$/,
    /^queue\.jsonl(\.tmp)?$/,
    /^queue\..+\.jsonl(\.tmp)?$/,
    /^quarantine.*\.jsonl(\.tmp)?$/,
    /^delivery-log.*\.jsonl(\.tmp)?$/
];
const QUEUE_WINDOW_RE = /^queue\.(\d+)\.[A-Za-z0-9-]+\.jsonl(\.tmp)?$/;

/**
 * При первом запуске новой версии удалить журналы событий, очередей, карантина и
 * доставки прежних версий, без миграции. Не трогаются: очереди других живых окон (их события ещё могут
 * быть отправлены), hours*.jsonl, commit-reports.jsonl и прочие файлы. Возвращает имена удалённых файлов.
 */
export function removeLegacyLogs(dir: string, me: { pid: number; isAlive?: (pid: number) => boolean }): string[] {
    const alive = me.isAlive ?? isProcessAlive;
    let names: string[] = [];
    try {
        names = fs.readdirSync(dir);
    } catch {
        return [];
    }
    const removed: string[] = [];
    for (const name of names) {
        if (!LEGACY_PATTERNS.some(re => re.test(name))) {
            continue;
        }
        const q = QUEUE_WINDOW_RE.exec(name);
        if (q && Number(q[1]) !== me.pid && alive(Number(q[1]))) {
            continue;
        }
        try {
            fs.rmSync(path.join(dir, name), { force: true });
            removed.push(name);
        } catch {
            // Файл занят. Очистка разовая (флаг ставит вызывающий), оставшийся файл больше не читается.
        }
    }
    return removed;
}
