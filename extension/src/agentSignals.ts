/**
 * Что агент сообщил о своей правке → какие строки он записал; о команде в терминале — когда и где она шла.
 *
 * На входе JSON, который агент передаёт программе после правки файла. В нём есть и код, и служебные сведения о беседе.
 * Наружу выходят только агент, время, путь файла и отпечатки новых строк; остальное не сохраняется.
 *
 * Модуль не зависит от 'vscode': его выполняет отдельная программа (agentHook.ts), расширение берёт отсюда типы.
 */
import * as path from 'path';
import { AGENT_NAMES, AgentHunk, AgentSource, EXTENSIONS, HashLine, matchLines, splitLines } from './lineOrigin';

/** Папка сообщений в хранилище расширения (agents/in). */
export const SIGNALS_DIR = 'in';
/** Есть, пока запись включена. Расширение обновляет время файла; забытый файл через неделю не действует. */
export const ON_FILE = 'on';

export interface AgentSignal {
    v: 1;
    agent: AgentSource;
    /** Время правки, мс. */
    at: number;
    file: string;
    hunks: AgentHunk[];
}

/** Команда агента в терминале: когда и в какой папке она шла. Сама команда не сохраняется. */
export interface CommandSignal {
    v: 1;
    agent: AgentSource;
    /** Конец и начало, мс. */
    at: number;
    from: number;
    dir: string;
    /** Имени эта команда не даёт: была слишком долгой или вызывала git, который меняет файлы. */
    skip?: true;
}

/** Окончание имени файла с таким сообщением: оно нужно недолго. */
export const COMMAND_SUFFIX = '.cmd.json';
export const COMMAND_KEEP_MS = 10 * 60_000;
/** За более долгую команду файлы мог изменить кто угодно. */
export const MAX_COMMAND_MS = 2 * 60_000;

export const AGENT_IDS = { claude: 'C', codex: 'D', cline: 'L', copilot: 'T' } as const satisfies Record<string, AgentSource>;
export type AgentId = keyof typeof AGENT_IDS;

const EDIT_TOOLS = new Set([
    'Edit', 'Write', 'MultiEdit', 'apply_patch', 'editor', 'write_to_file', 'replace_in_file', 'edit', 'create',
    'create_file', 'replace_string_in_file', 'multi_replace_string_in_file'
]);
/** Действия git, после которых файлы берутся из истории. */
const GIT_FILES = new Set(['am', 'apply', 'bisect', 'checkout', 'checkout-index', 'cherry-pick', 'clone', 'co', 'merge', 'pull', 'read-tree', 'rebase', 'reset',
    'restore', 'revert', 'sparse-checkout', 'stash', 'submodule', 'subtree', 'switch', 'worktree']);
/** Ключи git, после которых отдельным словом идёт значение. */
const GIT_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace']);
/** Дальше этого от слова git действие не ищется. */
const MAX_GIT_LENGTH = 1_000;
const MAX_COMMAND_LENGTH = 200_000;
const COMMAND_TOOLS = new Set(['Bash', 'PowerShell']);
const MAX_LINES = 20_000;
const MAX_PLACES = 50;

type Json = Record<string, unknown>;
type Pair = { old: string; new: string };
/** Кусок нового содержимого: новые строки и соседние, которые остались как были. */
interface Block {
    rows: Array<{ text: string; added: boolean }>;
    line?: number;
    /** Удалённые строки. */
    removed: string[];
}
/** Правка одного файла: готовое сравнение, замены или содержимое целиком. */
interface FileEdit {
    file: string;
    blocks?: Block[];
    pairs?: Pair[];
    whole?: string;
    /** Файла раньше не было. */
    created?: boolean;
}

/** Сравнение без пробелов — как у отпечатков. */
const compact = (s: string) => s.replace(/\s+/g, '');
const asObject = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? v as Json : {});
/** Часть агентов передаёт вложенные данные строкой с JSON. */
function parsed(v: unknown): unknown {
    if (typeof v !== 'string') { return v; }
    try { return JSON.parse(v); } catch { return undefined; }
}
const text = (o: Json, ...names: string[]): string | undefined =>
    names.map(n => o[n]).find((v): v is string => typeof v === 'string');
const isCode = (file: string) => EXTENSIONS.includes(path.extname(file).slice(1).toLowerCase());

/**
 * Разобрать сообщение агента. read — содержимое файла после правки (undefined — прочитать нельзя).
 * Всё непонятное пропускается: лучше не назвать агента, чем назвать неверно.
 */
