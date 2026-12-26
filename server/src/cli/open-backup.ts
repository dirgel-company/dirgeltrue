/**
 * Расшифровывает копию базы.
 *
 *   node dist/cli/open-backup.js <копия.dtb> <новый файл.db>
 *
 * Ключ берётся из DT_BACKUP_KEY, а если её нет — спрашивается. В параметры его не пишут:
 * они видны другим пользователям компьютера и остаются в истории команд.
 */
import path from 'path';
import readline from 'readline';
import { Writable } from 'stream';
import { openFile, parsePrivateKey } from '../core/sealed-backup';

function askKey(): Promise<string> {
  return new Promise((resolve) => {
    process.stderr.write('Ключ от копий (не отображается при вводе): ');
    const silent = new Writable({ write: (_chunk, _encoding, done) => done() });
    const prompt = readline.createInterface({ input: process.stdin, output: silent, terminal: true });
    prompt.question('', (answer) => {
      prompt.close();
      process.stderr.write('\n');
      resolve(answer);
    });
  });
}

async function main(): Promise<number> {
  const [source, target] = process.argv.slice(2);
  if (!source || !target) {
    console.error('Использование: node dist/cli/open-backup.js <копия.dtb> <новый файл.db>');
    return 2;
  }
  let text = process.env.DT_BACKUP_KEY ?? '';
  if (!text && process.stdin.isTTY) {
    text = await askKey();
  }
  if (!text) {
    console.error('Нужен ключ от копий: он показан при установке и на сервере не хранится');
    return 1;
  }
  try {
    await openFile(path.resolve(source), path.resolve(target), parsePrivateKey(text));
    console.log('Копия расшифрована');
    return 0;
  } catch (err) {
    console.error((err as Error).message);
    return 1;
  }
}

void main().then((code) => process.exit(code));
