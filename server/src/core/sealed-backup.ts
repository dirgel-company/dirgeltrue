/**
 * Зашифрованные копии базы.
 *
 * Пара ключей X25519. Открытая часть лежит рядом с базой и умеет только закрывать копии,
 * закрытая показывается клиенту один раз и на сервере не хранится: украденный сервер
 * не открывает копии, сделанные раньше.
 *
 * Файл .dtb: метка «DTBACKUP1\n» | открытый ключ клиента (32) | одноразовый открытый ключ (32) | данные | подпись GCM (16).
 * Ключ клиента: «DTB1_» и base64url от 32 байт закрытого ключа и 4 байт проверки.
 * HKDF-SHA256 от общего секрета X25519: соль — оба открытых ключа из файла подряд, info — «dirgeltrue-backup-v1»,
 * 44 байта: ключ AES-256-GCM (32) и iv (12). Дополнительные данные GCM — заголовок до данных. Одноразовая пара у каждой копии
 * своя, поэтому ключ и номер (iv) не повторяются. Заголовок защищён от подмены вместе с данными.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { pipeline } from 'stream/promises';
import Database from 'better-sqlite3';
import { backupDatabase, BackupError, backupTimestamp } from './backup';

export const PUBLIC_KEY_FILE_NAME = 'backup-key.pub';
export const SEALED_DIRECTORY_NAME = 'encrypted-backups';
export const SEALED_NAME = /^dirgeltrue-(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)(\d{3})Z\.dtb$/;
/** Незашифрованный снимок лежит рядом с базой, а не в папке копий: её клиент забирает целиком. */
const WORK_PREFIX = '.backup-work-';
/** Недописанная зашифрованная копия в папке копий. */
const PARTIAL_PREFIX = '.partial-';

const MAGIC = Buffer.from('DTBACKUP1\n');
const HEADER_BYTES = MAGIC.length + 64;
const TAG_BYTES = 16;
const PRIVATE_PREFIX = 'DTB1_';
/** Начало записи PKCS#8 для закрытого ключа X25519, за ним 32 байта ключа. */
const PKCS8_X25519 = Buffer.from('302e020100300506032b656e04220420', 'hex');

const checksum = (raw: Buffer): Buffer => crypto.createHash('sha256').update('dirgeltrue-backup-key').update(raw).digest().subarray(0, 4);
/** Открытая часть; подходит и закрытый ключ, она в нём есть. */
const rawPublic = (key: crypto.KeyObject): Buffer => Buffer.from(String(key.export({ format: 'jwk' }).x), 'base64url');
const importPublic = (raw: Buffer): crypto.KeyObject =>
  crypto.createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: raw.toString('base64url') }, format: 'jwk' });

export interface BackupKeyPair {
  /** То, что сохраняет клиент. */
  readonly privateText: string;
  readonly publicKey: Buffer;
}

export function generateBackupKey(): BackupKeyPair {
  const pair = crypto.generateKeyPairSync('x25519');
  const raw = Buffer.from(String(pair.privateKey.export({ format: 'jwk' }).d), 'base64url');
  return {
    privateText: PRIVATE_PREFIX + Buffer.concat([raw, checksum(raw)]).toString('base64url'),
    publicKey: rawPublic(pair.publicKey)
  };
}

export function parsePrivateKey(text: string): crypto.KeyObject {
  const trimmed = text.trim();
  const bytes = Buffer.from(trimmed.slice(PRIVATE_PREFIX.length), 'base64url');
  const raw = bytes.subarray(0, 32);
  // Значение в текст ошибки не попадает.
  if (!trimmed.startsWith(PRIVATE_PREFIX) || bytes.length !== 36 || !checksum(raw).equals(bytes.subarray(32))) {
    throw new BackupError(`Ключ от копий введён с ошибкой: он начинается с ${PRIVATE_PREFIX}, скопируйте его целиком`);
  }
  return crypto.createPrivateKey({ key: Buffer.concat([PKCS8_X25519, raw]), format: 'der', type: 'pkcs8' });
}

