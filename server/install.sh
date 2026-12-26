#!/bin/sh
# Установка сервера DirgelTrue в контейнерах одной командой:
#   sh install.sh dt.company.ru            свой адрес в интернете или IP/имя внутренней сети
#   sh install.sh dt.company.ru internal   обычное имя, но сервер из интернета недоступен
# Готовую сборку скачивает, проверяет и передаёт сюда get.sh; из исходников сервер собирается на месте.
# Повторный запуск безопасен: сервер ненадолго перезапустится, а данные, ключи и сертификат сохранятся.
# Готовую сборку обновляет update.sh (он вызывает и этот файл), из исходников — git pull и этот файл.
set -eu
umask 077
STARTED="$(pwd)"
cd "$(dirname "$0")"
# Кто запустил установку из другой папки (get.sh), тому нужна подсказка: все команды ниже — для папки сервера.
FOLDER=""
[ "$STARTED" = "$(pwd)" ] || FOLDER="Сначала перейдите в папку сервера: cd \"$(pwd)\""
trap 'rm -f .env.new.local' EXIT
trap 'exit 1' HUP INT TERM

stop() { echo "$1" >&2; [ -z "$FOLDER" ] || echo "$FOLDER" >&2; exit 1; }
# Строка .env с этим именем, в том числе с отступом, пробелами вокруг «=» или словом export.
line() { printf '^[[:space:]]*\\(export[[:space:]][[:space:]]*\\)\\{0,1\\}%s[[:space:]]*=' "$1"; }
# saved <имя>: значение из .env без пояснения, кавычек, пробелов и переводов строк Windows.
saved() { if [ -f .env ]; then sed -n "s/#.*//; s/$(line "$1")//p" .env | tail -n 1 | tr -d " \t\r\"'" | tr 'A-Z' 'a-z'; fi; }
# save <имя> <значение>: .env заменяется целиком, прерванная запись его не испортит.
save() {
  cp -p .env .env.new.local
  if grep -q "$(line "$1")" .env; then sed "s/$(line "$1").*/$1=$2/" .env > .env.new.local
  else { cat .env; printf '\n%s=%s\n' "$1" "$2"; } > .env.new.local; fi
  mv .env.new.local .env
}

INSTALLED="$(saved DT_DOMAIN)"
DT_DOMAIN="$(printf '%s' "${1:-$INSTALLED}" | tr 'A-Z' 'a-z')"
DT_TLS="${2:-$(saved DT_TLS)}"
DT_TLS="${DT_TLS:-auto}"
export DT_DOMAIN DT_TLS
[ -n "$DT_DOMAIN" ] || stop "Укажите адрес сервера: sh install.sh dt.company.ru (или IP сервера)"
sh certs/make-root.sh check || exit 1
case "$DT_TLS" in auto|internal) ;; *) stop "Вид сертификата «$DT_TLS» не подходит: пишите internal или ничего" ;; esac
[ -z "$INSTALLED" ] || [ "$INSTALLED" = "$DT_DOMAIN" ] ||
  stop "Сервер уже настроен для адреса $INSTALLED. Чтобы сменить его, поправьте DT_DOMAIN в файле .env и запустите sh install.sh без адреса"

command -v docker >/dev/null 2>&1 || stop "Не найден Docker. Установите Docker Engine 26 или новее: https://docs.docker.com/engine/install/"
case "$(docker --version 2>/dev/null)" in *[Pp]odman*) stop "Это Podman, а нужен Docker Engine 26 или новее: https://docs.docker.com/engine/install/" ;; esac
VERSION="$(docker version -f '{{.Server.Version}}' 2>/dev/null)" ||
  stop "Docker не отвечает. Проверьте, что он запущен, и повторите от имени администратора: sudo sh install.sh $DT_DOMAIN${2:+ $2}"
case "${VERSION%%.*}" in
  ''|*[!0-9]*) stop "Не удалось узнать версию Docker («$VERSION»), нужна 26 или новее" ;;
esac
[ "${VERSION%%.*}" -ge 26 ] || stop "Docker $VERSION устарел, нужен 26 или новее"
docker compose version >/dev/null 2>&1 || stop "Не найден Docker Compose. Установите пакет docker-compose-plugin"

[ -f .env ] || cp .env.example .env
KEPT="Причина выше. Прежняя версия, если она была, продолжает работать."
if grep -q '^ *image: dirgeltrue/server:local' docker-compose.yml; then
  echo "Собираю сервер. В первый раз это занимает несколько минут."
  docker compose build || stop "Сборка не удалась. $KEPT"
