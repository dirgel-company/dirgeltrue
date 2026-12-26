/**
 * Подключение агентов. Агент сам запускает программу после каждой своей правки, для этого в его
 * настройки добавляется запись (у Claude Code — две: ещё для неудачных команд). Чужие записи не меняются; непонятный файл настроек не трогается вовсе.
 *
 * Пока только Windows. Модуль не зависит от 'vscode'.
 */
import * as fs from 'fs';
import * as path from 'path';
import { isDeepStrictEqual } from 'util';
import { AgentId } from './agentSignals';
import { writeFileAtomicSync } from './hourlyStore';
import { insertAt, removeAt } from './jsonText';

const SCRIPT = 'dirgeltrue-agent-hook';
const MARK = `${SCRIPT}.ps1`;
const TIMEOUT_S = 20;

export interface AgentPlaces {
    home: string;
    /** «Документы» пользователя: там лежат крючки Cline. */
    documents: string;
    /** Папка программы и её записей в хранилище расширения. */
    dir: string;
    env?: Partial<Record<'CLAUDE_CONFIG_DIR' | 'CODEX_HOME' | 'COPILOT_HOME', string>>;
}

export interface AgentInfo {
    id: AgentId;
    name: string;
    /** Что человеку нужно сделать в самом агенте. */
    note: string;
}

export const AGENT_LIST: readonly AgentInfo[] = [
    { id: 'claude', name: 'Claude Code', note: 'Если Claude Code уже запущен, начните новый сеанс.' },
    { id: 'codex', name: 'Codex', note: 'Codex попросит подтвердить новую запись: введите в нём /hooks и разрешите её. До этого она не действует.' },
    { id: 'cline', name: 'Cline', note: 'В настройках Cline должен быть включён пункт «Enable Hooks».' },
    { id: 'copilot', name: 'Copilot', note: 'Если Copilot уже запущен, начните новый сеанс.' }
];

/** Настройки агента не такие, как ожидалось: текст показывается человеку. */
export class SetupError extends Error { }

/** В одинарных кавычках PowerShell закрывающей кавычкой служат и типографские. */
const quoted = (s: string) => `'${s.replace(/['‘’‚‛]/g, '$&$&')}'`;

const homeOf = (id: AgentId, p: AgentPlaces): string => {
    switch (id) {
        case 'claude': return p.env?.CLAUDE_CONFIG_DIR || path.join(p.home, '.claude');
        case 'codex': return p.env?.CODEX_HOME || path.join(p.home, '.codex');
        case 'copilot': return p.env?.COPILOT_HOME || path.join(p.home, '.copilot');
        case 'cline': return path.join(p.documents, 'Cline');
    }
};

export const settingsFile = (id: AgentId, p: AgentPlaces): string => path.join(homeOf(id, p),
    ...{ claude: ['settings.json'], codex: ['hooks.json'], copilot: ['hooks', 'dirgeltrue.json'], cline: ['Hooks', 'PostToolUse.ps1'] }[id]);

/** Пользовался ли человек этим агентом на этом компьютере. */
export const isPresent = (id: AgentId, p: AgentPlaces): boolean =>
    fs.existsSync(homeOf(id, p)) || (id === 'cline' && fs.existsSync(path.join(p.home, '.cline')));