/** null — ключ ещё не создан. */
export function readPublicKey(file: string): Buffer | null {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8').trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw new BackupError(`Не удалось прочитать ${file}: ${(err as Error).message}`);
  }
  const raw = Buffer.from(text, 'base64url');
  if (raw.length !== 32 || raw.toString('base64url') !== text) {
    throw new BackupError(`Файл ${file} повреждён, копии не делаются. Создайте новый ключ: backup-key --new`);
  }
  return raw;
}

function contentCipherKey(shared: Buffer, header: Buffer): { key: Buffer; iv: Buffer } {
  const derived = Buffer.from(crypto.hkdfSync('sha256', shared, header.subarray(MAGIC.length), 'dirgeltrue-backup-v1', 44));
  return { key: derived.subarray(0, 32), iv: derived.subarray(32) };
}

type ContentKey = ReturnType<typeof contentCipherKey>;

/** Шифрует файл и перечитывает результат: копия, испорченная диском при записи, наружу не выходит. */
export async function sealFile(source: string, target: string, publicKey: Buffer): Promise<void> {
  const ephemeral = crypto.generateKeyPairSync('x25519');
  const header = Buffer.concat([MAGIC, publicKey, rawPublic(ephemeral.publicKey)]);
  const shared = crypto.diffieHellman({ privateKey: ephemeral.privateKey, publicKey: importPublic(publicKey) });
  const content = contentCipherKey(shared, header);
  const cipher = crypto.createCipheriv('aes-256-gcm', content.key, content.iv).setAAD(header);
  await pipeline(
    fs.createReadStream(source),
    async function* (chunks: AsyncIterable<Buffer>) {
      yield header;
      for await (const chunk of chunks) yield cipher.update(chunk);
      yield cipher.final();
      yield cipher.getAuthTag();
    },
    fs.createWriteStream(target, { flags: 'wx', mode: 0o600, flush: true })
  );
  await decrypt(target, header, content, null);
}

/** target null — только проверить. При ошибке недописанный target удаляется. */
async function decrypt(source: string, header: Buffer, content: ContentKey, target: string | null): Promise<void> {
  const size = fs.statSync(source).size;
  const handle = fs.openSync(source, 'r');
  const tag = Buffer.alloc(TAG_BYTES);
  try {
    fs.readSync(handle, tag, 0, TAG_BYTES, size - TAG_BYTES);
  } finally {
    fs.closeSync(handle);
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', content.key, content.iv).setAAD(header).setAuthTag(tag);
  const input = fs.createReadStream(source, { start: HEADER_BYTES, end: size - TAG_BYTES - 1 });
  const plain = async function* (chunks: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
    for await (const chunk of chunks) yield decipher.update(chunk);
    yield decipher.final();
  };
  try {
    if (target === null) {
      await pipeline(input, plain, async (chunks: AsyncIterable<Buffer>) => {
        for await (const _chunk of chunks) void _chunk;
      });
    } else {
      await pipeline(input, plain, fs.createWriteStream(target, { flags: 'wx', mode: 0o600, flush: true }));
    }
  } catch (err) {
    if (target !== null && (err as NodeJS.ErrnoException).code !== 'EEXIST') {
      fs.rmSync(target, { force: true });
    }
    // Ошибки диска приходят от системного вызова, неверная подпись GCM — нет.
    throw (err as NodeJS.ErrnoException).syscall ? err : new BackupError('Копия повреждена или подменена: проверка не прошла');
  }
}

export async function openFile(source: string, target: string, privateKey: crypto.KeyObject): Promise<void> {
  const header = Buffer.alloc(HEADER_BYTES);
  const handle = fs.openSync(source, 'r');
  let read: number;
  try {
    read = fs.readSync(handle, header, 0, HEADER_BYTES, 0);
  } finally {
    fs.closeSync(handle);
  }
  if (read < HEADER_BYTES || !header.subarray(0, MAGIC.length).equals(MAGIC) || fs.statSync(source).size <= HEADER_BYTES + TAG_BYTES) {
    throw new BackupError('Это не зашифрованная копия DirgelTrue или файл обрезан');
  }
  const recipient = header.subarray(MAGIC.length, MAGIC.length + 32);
  if (!rawPublic(privateKey).equals(recipient)) {
    throw new BackupError('Ключ не подходит: копия закрыта другим ключом');
  }
  let shared: Buffer;
  try {
    shared = crypto.diffieHellman({ privateKey, publicKey: importPublic(header.subarray(MAGIC.length + 32)) });
  } catch {
    throw new BackupError('Копия повреждена или подменена: проверка не прошла');
  }
  await decrypt(source, header, contentCipherKey(shared, header), target);
}

/** Убирает остатки прерванных копий: одного процесса (pid) или, при запуске сервера, всех. */
export function removeInterruptedWork(dbFile: string, outDir: string, pid?: number): void {
  const suffix = pid === undefined ? '' : `${pid}-`;
  for (const [dir, prefix] of [[path.dirname(dbFile), WORK_PREFIX], [outDir, PARTIAL_PREFIX]] as const) {
    for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
      if (name.startsWith(prefix + suffix)) {
        fs.rmSync(path.join(dir, name), { recursive: true, force: true });
      }
    }
  }
}