export function parsePayload(id: AgentId, payload: unknown, hash: HashLine, read: (file: string) => string | undefined, now: number): AgentSignal[] {
    const p = asObject(payload);
    const cline = asObject(p.postToolUse);
    const tool = text(p, 'tool_name', 'toolName') ?? text(cline, 'toolName', 'tool');
    if (!tool || !EDIT_TOOLS.has(tool) || failed(p, cline)) { return []; }
    const input = asObject(parsed(p.tool_input ?? p.toolArgs ?? cline.parameters));
    const response = asObject(parsed(p.tool_response));
    const roots = Array.isArray(p.workspaceRoots) ? p.workspaceRoots : [];
    const base = [p.cwd, roots[0]].find((v): v is string => typeof v === 'string' && path.isAbsolute(v));

    const out: AgentSignal[] = [];
    for (const edit of edits(input, response, tool)) {
        const file = base ? path.resolve(base, edit.file) : edit.file;
        if (!path.isAbsolute(file) || !isCode(file)) { continue; }
        const hunks = hunksOf(edit, hash, () => read(file));
        if (hunks.length > 0) { out.push({ v: 1, agent: agentOf(id, p), at: now, file: path.normalize(file), hunks }); }
    }
    return out;
}

/** Есть ли в тексте команды git (или gh), который меняет файлы. Ошибиться лучше в сторону «есть»: тогда имени просто не будет. */
function takesFromGit(command: string): boolean {
    for (const m of command.matchAll(/\b(git(?:\.(?:exe|cmd))?|gh)["']?[ \t]/gi)) {
        const from = m.index + m[0].length;
        // Перенос строки после «\\» или «`» команду не заканчивает.
        const line = command.slice(from, from + MAX_GIT_LENGTH).replace(/[\\`]\r?\n/g, ' ').split('\n', 1)[0];
        const all = (/^(?:"[^"]*"|'[^']*'|[^;|&"'])*/.exec(line)![0].match(/(?:"[^"]*"|'[^']*'|[^\s"'])+/g) ?? []).map(w => w.replace(/["']|[)}]+$/g, ''));
        const redirect = all.findIndex(w => /^\d*>/.test(w));
        const words = redirect < 0 ? all : all.slice(0, redirect);
        if (m[1].toLowerCase() === 'gh') {
            if (/^(pr checkout|co|repo clone)\b/.test(words.join(' '))) { return true; }
            continue;
        }
        let i = 0;
        while (words[i]?.startsWith('-')) { i += GIT_VALUE.has(words[i]) ? 2 : 1; }
        const action = words[i]?.toLowerCase() ?? '';
        if (GIT_FILES.has(action) ? changesFiles(action, words.slice(i + 1))
            : /^(show|cat-file|diff|archive|format-patch)$/.test(action) && /[^0-9&]>(?![&>]|\s*(?:\/dev\/null|\$null))|\|\s*(?:patch|tar|git|tee|out-file|set-content)\b/i.test(line)) { return true; }
    }
    return false;
}

function changesFiles(action: string, args: readonly string[]): boolean {
    const names = args.filter(a => !a.startsWith('-'));
    switch (action) {
        // Новая ветка от текущего места: файлы остаются как были.
        case 'checkout': case 'co': case 'switch': return !(args.some(a => /^(-[bBcC]|--create|--orphan)$/.test(a)) && names.length <= 1);
        case 'stash': return !/^(list|show|drop|clear)$/.test(names[0] ?? '');
        case 'worktree': return !/^(list|lock|unlock|prune|remove)$/.test(names[0] ?? '');
        case 'reset': return args.some(a => /^--(hard|merge|keep)$/.test(a));
        default: return true;
    }
}

/** Команда в терминале. Длительность без ожидания разрешения сообщает только Claude Code; at — когда команда закончилась. */
export function parseCommand(id: AgentId, payload: unknown, at: number): CommandSignal | undefined {
    const p = asObject(payload);
    const { duration_ms: took, cwd } = p;
    if (id !== 'claude' || agentOf(id, p) !== 'C' || !COMMAND_TOOLS.has(text(p, 'tool_name') ?? '')
        || typeof took !== 'number' || !(took >= 0 && took < Infinity)
        || typeof cwd !== 'string' || !path.isAbsolute(cwd)) { return undefined; }
    const command = text(asObject(p.tool_input), 'command') ?? '';
    const skip = took > MAX_COMMAND_MS || command.length > MAX_COMMAND_LENGTH || takesFromGit(command);
    return { v: 1, agent: 'C', at, from: at - Math.ceil(took), dir: path.normalize(cwd), ...(skip && { skip }) };
}

/** Настройки Claude Code читают и другие программы: название ставится, только если сообщение точно от него. */
function agentOf(id: AgentId, p: Json): AgentSource {
    if (id === 'claude' && !/[\\/]projects[\\/][^\\/]+[\\/].*\.jsonl$/.test(text(p, 'transcript_path') ?? '')) { return 'A'; }
    return AGENT_IDS[id];
}

function failed(p: Json, cline: Json): boolean {
    const result = asObject(p.tool_result ?? p.toolResult);
    const kind = text(result, 'result_type', 'resultType');
    return cline.success === false || (kind !== undefined && kind !== 'success') || Boolean(asObject(p.tool_response).error);
}

function edits(input: Json, response: Json, tool: string): FileEdit[] {
    const patch = Object.values(input).find((v): v is string => typeof v === 'string' && /^\s*\*\*\* Begin Patch/.test(v));
    if (patch) { return parsePatch(patch); }
    const own = text(input, 'file_path', 'filePath', 'path') ?? text(response, 'filePath');
    const listed = parsed(input.edits ?? input.replacements);
    if (Array.isArray(listed)) {
        const byFile = new Map<string, Pair[]>();
        for (const item of listed.map(asObject)) {
            const file = text(item, 'filePath', 'file_path', 'path') ?? own;
            const pair = pairOf(item);
            if (file && pair) { byFile.set(file, [...(byFile.get(file) ?? []), pair]); }
        }
        const structured = own ? structuredPatch(response) : undefined;
        return own && structured ? [{ file: own, blocks: structured }] : [...byFile].map(([file, pairs]) => ({ file, pairs }));
    }
    if (!own) { return []; }
    const structured = structuredPatch(response);
    if (structured) { return [{ file: own, blocks: structured }]; }
    // Файл записан тем же содержимым: агент ничего не изменил.
    if (Array.isArray(response.structuredPatch) && response.type === 'update') { return []; }
    const diff = text(input, 'diff');
    if (diff) { return [{ file: own, pairs: searchReplace(diff) }]; }
    const pair = pairOf(input);
    if (pair) { return [{ file: own, pairs: [pair] }]; }
    const whole = text(input, 'content', 'file_text', 'new_text');
    return whole === undefined ? [] : [{ file: own, whole, created: response.type === 'create' || tool.startsWith('create') }];
}

function pairOf(o: Json): Pair | undefined {
    const now = text(o, 'new_string', 'newString', 'new_str', 'new_text');
    const was = text(o, 'old_string', 'oldString', 'old_str', 'old_text')
        ?? (o.insert_line === undefined || o.insert_line === null ? undefined : '');
    return now === undefined || was === undefined ? undefined : { old: was, new: now };
}

/** Готовое сравнение от Claude Code. Пустое — у нового файла: тогда берётся содержимое. */
function structuredPatch(response: Json): Block[] | undefined {
    const list = response.structuredPatch;
    if (!Array.isArray(list) || list.length === 0) { return undefined; }
    const out: Block[] = [];
    for (const hunk of list.map(asObject)) {
        if (typeof hunk.newStart !== 'number' || !Array.isArray(hunk.lines)) { return undefined; }
        out.push({ ...blockOf(hunk.lines.filter((l): l is string => typeof l === 'string')), line: hunk.newStart - 1 });
    }
    return out;
}

/** Строки «+» и « » — новое содержимое; «-» и «\\ No newline» в нём нет. */
const blockOf = (lines: readonly string[]): Block => ({
    rows: lines.filter(l => l[0] !== '-' && l[0] !== '\\').map(l => ({ text: l.slice(1), added: l[0] === '+' })),
    removed: lines.filter(l => l[0] === '-').map(l => l.slice(1))
});

/** Формат apply_patch: «*** Update File: путь», затем строки с «+», «-» и пробелом. */
function parsePatch(patch: string): FileEdit[] {
    const out: FileEdit[] = [];
    let body: string[] = [];
    let current: { file: string; blocks: Block[] } | undefined;
    const endBlock = () => {
        if (current && body.length > 0) { current.blocks.push(blockOf(body)); }
        body = [];
    };
    const close = () => {
        endBlock();
        if (current) { out.push(current); }
        current = undefined;
    };
    for (const line of splitLines(patch)) {
        const head = /^\*\*\* (Add File|Update File|Delete File|Move to|End of File|End Patch|Begin Patch)(?::\s*(.*))?$/.exec(line.trimEnd());
        if (!head) {
            if (line.startsWith('@@')) { endBlock(); } else if (current) { body.push(line); }
        } else if (head[1] === 'Move to') {
            if (current && head[2]) { current.file = head[2]; }
        } else if (head[1] !== 'End of File') {
            close();
            if (head[2] && head[1] !== 'Delete File') { current = { file: head[2], blocks: [] }; }
        }
    }
    close();
    return out;
}

/** Формат Cline: «------- SEARCH», «=======», «+++++++ REPLACE». */
function searchReplace(diff: string): Pair[] {
    const out: Pair[] = [];
    const parts: { old: string[]; new: string[] } = { old: [], new: [] };
    let side: 'old' | 'new' | undefined;
    for (const line of splitLines(diff)) {
        if (/^[-<]{3,} SEARCH>?$/.test(line)) {
            side = 'old';
            parts.old = [];
            parts.new = [];
        } else if (side === 'old' && /^={3,}$/.test(line)) {
            side = 'new';
        } else if (side === 'new' && /^[+>]{3,} REPLACE>?$/.test(line)) {
            out.push({ old: parts.old.join('\n'), new: parts.new.join('\n') });
            side = undefined;
        } else if (side) {
            parts[side].push(line);
        }
    }
    return out;
}

const plainEnds = (s: string) => s.replace(/\r\n?/g, '\n');

function hunksOf(edit: FileEdit, hash: HashLine, read: () => string | undefined): AgentHunk[] {
    const file = read();
    const lines = file === undefined ? undefined : splitLines(file.replace(/^\uFEFF/, ''));
    const keys = lines?.map(compact);
    const hunks: AgentHunk[] = [];
    let left = MAX_LINES;
    /** Удалённое этой правкой: если та же строка появилась в другом месте, код сдвинули или переставили. */
    const removed = new Set((edit.blocks ?? []).flatMap(b => b.removed.map(compact)));

    /** Подряд идущие новые строки куска. line — где кусок стоит в файле сейчас. */
    const emit = (rows: Block['rows'], line: number | undefined, flags: Pick<AgentHunk, 'sure' | 'whole'>) => {
        const side = (k: number): number | undefined => {
            if (line !== undefined && lines) { return line + k < 0 || line + k >= lines.length ? -1 : hash(lines[line + k]); }
            return rows[k] && hash(rows[k].text);
        };
        for (let i = 0; i < rows.length;) {
            let end = i;
            while (end < rows.length && rows[end].added) { end++; }
            let from = i;
            let to = end;
            i = end + 1;
            // Пустые строки по краям ничего не говорят о месте куска.
            while (from < to && !rows[from].text.trim()) { from++; }
            while (to > from && !rows[to - 1].text.trim()) { to--; }
            if (from === to || to - from > left) { continue; }
            left -= to - from;
            const before = side(from - 1);
            const after = side(to);
            const old = rows.slice(from, to).flatMap((r, k) => (r.text.trim() && removed.has(compact(r.text)) ? [k] : []));
            hunks.push({
                h: rows.slice(from, to).map(r => hash(r.text)),
                ...(line !== undefined && { line: line + from }),
                ...(before !== undefined && after !== undefined && { around: [before, after] as [number, number] }),
                ...(old.length > 0 && { old }),
                ...flags
            });
        }
    };
    /** Все места в файле, где кусок стоит целиком. */
    const placesOf = (rows: Block['rows'], from: number): number[] => {
        const want = rows.map(r => compact(r.text));
        const out: number[] = [];
        for (let i = from; keys && i + want.length <= keys.length; i++) {
            if (want.every((w, k) => keys[i + k] === w)) { out.push(i); }
        }
        return out;
    };

    let next = 0;
    for (const block of edit.blocks ?? []) {
        if (block.rows.length === 0) { continue; }
        // Номер из сообщения верен, если файл с тех пор не изменился. Без номера куски ищутся по порядку.
        const found = placesOf(block.rows, block.line === undefined ? next : 0);
        const line = block.line !== undefined && found.includes(block.line) ? block.line : found.length === 1 ? found[0] : undefined;
        emit(block.rows, line, { sure: true });
        if (line !== undefined) { next = line + block.rows.length; }
    }
    if (edit.whole !== undefined) {
        const rows = splitLines(edit.whole).map(text => ({ text, added: true }));
        emit(rows, placesOf(rows, 0).includes(0) ? 0 : undefined, edit.created ? { sure: true } : { whole: true });
    }
    const content = lines?.join('\n');
    const changes: Array<{ block: Block; sure: boolean }> = [];
    for (const pair of edit.pairs ?? []) {
        const now = plainEnds(pair.new);
        const was = plainEnds(pair.old);
        if (!now.trim()) {
            // Только удаление: эти же строки могла вставить соседняя замена.
            splitLines(was).forEach(l => removed.add(compact(l)));
            continue;
        }
        const at: number[] = [];
        for (let i = content?.indexOf(now) ?? -1; i >= 0 && at.length < MAX_PLACES; i = content!.indexOf(now, i + now.length)) { at.push(i); }
        // Замена могла начаться с середины строки: целые строки видны только в самом файле.
        for (const i of at) {
            const from = i === 0 ? 0 : content!.lastIndexOf('\n', i - 1) + 1;
            const end = content!.indexOf('\n', i + now.length);
            const before = content!.slice(from, i);
            const after = content!.slice(i + now.length, end < 0 ? undefined : end);
            const line = i === 0 ? 0 : splitLines(content!.slice(0, from)).length - 1;
            changes.push({ block: { ...changed(before + was + after, before + now + after, hash), line }, sure: at.length === 1 });
        }
        if (at.length === 0) { changes.push({ block: changed(was, now, hash), sure: true }); }
    }
    for (const { block } of changes) { block.removed.forEach(l => removed.add(compact(l))); }
    for (const { block, sure } of changes) { emit(block.rows, block.line, sure ? { sure } : {}); }
    return hunks;
}

/** Сравнить текст до и после замены: неизменённое окружение агент передаёт вместе с новым. */
function changed(was: string, now: string, hash: HashLine): Block {
    const old = splitLines(was);
    const texts = splitLines(now);
    const match = matchLines(old.map(hash), texts.map(hash));
    const kept = new Set(match);
    return { rows: texts.map((text, i) => ({ text, added: match[i] < 0 })), removed: old.filter((_, i) => !kept.has(i)) };
}

const isHashes = (v: unknown, min: number): v is number[] =>
    Array.isArray(v) && v.every(n => typeof n === 'number' && Number.isInteger(n) && n >= min && n < 2 ** 48);

/** Проверить сообщение о команде, прочитанное с диска. */
export function parseCommandSignal(data: unknown): CommandSignal | undefined {
    const { v, agent, at, from, dir, skip } = asObject(data);
    if (v !== 1 || typeof agent !== 'string' || !Object.hasOwn(AGENT_NAMES, agent) || typeof at !== 'number' || typeof from !== 'number'
        || !(at >= from && (skip === true || at - from <= MAX_COMMAND_MS)) || typeof dir !== 'string' || !path.isAbsolute(dir)) { return undefined; }
    return { v: 1, agent: agent as AgentSource, at, from, dir, ...(skip === true && { skip }) };
}

/** Проверить сообщение, прочитанное с диска. */
export function parseSignal(data: unknown): AgentSignal | undefined {
    const s = asObject(data);
    if (s.v !== 1 || typeof s.agent !== 'string' || !Object.hasOwn(AGENT_NAMES, s.agent) || typeof s.at !== 'number'
        || typeof s.file !== 'string' || !path.isAbsolute(s.file) || !Array.isArray(s.hunks)) { return undefined; }
    const hunks: AgentHunk[] = [];
    for (const item of s.hunks.map(asObject)) {
        const { h, line, around, old } = item;
        if (!isHashes(h, 0) || h.length === 0 || h.length > MAX_LINES || (line !== undefined && !Number.isInteger(line))
            || (old !== undefined && !isHashes(old, 0)) || (around !== undefined && !(isHashes(around, -1) && around.length === 2))) { return undefined; }
        hunks.push({
            h, ...(line !== undefined && { line: line as number }), ...(around !== undefined && { around: around as [number, number] }),
            ...(item.sure === true && { sure: true }), ...(item.whole === true && { whole: true }), ...(old !== undefined && { old })
        });
    }
    return { v: 1, agent: s.agent as AgentSource, at: s.at, file: s.file, hunks };
}
