#!/bin/sh
# Скачивает готовую сборку сервера DirgelTrue, проверяет подпись и ставит:
#   sh get.sh dt.company.ru            адрес и второе слово те же, что у install.sh
#   sh get.sh                          обновить уже установленный сервер
# Сборка без нашей подписи или изменённая по дороге не ставится.
# Другой источник: DT_FROM=https://… или папка с заранее скачанными файлами, DT_FROM=/путь.
set -eu
umask 077

# Открытый ключ выпусков. Закрытый есть только у владельца DirgelTrue.
PUBLIC_KEY='MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEz+v7EKsKJD8MhyeynqBcR296SaS2hsP0tq1lqBYWx4j7jPvwSpMTUc6UjQ//9ewmy7ut/P4qW98SowcHomE5WA=='
FROM="${DT_FROM:-https://github.com/dirgel-company/dirgeltrue/releases/latest/download}"
TARGET=dirgeltrue-server

stop() { echo "$1" >&2; exit 1; }

# fetch <файл> <что это> <параметр curl>
fetch() {
  case "$FROM" in
    https://*) curl -fL --proto '=https' --proto-redir '=https' --retry 3 "$3" -o "$WORK/$1" "$FROM/$1" ;;
    /*) cp "$FROM/$1" "$WORK/$1" ;;
    *) stop "DT_FROM: нужен адрес https:// или полный путь к папке" ;;
  esac || stop "Не удалось получить $1 ($2) из $FROM"
}

# older <a> <b>: версия a меньше b.
older() {
  awk -v a="$1" -v b="$2" 'BEGIN {
    split(a, x, "."); split(b, y, ".")
    for (i = 1; i <= 3; i++) if (x[i] + 0 != y[i] + 0) exit !(x[i] + 0 < y[i] + 0)
    exit 1
  }'
}

# Всё внутри функции: файл, скачанный не до конца, ничего не выполнит.
main() {
  [ -n "$PUBLIC_KEY" ] || stop "В этом файле нет ключа выпусков. Скачайте get.sh заново с сайта DirgelTrue"
  [ "$(uname -s) $(uname -m)" = "Linux x86_64" ] || stop "Готовая сборка есть только для Linux x86_64"
  for TOOL in curl openssl tar awk; do
    command -v "$TOOL" >/dev/null 2>&1 || stop "Не найдена программа $TOOL, установите её"
  done
  # До скачивания: сборка большая, а без Docker она не нужна.
  docker version >/dev/null 2>&1 ||
    stop "Docker не найден или не отвечает. Нужен запущенный Docker Engine 26 или новее: https://docs.docker.com/engine/install/. Если он есть, повторите от имени администратора: sudo ${DT_FROM:+env DT_FROM=\"$DT_FROM\" }sh get.sh${1:+ $1}${2:+ $2}"
  [ ! -f install.sh ] || [ ! -f docker-compose.yml ] ||
    stop "Это сама папка сервера. Запустите get.sh папкой выше: cd .."
  INSTALLED=""
  if [ -e "$TARGET/VERSION" ]; then
    INSTALLED="$(sed -n 's/^\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\)[[:space:]]*$/\1/p' "$TARGET/VERSION")"
    [ -n "$INSTALLED" ] || stop "Не читается $TARGET/VERSION: не с чем сравнить версию. Удалите этот файл, если уверены, что ставите выпуск не старее нынешнего"
  fi
  WORK="$(mktemp -d "$PWD/.dirgeltrue-get.XXXXXX")"
  trap 'rm -rf "${WORK:?}"' EXIT
  trap 'exit 1' HUP INT TERM

  echo "Проверяю выпуск: $FROM"
  fetch release.txt "описание выпуска" -sS
  fetch release.txt.sig "подпись" -sS
  printf -- '-----BEGIN PUBLIC KEY-----\n%s\n-----END PUBLIC KEY-----\n' "$PUBLIC_KEY" | fold -w 64 > "$WORK/key.pem"
  openssl dgst -sha256 -verify "$WORK/key.pem" -signature "$WORK/release.txt.sig" "$WORK/release.txt" >/dev/null 2>&1 ||
    stop "Подпись не подходит: это не выпуск DirgelTrue. Ничего не установлено"
  # Дальше используется только подписанное.
  VERSION="$(sed -n 's/^version \([0-9]*\.[0-9]*\.[0-9]*\)$/\1/p' "$WORK/release.txt")"
  FILE="$(sed -n 's/^file \(dirgeltrue-server-[0-9.]*-linux-amd64\.tar\.gz\)$/\1/p' "$WORK/release.txt")"
  SHA="$(sed -n 's/^sha256 \([0-9a-f]\{64\}\)$/\1/p' "$WORK/release.txt")"
  [ -n "$VERSION" ] && [ -n "$FILE" ] && [ -n "$SHA" ] || stop "Описание выпуска не читается, скачайте get.sh заново"
  # Старый выпуск подписан тоже: под видом обновления могли бы вернуть версию с известной дырой.
  if [ -n "$INSTALLED" ] && older "$VERSION" "$INSTALLED"; then
    stop "Предлагается версия $VERSION, а установлена $INSTALLED, новее. Ничего не изменено"
  fi

  fetch "$FILE" "сборка" -#
  [ "$(openssl dgst -sha256 -r "$WORK/$FILE" | cut -d ' ' -f 1)" = "$SHA" ] ||
    stop "Файл сборки изменён или скачан не полностью. Ничего не установлено"

  cat <<TEXT
Подпись верна: DirgelTrue $VERSION.

Что ставится: папка $PWD/$TARGET и три контейнера Docker:
  сервер, Caddy (принимает https) и разовая программа, которая создаёт внутренний сертификат.
Куда ходит в сеть:
  установка больше ничего не скачивает;
  сервер выхода в интернет не имеет, данные остаются на этом компьютере;
  Caddy для адреса из интернета получает и продлевает сертификат у Let's Encrypt (или ZeroSSL).
Какие порты открываются: 80 и 443 (443 ещё и по udp).

TEXT
  tar -C "$WORK" -xzf "$WORK/$FILE" || stop "Сборка не распаковалась, проверьте место на диске. Ничего не установлено"
  NEW="$WORK/dirgeltrue-server"
  echo "Загружаю образы."
  # Сначала образы: не поместятся, прежняя версия останется целой вместе со своими файлами.
  docker load -q -i "$NEW/images.tar.gz" >/dev/null || stop "Образы не загрузились, причина выше. Ничего не изменено"
  rm "${NEW:?}/images.tar.gz"
  # Секретов в сборке нет. Папку, поставленную через sudo, должны читать и обычные пользователи.
  umask 022
  mkdir -p "$TARGET"
  # Не exec: прерывание сначала отрабатывает update.sh, и лишь потом здесь убирается скачанное.
  sh "$NEW/update.sh" "$PWD/$TARGET" "$@"
}

main "$@"
