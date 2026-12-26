/**
 * Путь файла, который покидает редактор.
 *
 * Вместо абсолютного пути (с именем пользователя ОС, каталогами заказчиков и т.п.)
 * отправляется путь ОТНОСИТЕЛЬНО корня рабочей папки с разделителем '/':
 *   C:\work\proj\src\api\user.ts  →  src/api/user.ts
 * В рабочей области с несколькими папками добавляется имя папки (как в
 * vscode.workspace.asRelativePath): api/src/user.ts.
 * Для файла вне рабочих папок отправляется только имя файла с расширением.
 *
 * workspaceId — короткий хеш пути корня рабочей папки, в которой лежит файл. Пишется
 * только в локальный журнал (часовые агрегаты hours*.jsonl), чтобы сценарий связи с коммитами не приписывал коммиту
 * события других проектов с тем же относительным путём. На сервер не отправляется.
 *
 * Модуль не зависит от 'vscode', чтобы его можно было проверять unit-тестами.
 */
import { createHash } from 'crypto';

export interface WorkspaceRoot {
    /** Имя папки рабочей области (WorkspaceFolder.name). */
    readonly name: string;
    /** Абсолютный путь папки (WorkspaceFolder.uri.fsPath). */
    readonly fsPath: string;
}

interface NormalizedPath {
    /** Путь с разделителями '/', без завершающего '/'. */
    readonly value: string;
    /** Сравнивать без учёта регистра (пути Windows: буква диска или UNC). */
    readonly caseInsensitive: boolean;
}

function normalize(p: string): NormalizedPath {
    const slashed = p.replace(/\\/g, '/');
    const isWindows = /^[A-Za-z]:\//.test(slashed) || /^[A-Za-z]:$/.test(slashed) || slashed.startsWith('//');
    let value = slashed;
    // Схлопываем повторные разделители, сохраняя начальные '//' UNC-пути.
    const uncPrefix = value.startsWith('//') ? '//' : '';
    value = uncPrefix + value.slice(uncPrefix.length).replace(/\/{2,}/g, '/');
    // Убираем сегменты '.'.
    value = value.replace(/\/\.(?=\/|$)/g, '');
    if (value.length > 1 && value.endsWith('/') && !/^[A-Za-z]:\/$/.test(value)) {
        value = value.slice(0, -1);
    }
    return { value, caseInsensitive: isWindows };
}

function baseName(p: string): string {
    const parts = normalize(p).value.split('/').filter(Boolean);
    return parts.length > 0 ? parts[parts.length - 1] : '';
}

/** Путь file относительно root, если file лежит внутри root; иначе undefined. */
function relativeInside(file: NormalizedPath, root: NormalizedPath): string | undefined {
    const ci = file.caseInsensitive || root.caseInsensitive;
    const f = ci ? file.value.toLowerCase() : file.value;
    const r = ci ? root.value.toLowerCase() : root.value;
    const prefix = r.endsWith('/') ? r : `${r}/`;
    if (!f.startsWith(prefix)) {
        return undefined;
    }
    const rel = file.value.slice(prefix.length);
    // Пути с '..' не считаем лежащими внутри папки.
    if (!rel || rel.split('/').includes('..')) {
        return undefined;
    }
    return rel;
}

/**
 * Идентификатор рабочей папки по её пути: sha256 нормализованного пути ('/' вместо '\\',
 * без завершающего '/', в нижнем регистре для путей Windows), первые 16 hex-символов.
 * Тот же алгоритм — в сценарии связи с коммитами (workspaceIdForRoot).
 */
export function workspaceIdForRoot(rootFsPath: string): string {
    const n = normalize(rootFsPath);
    const value = n.caseInsensitive ? n.value.toLowerCase() : n.value;
    return createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 16);
}

/** workspaceId папки, в которой лежит файл (самой глубокой), или '' — файл вне рабочих папок. */
export function workspaceIdFor(filePath: string, roots: readonly WorkspaceRoot[]): string {
    const file = normalize(filePath);
    let best: { root: WorkspaceRoot; depth: number } | undefined;
    for (const root of roots) {
        const normRoot = normalize(root.fsPath);
        if (relativeInside(file, normRoot) !== undefined && (!best || normRoot.value.length > best.depth)) {
            best = { root, depth: normRoot.value.length };
        }
    }
    return best ? workspaceIdForRoot(best.root.fsPath) : '';
}

/** Папка и путь от неё: не меняются, когда в окно добавляют вторую папку. undefined — файл вне рабочих папок. */
export function fileIdIn(filePath: string, roots: readonly WorkspaceRoot[]): { workspaceId: string; rel: string } | undefined {
    const workspaceId = workspaceIdFor(filePath, roots);
    return workspaceId
        ? { workspaceId, rel: toReportedPath(filePath, roots.filter(r => workspaceIdForRoot(r.fsPath) === workspaceId).slice(0, 1)) }
        : undefined;
}

/**
 * Возвращает путь для отправки на сервер и записи в журнал.
 * @param filePath абсолютный путь файла (Uri.fsPath)
 * @param roots папки рабочей области (может быть пустым списком)
 */
export function toReportedPath(filePath: string, roots: readonly WorkspaceRoot[]): string {
    if (!filePath) {
        return filePath;
    }
    const file = normalize(filePath);

    // При вложенных папках рабочей области выбираем самую глубокую.
    let best: { root: WorkspaceRoot; rel: string; depth: number } | undefined;
    for (const root of roots) {
        const normRoot = normalize(root.fsPath);
        const rel = relativeInside(file, normRoot);
        if (rel !== undefined && (!best || normRoot.value.length > best.depth)) {
            best = { root, rel, depth: normRoot.value.length };
        }
    }

    if (!best) {
        return baseName(filePath);
    }
    return roots.length > 1 ? `${best.root.name}/${best.rel}` : best.rel;
}
