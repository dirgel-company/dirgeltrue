/**
 * Программа, которую агент запускает после каждой своей правки (dirgeltrue-agent-hook.js в хранилище
 * расширения). Читает сообщение агента из stdin и оставляет в папке in/ запись: агент, время, файл, отпечатки строк;
 * о команде в терминале — только агент, начало, конец и папка.
 * Агенту ничего не отвечает и никогда не мешает: любая ошибка — молчаливый выход.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { AGENT_IDS, AgentId, COMMAND_KEEP_MS, COMMAND_SUFFIX, ON_FILE, parseCommand, parsePayload, SIGNALS_DIR } from './agentSignals';
import { makeLineHasher } from './lineOrigin';

const ON_MS = 7 * 24 * 3_600_000;
/** Сообщения о проектах, которые в VS Code не открывают, копятся; лишние старые удаляются. */
const MAX_WAITING = 2_000;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_START_MS = 60_000;

/** started — когда агент запустил программу: сам запуск может занять секунды, а сообщение должно хранить время правки. */
export function receive(dir: string, id: string, input: string, now = Date.now(), started = now): number {
    if (!Object.hasOwn(AGENT_IDS, id) || now - fs.statSync(path.join(dir, ON_FILE)).mtimeMs > ON_MS) { return 0; }
    const inbox = path.join(dir, SIGNALS_DIR);
    // Команд бывает много: устаревшие не должны вытеснять сообщения о правках.
    const [old, waiting] = [true, false].map(v => fs.readdirSync(inbox).sort()
        .filter(n => (n.endsWith(COMMAND_SUFFIX) && Math.abs(now - Number.parseInt(n, 10)) > COMMAND_KEEP_MS) === v));
    for (const name of [...old, ...waiting.slice(0, Math.max(0, waiting.length - MAX_WAITING + 1))]) { fs.rmSync(path.join(inbox, name), { force: true }); }
    const hash = makeLineHasher(fs.readFileSync(path.join(dir, '..', 'lines', 'key')));
    const payload: unknown = JSON.parse(input.replace(/^\uFEFF/, ''));
    const at = started <= now && now - started < MAX_START_MS ? started : now;
    const command = parseCommand(id as AgentId, payload, at);
    const signals = command ? [command] : parsePayload(id as AgentId, payload, hash, readCode, at);
    for (const signal of signals) {
        const file = path.join(inbox, `${now}-${crypto.randomBytes(6).toString('hex')}`);
        fs.writeFileSync(`${file}.tmp`, JSON.stringify(signal));
        fs.renameSync(`${file}.tmp`, `${file}${command ? COMMAND_SUFFIX : '.json'}`);
    }
    return signals.length;
}

function readCode(file: string): string | undefined {
    try {
        const stat = fs.lstatSync(file);
        return stat.isFile() && stat.size <= MAX_FILE_BYTES ? fs.readFileSync(file, 'utf-8') : undefined;
    } catch {
        return undefined;
    }
}

if (path.basename(process.argv[1] ?? '').startsWith('dirgeltrue-agent-hook')) {
    const chunks: Buffer[] = [];
    process.stdin.on('data', (c: Buffer) => chunks.push(c)).on('end', () => {
        try { receive(__dirname, process.argv[2] ?? '', Buffer.concat(chunks).toString('utf-8'), Date.now(), Number(process.argv[3]) || undefined); } catch { /* агенту не мешаем */ }
    });
}