/**
 * Оставляет keep копий, считая только что созданную: её не удаляют никогда. Копии с датой
 * позже неё сделаны при сбитых часах, свежими они не считаются и уходят первыми.
 */
function pruneSealed(outDir: string, created: string, keep: number): string[] {
  const names = fs.readdirSync(outDir).filter((name) => SEALED_NAME.test(name)).sort();
  const oldestFirst = [...names.filter((name) => name > created), ...names.filter((name) => name <= created)];
  const removed = oldestFirst.slice(0, Math.max(0, oldestFirst.length - keep));
  for (const name of removed) {
    fs.rmSync(path.join(outDir, name), { force: true });
  }
  return removed;
}

/** Снимок базы, проверка, шифрование, удаление старых. Возвращает путь к копии. */
export async function createSealedBackup(dbFile: string, outDir: string, publicKey: Buffer, keep: number): Promise<{ file: string; removed: string[] }> {
  const db = new Database(dbFile, { fileMustExist: true, readonly: true });
  const directory = path.dirname(dbFile);
  const partial = path.join(outDir, `${PARTIAL_PREFIX}${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  let work: string | null = null;
  try {
    db.pragma('busy_timeout = 10000');
    fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
    // Копия не должна занять последнее место: без него остановится и сам сервер.
    const walFile = `${dbFile}-wal`;
    const needed = 2 * (fs.statSync(dbFile).size + (fs.existsSync(walFile) ? fs.statSync(walFile).size : 0)) + 100 * 1024 * 1024;
    const free = Math.min(...[directory, outDir].map((dir) => fs.statfsSync(dir)).map((disk) => disk.bavail * disk.bsize));
    if (free < needed) {
      const mb = (bytes: number): number => Math.ceil(bytes / 1024 / 1024);
      throw new BackupError(`Мало места на диске для копии: свободно ${mb(free)} МБ, нужно ${mb(needed)} МБ`);
    }
    work = fs.mkdtempSync(path.join(directory, `${WORK_PREFIX}${process.pid}-`));
    const plain = path.join(work, 'plain.db');
    backupDatabase(db, plain);
    await sealFile(plain, partial, publicKey);
    const name = `dirgeltrue-${backupTimestamp()}.dtb`;
    fs.renameSync(partial, path.join(outDir, name));
    return { file: path.join(outDir, name), removed: pruneSealed(outDir, name, keep) };
  } finally {
    db.close();
    fs.rmSync(partial, { force: true });
    if (work) {
      fs.rmSync(work, { recursive: true, force: true });
    }
  }
}
