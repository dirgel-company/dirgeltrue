#!/bin/sh
# Восстановление базы из копии в установке с Docker:
#   sh restore.sh dirgeltrue-20261017T031500000Z.dtb   зашифрованная копия, команда спросит ключ
#   sh restore.sh dirgeltrue-20261017T031500000Z.db    обычная копия
# Сервер на это время останавливается. Если копия не подходит, он продолжит работу с прежней базой.
set -eu
umask 077

stop() { echo "$1" >&2; exit 1; }
[ "$#" -eq 1 ] || stop "Укажите файл копии: sh restore.sh dirgeltrue-….dtb"
[ -f "$1" ] && [ -r "$1" ] || stop "Файл не найден или не читается: $1"
exec 3< "$1"

if [ "$(head -c 9 "$1" | tr -d '\0')" = DTBACKUP1 ] && [ -z "${DT_BACKUP_KEY:-}" ]; then
  [ -t 0 ] || stop "Копия зашифрована. Запустите команду в терминале: она спросит ключ"
  trap 'stty echo' EXIT
  trap 'exit 1' HUP INT TERM
  printf 'Ключ от копий (не отображается при вводе): ' >&2
  stty -echo
  read -r DT_BACKUP_KEY || true
  stty echo
  echo >&2
  trap - EXIT HUP INT TERM
fi
cd "$(dirname "$0")"
interrupted() {
  trap '' HUP INT TERM
  docker compose up -d || stop "Прервано. База не изменена, но сервер не запустился: docker compose up -d"
  stop "Прервано. База не изменена, сервер снова работает."
}
trap interrupted HUP INT TERM
docker compose stop dirgeltrue-server
# Дальше прерывание получает контейнер: он возвращает прежнюю базу, а мы дожидаемся итога.
trap : HUP INT TERM
CODE=0
# Ключ идёт первой строкой входа: параметры и настройки контейнера видны через docker inspect.
{ printf '%s\n' "${DT_BACKUP_KEY:-}"; cat <&3; } |
  docker compose run --rm -T dirgeltrue-server sh /app/restore.sh --key || CODE=$?
case "$CODE" in
  0 | 1) ;;
  3) exit 3 ;;
  *) stop "Восстановление оборвалось (код $CODE), сервер остановлен. Запустите эту же команду ещё раз.
Передумали восстанавливать: сначала найдите прежнюю базу, docs/BACKUP.md, раздел «В Docker»." ;;
esac
docker compose up -d || stop "Сервер не запустился. Запустите: docker compose up -d"
[ "$CODE" -eq 0 ] || stop "База не восстановлена, причина выше. Сервер снова работает с прежней базой."
echo "Готово. Проверьте вход тимлида."