else
  # Готовая сборка: образы уже загрузил get.sh.
  for IMAGE in $(sed -n 's/^ *image: \(dirgeltrue\/.*\)$/\1/p' docker-compose.yml); do
    # get.sh лежит папкой выше: общая подсказка о папке сервера здесь сбила бы.
    docker image inspect "$IMAGE" >/dev/null 2>&1 ||
      { FOLDER=""; stop "На компьютере нет образа $IMAGE. Запустите ещё раз get.sh, которым ставили сервер (рядом с папкой сервера, а не внутри): он загрузит образы"; }
  done
fi
# Прежние контейнеры и сеть убираются (данные в томах остаются): иначе сеть прежней версии
# сохранила бы выход в интернет, а Caddy ждал бы часами, прежде чем снова запросить сертификат.
docker compose down || stop "Прежние контейнеры не останавливаются, причина выше"
if ! docker compose up -d; then
  docker compose logs --no-log-prefix --tail 5 certs >&2 2>/dev/null || true
  # Дальше update.sh сам вернёт прежнюю версию, советы не нужны.
  [ -z "${DT_UPDATE:-}" ] || { echo "Новая версия не запустилась, причина выше." >&2; exit 1; }
  stop "Сервер не запустился и сейчас остановлен, данные целы. Причина выше. Если занят порт или подсеть, помогут советы в README.md, раздел «Если что-то уже занято». Затем запустите: sh install.sh $DT_DOMAIN${2:+ $2}"
fi
save DT_DOMAIN "$DT_DOMAIN"
save DT_TLS "$DT_TLS"

# Открывает панель по https изнутри и проверяет сертификат. Без CA подходит только общепризнанный.
PROBE='
const [domain] = process.argv.slice(1);
const { checkServerIdentity } = require("tls");
require("https").get({
  host: "caddy", path: "/login.html", headers: { host: domain }, ca: process.env.CA || undefined,
  servername: require("net").isIP(domain) ? "" : domain,
  checkServerIdentity: (_host, cert) => checkServerIdentity(domain, cert), signal: AbortSignal.timeout(5000)
}, (res) => process.exit(res.statusCode === 200 ? 0 : 1)).on("error", () => process.exit(1));'
probe() { docker compose exec -T -e CA="$1" dirgeltrue-server node -e "$PROBE" "$DT_DOMAIN" >/dev/null 2>&1; }

echo "Проверяю https."
ROOT="$(docker compose exec -T caddy cat /data/caddy/pki/authorities/local/root.crt 2>/dev/null || true)"
CERTIFICATE=""
TRIES=0
while [ -z "$CERTIFICATE" ] && [ "$TRIES" -lt 40 ]; do
  if [ -n "$ROOT" ] && probe "$ROOT"; then CERTIFICATE=internal
  elif probe ""; then CERTIFICATE=public
  else TRIES=$((TRIES + 1)); sleep 2; fi
done
[ -n "$CERTIFICATE" ] || [ -z "${DT_UPDATE:-}" ] || { echo "Новая версия не отвечает по https." >&2; exit 1; }
[ -n "$CERTIFICATE" ] || stop "Сервер запущен, но https://$DT_DOMAIN пока не открывается. Для адреса из интернета проверьте, что он указывает на этот сервер, а порты 80 и 443 доступны снаружи, затем повторите: sh install.sh. Если в адресе опечатка, поправьте DT_DOMAIN в файле .env. Причину покажет: docker compose logs dirgeltrue-server caddy"

echo
echo "Готово, сервер работает: https://$DT_DOMAIN"
echo "Откройте этот адрес с другого компьютера: так видно, что сеть до сервера пропускает."
echo
if [ -n "$FOLDER" ]; then
  echo "Всё дальше делается в папке сервера. $FOLDER"
  echo
fi
if [ "$CERTIFICATE" = internal ]; then
  printf '%s\n' "$ROOT" > dirgeltrue-root.crt
  chmod 644 dirgeltrue-root.crt
  echo "Сертификат внутренний. Поставьте файл dirgeltrue-root.crt на компьютеры сотрудников:"
  echo "README.md, раздел «Внутренний сертификат на компьютерах сотрудников»."
  echo
fi
# Ключ от ежедневных копий показывается один раз, при первой установке.
docker compose exec -T dirgeltrue-server node dist/cli/backup-key.js ||
  echo "Копии базы пока не делаются. Причина выше, что делать: docs/BACKUP.md" >&2
echo
echo "Проверить защиту сервера в любой момент: ${SUDO_USER:+sudo }sh check.sh"
echo
echo "Если компании ещё нет, создайте её. Ключ регистрации выдаёт DirgelTrue:"
# Кто ставил через sudo, тому и эта команда нужна с sudo.
echo "  ${SUDO_USER:+sudo }"'docker compose exec dirgeltrue-server node dist/cli/setup-company.js --db /app/data/dirgeltrue.db --company "Название" --admin логин --license-key КЛЮЧ'
