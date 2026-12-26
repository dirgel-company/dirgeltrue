/**
 * Ключ от зашифрованных копий базы.
 *
 *   node dist/cli/backup-key.js [--db файл] [--new]
 *
 * Создаёт пару ключей. Открытая часть остаётся рядом с базой и умеет только закрывать копии,
 * закрытая показывается ОДИН раз и на сервере не хранится. Если ключ уже есть, ничего не меняет;
 * --new заменяет его: прежние копии по-прежнему открываются только прежним ключом.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
import { readCliArg } from '../core/provisioning';
import { generateBackupKey, PUBLIC_KEY_FILE_NAME, readPublicKey } from '../core/sealed-backup';

function main(): number {
  dotenv.config({ quiet: true });
  const args = process.argv.slice(2);
  const dbFile = path.resolve(readCliArg(args, '--db') ?? process.env.DATABASE_FILE ?? 'data/dirgeltrue.db');
  const file = path.join(path.dirname(dbFile), PUBLIC_KEY_FILE_NAME);
  const replace = args.includes('--new');
  try {
    if (!replace && readPublicKey(file)) {
      console.log('Зашифрованные копии базы включены, ключ уже создан. Потеряли его? Создайте новый: backup-key с параметром --new');
      return 0;
    }
    const pair = generateBackupKey();
    const temporary = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(temporary, `${pair.publicKey.toString('base64url')}\n`, { flag: 'wx', mode: 0o600, flush: true });
      if (replace) {
        fs.renameSync(temporary, file);
      } else {
        // В отличие от rename, link не затирает ключ, который успел создать другой запуск.
        fs.linkSync(temporary, file);
      }
    } finally {
      fs.rmSync(temporary, { force: true });
    }
    const line = '='.repeat(72);
    console.log(`${line}
КЛЮЧ ОТ КОПИЙ БАЗЫ. Показывается один раз, сохраните его сейчас:

  ${pair.privateText}

Сервер каждый день сам делает зашифрованную копию базы, открыть её можно только этим ключом.
Храните ключ не на этом сервере: в менеджере паролей или на бумаге в сейфе.
Потеряете ключ — копии не откроет никто, даже DirgelTrue.
${line}`);
    return 0;
  } catch (err) {
    console.error(`Ключ от копий не создан: ${(err as Error).message}`);
    return 1;
  }
}

process.exit(main());
