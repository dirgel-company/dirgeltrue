/**
 * Секреты, которые сервер создаёт сам при первом запуске: JWT_SECRET и IP_HASH_SALT.
 *
 *  - значение из окружения главнее: если оба заданы, файл не читается и не создаётся;
 *  - файл лежит рядом с базой и создаётся один раз; повторный запуск берёт те же значения;
 *  - повреждённый файл не заменяется: это признак сбоя диска или правки руками, о нём нужно узнать;
 *  - значения не попадают ни в журнал, ни в текст ошибок.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

import { ConfigurationError, DEFAULT_DATABASE_FILE } from '../config';

export const SECRETS_FILE_NAME = 'server-secrets.json';

const NAMES = ['JWT_SECRET', 'IP_HASH_SALT'] as const;
type SecretName = (typeof NAMES)[number];
type Secrets = Record<SecretName, string>;

export interface ServerSecretsResult {
  /** Окружение, в котором заданы оба секрета. */
  env: Record<string, string | undefined>;
  /** Файл, из которого взят хотя бы один секрет; null — оба заданы в окружении или база в памяти. */
  file: string | null;
  /** Файл создан этим запуском. */
  created: boolean;
}

const isSet = (value: string | undefined): boolean => (value ?? '').trim().length > 0;

function readSecrets(file: string): Secrets | null {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw new ConfigurationError([`Не удалось прочитать файл ключей ${file} (${(err as NodeJS.ErrnoException).code})`]);
  }
  try {
    const parsed = JSON.parse(raw) as Partial<Secrets> | null;
    if (parsed && NAMES.every((name) => /^[0-9a-f]{64}$/.test(String(parsed[name])))) {
      return { JWT_SECRET: String(parsed.JWT_SECRET), IP_HASH_SALT: String(parsed.IP_HASH_SALT) };
    }
  } catch {
    // Текст ошибки JSON.parse содержит кусок файла, поэтому наружу не передаётся.
  }
  throw new ConfigurationError([
    `Файл ключей ${file} повреждён. Верните его из копии. Если копии нет, удалите файл: сервер создаст новые ключи, данные и входы сохранятся`
  ]);
}

const cannotCreate = (file: string, err: unknown): ConfigurationError =>
  new ConfigurationError([
    `Не удалось создать файл ключей ${file} (${(err as NodeJS.ErrnoException).code}). ` +
      'Проверьте право записи в эту папку. Если она на диске без жёстких ссылок (exFAT, часть сетевых папок), ' +
      'задайте JWT_SECRET и IP_HASH_SALT в .env'
  ]);

/** Создаёт файл целиком или не создаёт вовсе; false — его успел создать другой процесс. */
function createSecrets(file: string, secrets: Secrets): boolean {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  } catch (err) {
    throw cannotCreate(file, err);
  }
  const temporary = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    const handle = fs.openSync(temporary, 'wx', 0o600);
    try {
      fs.writeSync(handle, `${JSON.stringify(secrets, null, 2)}\n`);
      fs.fsyncSync(handle);
    } finally {
      fs.closeSync(handle);
    }
    // В отличие от rename, link не затирает файл, который успел появиться.
    fs.linkSync(temporary, file);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      return false;
    }
    throw cannotCreate(file, err);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export function resolveServerSecrets(env: Record<string, string | undefined>): ServerSecretsResult {
  if (NAMES.every((name) => isSet(env[name]))) {
    return { env, file: null, created: false };
  }
  const databaseFile = isSet(env.DATABASE_FILE) ? String(env.DATABASE_FILE).trim() : DEFAULT_DATABASE_FILE;
  const fresh = (): Secrets => ({
    JWT_SECRET: crypto.randomBytes(32).toString('hex'),
    IP_HASH_SALT: crypto.randomBytes(32).toString('hex')
  });
  // База в памяти исчезает вместе с процессом, ключам файл тоже не нужен.
  const inMemory = databaseFile === ':memory:';
  const file = inMemory ? null : path.join(path.dirname(path.resolve(databaseFile)), SECRETS_FILE_NAME);

  let created = false;
  let secrets = file ? readSecrets(file) : fresh();
  if (file && !secrets) {
    created = createSecrets(file, fresh());
    secrets = readSecrets(file);
  }
  if (!secrets) {
    // Например, на месте файла ссылка в никуда. С временным ключом сервер не запускается.
    throw new ConfigurationError([`Файл ключей ${file} не создаётся и не читается: удалите то, что лежит на его месте`]);
  }
  const merged = { ...env };
  for (const name of NAMES) {
    if (!isSet(env[name])) {
      merged[name] = secrets[name];
    }
  }
  return { env: merged, file, created };
}