/** Одна и та же строка годится для bash, cmd и PowerShell: разные агенты запускают её по-разному. */
function commandFor(id: AgentId, p: AgentPlaces): string {
    const script = path.join(p.dir, MARK).replace(/\\/g, '/');
    if (/["“”„$`%!]/.test(script)) { throw new SetupError(`В пути «${script}» есть знаки, с которыми агент не сможет запустить программу.`); }
    return `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${script}" ${id}`;
}

type HookEvent = 'PostToolUse' | 'PostToolUseFailure';
const EVENTS: readonly HookEvent[] = ['PostToolUse', 'PostToolUseFailure'];

function entriesFor(id: 'claude' | 'codex', p: AgentPlaces): Array<[HookEvent, object]> {
    const command = { type: 'command', command: commandFor(id, p), timeout: TIMEOUT_S };
    if (id === 'codex') { return [['PostToolUse', { matcher: '^apply_patch$', hooks: [command] }]]; }
    const hooks = [{ ...command, async: true }];
    // Команда могла записать файл и только потом закончиться ошибкой.
    return [['PostToolUse', { matcher: 'Edit|Write|MultiEdit|Bash|PowerShell', hooks }], ['PostToolUseFailure', { matcher: 'Bash|PowerShell', hooks }]];
}

function ownFile(id: 'cline' | 'copilot', p: AgentPlaces): string {
    if (id === 'copilot') {
        return `${JSON.stringify({ version: 1, hooks: { postToolUse: [{ type: 'command', command: commandFor(id, p), timeoutSec: TIMEOUT_S }] } }, null, 2)}\n`;
    }
    return `\uFEFF# Файл создан расширением DirgelTrue. Удалить его можно командой «DirgelTrue: Подключить или отключить агентов».\r
$hook = ${quoted(path.join(p.dir, MARK))}\r
if (Test-Path -LiteralPath $hook) { & $hook cline } else { '{"cancel":false}' }\r
`;
}

/** Что и куда добавится — показывается до согласия. */
export function preview(id: AgentId, p: AgentPlaces): { file: string; added: string; creates: boolean } {
    const file = settingsFile(id, p);
    const added = id === 'claude' || id === 'codex'
        ? freshSettings(id, p)
        : ownFile(id, p).replace(/^\uFEFF/, '');
    return { file, added: added.trim(), creates: !fs.existsSync(file) };
}

/** Наша ли это программа: у другого редактора с DirgelTrue своя папка и своя запись. */
const isOurCommand = (command: string, p: AgentPlaces) =>
    command.replace(/\\/g, '/').toLowerCase().includes(path.join(p.dir, MARK).replace(/\\/g, '/').toLowerCase());

export function isConnected(id: AgentId, p: AgentPlaces): boolean {
    try {
        if (id === 'claude' || id === 'codex') { return ourPlace(readSettings(id, p), p) !== undefined; }
        const text = fs.readFileSync(settingsFile(id, p), 'utf-8');
        return text === ownFile(id, p) || isOurCommand(id === 'cline' ? text.replace(/(['‘’‚‛])\1/g, '$1') : text, p);
    } catch {
        return false;
    }
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

interface Settings {
    /** Настоящее место файла: он может быть ссылкой. */
    file: string;
    text: string;
    data: Json;
    groups: Map<HookEvent, unknown[]>;
}

function readSettings(id: AgentId, p: AgentPlaces): Settings {
    let file = settingsFile(id, p);
    let text = '';
    if (fs.existsSync(file)) {
        file = fs.realpathSync.native(file);
        text = fs.readFileSync(file, 'utf-8');
    }
    let data: unknown;
    try {
        data = text.trim() ? JSON.parse(text.replace(/^\uFEFF/, '')) : {};
    } catch {
        throw new SetupError(`Файл «${file}» не удалось разобрать, поэтому он не изменён.`);
    }
    const hooks = isObject(data) ? data.hooks ?? {} : undefined;
    if (!isObject(data) || !isObject(hooks)) { throw strange(file); }
    const groups = new Map<HookEvent, unknown[]>();
    for (const event of EVENTS) {
        const list = hooks[event] ?? [];
        if (!Array.isArray(list)) { throw strange(file); }
        groups.set(event, list);
    }
    return { file, text, data, groups };
}

const strange = (file: string) => new SetupError(`Файл «${file}» устроен не так, как ожидалось, поэтому он не изменён.`);

/** Где последняя наша запись: событие, номер группы и номер в ней. */
function ourPlace(s: Settings, p: AgentPlaces): { event: HookEvent; group: number; hook: number; alone: boolean } | undefined {
    for (const event of [...EVENTS].reverse()) {
        for (const [group, g] of [...s.groups.get(event)!.entries()].reverse()) {
            const hooks: unknown[] = isObject(g) && Array.isArray(g.hooks) ? g.hooks : [];
            const hook = hooks.findIndex(h => isObject(h) && typeof h.command === 'string' && isOurCommand(h.command, p));
            if (hook >= 0) { return { event, group, hook, alone: hooks.length === 1 }; }
        }
    }
    return undefined;
}

/**
 * Записать новый текст, если в нём изменилось только то, что должно: change делает то же самое с разобранными данными.
 */
function writeSettings(s: Settings, text: string, change: (data: Json) => void): void {
    const want = structuredClone(s.data);
    change(want);
    let got: unknown;
    try { got = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { /* ниже */ }
    if (!isDeepStrictEqual(got, want)) { throw strange(s.file); }
    fs.mkdirSync(path.dirname(s.file), { recursive: true });
    if (s.text && fs.readFileSync(s.file, 'utf-8') !== s.text) {
        throw new SetupError(`Файл «${s.file}» только что изменила другая программа. Попробуйте ещё раз.`);
    }
    writeFileAtomicSync(s.file, text);
}

export function connect(id: AgentId, p: AgentPlaces): void {
    if (isConnected(id, p)) { return; }
    const file = settingsFile(id, p);
    if (id === 'claude' || id === 'codex') {
        const s = readSettings(id, p);
        const entries = entriesFor(id, p);
        const text = s.text.trim() ? entries.reduce((t, [event, entry]) => insertAt(t, ['hooks', event], entry), s.text) : `${freshSettings(id, p)}\n`;
        writeSettings(s, text, data => {
            const hooks = (data.hooks ??= {}) as Json;
            for (const [event, entry] of entries) { ((hooks[event] ??= []) as unknown[]).push(entry); }
        });
        return;
    }
    if (fs.existsSync(file)) {
        throw new SetupError(`Файл «${file}» уже занят другой программой, поэтому он не изменён.`);
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeFileAtomicSync(file, ownFile(id, p));
}

const freshSettings = (id: 'claude' | 'codex', p: AgentPlaces) =>
    JSON.stringify({ hooks: Object.fromEntries(entriesFor(id, p).map(([event, entry]) => [event, [entry]])) }, null, 2);

export function disconnect(id: AgentId, p: AgentPlaces): void {
    if (!isConnected(id, p)) { return; }
    const file = settingsFile(id, p);
    if (id !== 'claude' && id !== 'codex') {
        if (fs.readFileSync(file, 'utf-8') !== ownFile(id, p)) {
            throw new SetupError(`Файл «${file}» изменён после подключения, поэтому он не удалён. Уберите из него строки DirgelTrue сами.`);
        }
        fs.rmSync(file, { force: true });
        return;
    }
    const s = readSettings(id, p);
    // hooks.json без нашей записи пуст и никому не нужен; settings.json остаётся всегда.
    if (id === 'codex' && s.text === `${freshSettings(id, p)}\n`) {
        fs.rmSync(s.file, { force: true });
        return;
    }
    // Каждая запись убирается отдельно: файл остаётся исправным, даже если на второй случится сбой.
    for (let now: Settings = s, at = ourPlace(now, p); at; now = readSettings(id, p), at = ourPlace(now, p)) { removeOurs(now, at); }
}

function removeOurs(s: Settings, at: NonNullable<ReturnType<typeof ourPlace>>): void {
    const hooks = s.data.hooks as Json;
    const routes: Array<Array<string | number>> = !at.alone ? [['hooks', at.event, at.group, 'hooks', at.hook]] : [
        // Сначала вместе с тем, что осталось бы пустым; если имя в файле повторяется, так нельзя — тогда только запись.
        ...(s.groups.get(at.event)!.length > 1 ? [] : [Object.keys(hooks).length > 1 ? ['hooks', at.event] : ['hooks']]),
        ['hooks', at.event, at.group]
    ];
    for (const [i, route] of routes.entries()) {
        try {
            writeSettings(s, removeAt(s.text, route), data => {
                const parent = route.slice(0, -1).reduce<any>((v, k) => v[k], data);
                const last = route.at(-1)!;
                if (Array.isArray(parent)) { parent.splice(Number(last), 1); } else { delete parent[last]; }
            });
            return;
        } catch (err) {
            if (!(err instanceof SetupError) || i === routes.length - 1) { throw err; }
        }
    }
}

/**
 * Положить программу в хранилище расширения: путь к ней не меняется при обновлениях. Выполняет её сам VS Code
 * (exe) в режиме Node, отдельно ставить ничего не нужно.
 */
export function installProgram(dir: string, exe: string, program: string): void {
    fs.mkdirSync(path.join(dir, 'in'), { recursive: true });
    // PowerShell 5.1 читает файл без метки порядка байтов в местной кодировке: путь с кириллицей сломался бы.
    const launcher = `\uFEFF# Файл создан расширением DirgelTrue и обновляется им.
param([string]$Agent)
try {
    $data = New-Object IO.MemoryStream
    [Console]::OpenStandardInput().CopyTo($data)
    $started = ([Diagnostics.Process]::GetCurrentProcess().StartTime.ToUniversalTime().Ticks - 621355968000000000) / 10000
    $started = [Math]::Floor($started).ToString([Globalization.CultureInfo]::InvariantCulture)
    $exe = ${quoted(exe)}
    if ((Test-Path -LiteralPath $exe) -and (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'on'))) {
        $info = New-Object Diagnostics.ProcessStartInfo
        $info.FileName = $exe
        $info.Arguments = '"' + (Join-Path $PSScriptRoot '${SCRIPT}.js') + '" ' + $Agent + ' ' + $started
        $info.UseShellExecute = $false
        $info.CreateNoWindow = $true
        $info.RedirectStandardInput = $true
        $info.RedirectStandardOutput = $true
        $info.RedirectStandardError = $true
        $info.EnvironmentVariables['ELECTRON_RUN_AS_NODE'] = '1'
        $program = [Diagnostics.Process]::Start($info)
        $data.WriteTo($program.StandardInput.BaseStream)
        $program.StandardInput.Close()
        if (-not $program.WaitForExit(10000)) { $program.Kill() }
    }
} catch { }
if ($Agent -eq 'cline') { '{"cancel":false}' }
if ($Agent -eq 'copilot') { '{}' }
exit 0
`.replace(/\n/g, '\r\n');
    for (const [name, content] of [[MARK, launcher], [`${SCRIPT}.js`, fs.readFileSync(program, 'utf-8')]] as const) {
        const file = path.join(dir, name);
        if (!fs.existsSync(file) || fs.readFileSync(file, 'utf-8') !== content) { writeFileAtomicSync(file, content); }
    }
}
