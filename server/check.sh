#!/bin/sh
# Проверяет защиту установленного сервера: sh check.sh (если ставили через sudo — sudo sh check.sh).
# Только смотрит: ничего не меняет, ничего не отправляет, секретов не печатает.
# Код 0: всё хорошо, 1: есть что исправить, 2: проверить не удалось.
set -u
cd "$(dirname "$0")" || exit 2

SERVER=dirgeltrue-server
CADDY=dirgeltrue-caddy
SUDO="${SUDO_USER:+sudo }"
GOOD=0
BAD=0
UNKNOWN=0
good() { GOOD=$((GOOD + 1)); echo "  хорошо     $1"; }
bad() { BAD=$((BAD + 1)); printf '  ИСПРАВИТЬ  %s\n             Что сделать: %s\n' "$1" "$2"; }
unknown() { UNKNOWN=$((UNKNOWN + 1)); echo "  НЕ ЯСНО    $1"; }
# verdict <как хорошо> <как плохо> <что сделать> <команда…>
verdict() { YES="$1"; NO="$2"; FIX="$3"; shift 3; if "$@"; then good "$YES"; else bad "$NO" "$FIX"; fi; }
# same <получили> <ждали>
same() { [ "$1" = "$2" ]; }
is_empty() { [ -z "$1" ]; }
off() { case "$(printf '%s' "$1" | tr 'A-Z' 'a-z')" in 1 | true | yes | on) return 1 ;; esac; }
look() { docker inspect -f "$2" "$1" 2>/dev/null; }
inside() { docker exec "$SERVER" sh -c "$1" 2>/dev/null; }
# Настройки контейнеров берутся не только из docker-compose.yml: лишний файл get.sh не убирает.
EXTRA=""
for FILE in docker-compose.override.yml docker-compose.override.yaml compose.override.yml compose.override.yaml compose.yml compose.yaml; do
  [ ! -e "$FILE" ] || EXTRA="$EXTRA, $FILE"
done
if grep -q '^[[:space:]]*\(export[[:space:]][[:space:]]*\)\{0,1\}COMPOSE_FILE[[:space:]]*=.' .env 2>/dev/null; then EXTRA="$EXTRA, строку COMPOSE_FILE в .env"; fi
if [ -s VERSION ]; then RESTORE="верните docker-compose.yml из сборки (${SUDO}sh get.sh рядом с папкой сервера)"
else RESTORE="верните прежний docker-compose.yml (git checkout docker-compose.yml)"; fi
[ -z "$EXTRA" ] || RESTORE="посмотрите и уберите то, что меняет настройки контейнеров: ${EXTRA#, }; затем $RESTORE"
REINSTALL="$RESTORE и запустите ${SUDO}sh install.sh. Настройки задаются в .env"

docker version >/dev/null 2>&1 || {
  echo "Docker не отвечает. Проверьте, что он запущен, и повторите: sudo sh check.sh" >&2
  exit 2
}
for BOX in "$SERVER" "$CADDY"; do
  [ "$(look "$BOX" '{{.State.Running}}')" = true ] || {
    echo "Не работает контейнер $BOX, проверять нечего. Запустите в этой папке ${SUDO}sh install.sh, причину покажет: ${SUDO}docker compose logs" >&2
    exit 2
  }
done
if [ -d .update ]; then
  bad "обновление прервалось и не закончено" "${SUDO}sh update.sh, затем повторите проверку"
fi

echo "Связь"
DOMAIN="$(look "$CADDY" '{{range .Config.Env}}{{println .}}{{end}}' | sed -n 's/^DT_DOMAIN=//p')"
# -q: личные настройки curl могли бы отключить проверку сертификата.
page() { curl -q -s --noproxy '*' --max-time 10 -o /dev/null -w '%{http_code}' --resolve "$DOMAIN:443:127.0.0.1" --resolve "$DOMAIN:80:127.0.0.1" "$@"; }
trusted() { [ "$(page "https://$DOMAIN/login.html")" = 200 ] || { [ -s dirgeltrue-root.crt ] && [ "$(page --cacert dirgeltrue-root.crt "https://$DOMAIN/login.html")" = 200 ]; }; }
if ! command -v curl >/dev/null 2>&1; then
  unknown "https не проверен: нет программы curl"
elif trusted; then
  good "https://$DOMAIN открывается, сертификат верный"
  if ! command -v openssl >/dev/null 2>&1; then
    unknown "срок сертификата не проверен: нет программы openssl"
  else
    CERT="$(openssl s_client -connect 127.0.0.1:443 -servername "$DOMAIN" </dev/null 2>/dev/null | openssl x509 2>/dev/null)"
    ISSUER="$(printf '%s\n' "$CERT" | openssl x509 -noout -issuer 2>/dev/null)"
    not_soon() { printf '%s\n' "$CERT" | openssl x509 -noout -checkend 604800 >/dev/null 2>&1; }
    case "$ISSUER" in
      '') unknown "срок сертификата не прочитан" ;;
      # Внутренний живёт полдня, Caddy выпускает его сам.
      *"Caddy Local Authority"*) good "сертификат внутренний, продлевается сам" ;;
      # Общепризнанный Caddy продлевает, когда остаётся треть срока. Осталась неделя — продлить не получается.
      *) verdict "сертификат продлевается" "сертификат кончается меньше чем через неделю и сам не продлился" \
        "проверьте, что порты 80 и 443 доступны из интернета; причину покажет ${SUDO}docker compose logs caddy" not_soon ;;
    esac
  fi
else
  bad "https://$DOMAIN не открывается с верным сертификатом" "${SUDO}sh install.sh, причину покажет ${SUDO}docker compose logs caddy"
fi
if command -v curl >/dev/null 2>&1; then
  verdict "без шифрования не пускает: http перенаправляет на https" "http не перенаправляет на https" "$REINSTALL" \
    same "$(page "http://$DOMAIN/login.html")" 308
fi
if PORTS="$(docker port "$SERVER" 2>/dev/null)"; then
  verdict "сервер закрыт от сети, посетителей принимает только Caddy" "порт сервера открыт в обход https" "$REINSTALL" is_empty "$PORTS"
else unknown "порты сервера не прочитаны"; fi
# Только IPv4: посетителей по IPv6 сервер видел бы под одним адресом, и лимит входа стал бы общим.
if PORTS="$(docker port "$CADDY" 2>/dev/null)"; then
  verdict "Caddy открывает только порты 80 и 443" "Caddy открывает лишние порты или принимает по IPv6" "$REINSTALL" \
    is_empty "$(printf '%s\n' "$PORTS" | grep -Ev '^(80/tcp -> [0-9.]+:80|443/(tcp|udp) -> [0-9.]+:443|)$')"
else unknown "порты Caddy не прочитаны"; fi
NETWORKS="$(look "$SERVER" '{{range $name, $_ := .NetworkSettings.Networks}}{{println $name}}{{end}}')"
OPEN=""
for NETWORK in $NETWORKS; do
  [ "$(docker network inspect -f '{{.Internal}}' "$NETWORK" 2>/dev/null)" = true ] || OPEN="$OPEN $NETWORK"
done
if [ -z "$NETWORKS" ]; then unknown "сети сервера не прочитаны"
else
  verdict "у сервера нет выхода в интернет: данные наружу не отправить" "у сервера есть выход в интернет через сеть$OPEN" \
    "${SUDO}sh install.sh; если не помогло, $REINSTALL" is_empty "$OPEN"
fi

# Чужим считается всё, кому видна база, сертификаты, внутренняя сеть или управление Docker: через том,
# через его папку на диске, через папку выше неё или через полный доступ (Privileged).
STORE="$(look "$SERVER" '{{range .Mounts}}{{if eq .Destination "/app/data"}}{{.Source}}{{end}}{{end}}')"
CERTS="$(look "$CADDY" '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Source}}{{end}}{{end}}')"
neighbours() {
  docker inspect -f '{{$who := printf "%s %s" .Name .Config.Image}}{{range $net, $_ := .NetworkSettings.Networks}}{{println $who "net" $net}}{{end}}{{println $who "net" .HostConfig.NetworkMode}}{{if .HostConfig.Privileged}}{{println $who "mount" "/"}}{{end}}{{range .Mounts}}{{println $who "mount" .Source}}{{end}}' "$@" 2>/dev/null
}
# foreign <data или docker>: имена чужих контейнеров.
foreign() {
  printf '%s\n' "$NEAR" | awk -v what="$1" -v own="/$SERVER /$CADDY" -v data="$STORE" -v certs="$CERTS" -v here="$(pwd -P)" -v nets=" $(printf '%s' "$NETWORKS" | tr '\n' ' ') container:$(look "$SERVER" '{{.Id}}') container:$(look "$CADDY" '{{.Id}}') container:$SERVER container:$CADDY " '
    function near(a, b) { sub(/\/$/, "", a); return index(b "/", a "/") == 1 || index(a "/", b "/") == 1 }
    NF < 4 || index(" " own " ", " " $1 " ") { next }
    {
      rest = $0; sub(/^[^ ]+ [^ ]+ [^ ]+ /, "", rest)
      if (what == "docker") hit = $3 == "mount" && (rest ~ /\/(docker|containerd)\.sock$/ || near(rest, "/var/run/docker.sock") || near(rest, "/run/docker.sock") || near(rest, "/run/containerd/containerd.sock") || near(rest, "/var/run/containerd/containerd.sock"))
      else if ($3 == "net") hit = index(nets, " " rest " ")
      # Сертификаты создаёт разовый контейнер certs, он тоже наш.
      else hit = near(rest, data) || near(rest, here) || (near(rest, certs) && $2 !~ /^dirgeltrue\/certs:/)
      if (hit && !seen[$1]++) printf "%s%s", (n++ ? " " : ""), substr($1, 2)
    }'
}
# Имена и номера контейнеров пробелов не содержат.
# shellcheck disable=SC2046
if [ -z "$NETWORKS" ] || [ -z "$STORE" ] || [ -z "$CERTS" ] || ! NEAR="$(neighbours $(docker ps -aq 2>/dev/null))" || [ -z "$NEAR" ]; then
  unknown "нет ли рядом чужих контейнеров, узнать не удалось"
else
  ALIEN="$(foreign data)"
  verdict "другим контейнерам база, папка сервера, сертификаты и внутренняя сеть не видны" \
    "база, папка сервера, сертификаты или внутренняя сеть видны посторонним контейнерам: $ALIEN" \
    "узнайте, кто и зачем их запустил. Лишний уберите: ${SUDO}docker rm -f ИМЯ. С -run- в имени это прерванная команда docker compose run, её тоже можно убрать. Нужному, например мониторингу, дайте только те папки, без которых он не работает" is_empty "$ALIEN"
  ALIEN="$(foreign docker)"
  verdict "другие контейнеры не управляют Docker" "контейнеры могут управлять Docker, а через него забрать всю базу: $ALIEN" \
    "если они не нужны, уберите: ${SUDO}docker rm -f ИМЯ. Нужному дайте меньше: без docker.sock, без Privileged и без доступа ко всему диску" is_empty "$ALIEN"
fi

echo "Контейнеры"
# locked <контейнер> <особые права> <куда можно писать>
locked() {
  WRONG=""
  # expect <что не так> <запрос> <ждали>
  expect() { [ "$(look "$BOX" "$2")" = "$3" ] || WRONG="$WRONG, $1"; }
  BOX="$1"
  expect "файлы программы можно изменить" '{{.HostConfig.ReadonlyRootfs}}' true
  expect "полный доступ к компьютеру" '{{.HostConfig.Privileged}}' false
  expect "особые права не сняты" '{{range .HostConfig.CapDrop}}{{.}}{{end}}' ALL
  expect "лишние особые права" '{{range .HostConfig.CapAdd}}{{.}} {{end}}' "$2"
  expect "ограничения безопасности изменены" '{{range .HostConfig.SecurityOpt}}{{.}} {{end}}' "no-new-privileges:true "
  expect "доступны лишние папки или устройства" '{{range .Mounts}}{{.Type}} {{.Destination}} {{end}}{{range .HostConfig.Devices}}{{.PathOnHost}}{{end}}' "volume $3 "
  expect "видны программы компьютера" '{{.HostConfig.PidMode}}{{if eq .HostConfig.IpcMode "host"}}host{{end}}{{if eq .HostConfig.NetworkMode "host"}}host{{end}}' ""
  # Другая команда запуска: в контейнере работала бы не наша программа.
  STARTS='{{json .Config.Entrypoint}}{{json .Config.Cmd}}'
  expect "изменена команда запуска" "$STARTS" "$(docker image inspect -f "$STARTS" "$(look "$BOX" '{{.Image}}')" 2>/dev/null || echo неизвестна)"
  expect "нет предела памяти или числа процессов" '{{if and .HostConfig.Memory .HostConfig.PidsLimit}}да{{end}}' да
  verdict "$BOX заперт" "$BOX заперт не полностью: ${WRONG#, }" "$REINSTALL" is_empty "$WRONG"
}
locked "$SERVER" "" /app/data
# Docker 28 и новее пишет это право с приставкой CAP_, более старый без неё.
case "$(look "$CADDY" '{{range .HostConfig.CapAdd}}{{.}} {{end}}')" in CAP_*) BIND="CAP_NET_BIND_SERVICE " ;; *) BIND="NET_BIND_SERVICE " ;; esac
locked "$CADDY" "$BIND" /data
verdict "сервер работает не от администратора" "сервер работает от администратора (root)" "$REINSTALL" \
  same "$(inside 'id -u')" 1000
if [ -s VERSION ]; then
  VERSION="$(cat VERSION)"
  STALE=""
  for NAME in server caddy; do
    [ "$(look "dirgeltrue-$NAME" '{{.Image}}')" = "$(docker image inspect -f '{{.Id}}' "dirgeltrue/$NAME:$VERSION" 2>/dev/null)" ] || STALE=1
  done
  verdict "работает установленная версия $VERSION" "работает не та программа, что установлена (версия $VERSION)" \
    "${SUDO}sh install.sh; если не помогло, ${SUDO}sh get.sh рядом с папкой сервера" is_empty "$STALE"
fi
DOCKER="$(docker version -f '{{.Server.Version}}' 2>/dev/null)"
case "${DOCKER%%.*}" in
  '' | *[!0-9]*) unknown "версия Docker не прочитана" ;;
  *) verdict "Docker $DOCKER" "Docker $DOCKER устарел: через него данные могли бы уйти в интернет" "обновите Docker до 26 или новее" [ "${DOCKER%%.*}" -ge 26 ] ;;
esac
# Docker сам предупреждает, если принимает команды по сети без проверки, на любом порту.
if WARNINGS="$(docker info -f '{{range .Warnings}}{{println .}}{{end}}' 2>/dev/null)"; then
  verdict "управление Docker в сеть не открыто" "Docker принимает команды по tcp без проверки: с ним можно забрать всю базу" \
    "уберите tcp:// из настроек Docker (/etc/docker/daemon.json и запуск dockerd)" is_empty "$(printf '%s\n' "$WARNINGS" | grep 'API is accessible')"
else unknown "не проверено, открыто ли управление Docker в сеть"; fi

echo "Настройки"
ENVIRONMENT="$(look "$SERVER" '{{range .Config.Env}}{{println .}}{{end}}')"
value() { printf '%s\n' "$ENVIRONMENT" | sed -n "s/^$1=//p" | tail -n 1; }
verdict "рабочий режим" "включён тестовый режим" "$REINSTALL" same "$(value NODE_ENV)" production
ADDRESSES="$(look "$CADDY" '{{range .NetworkSettings.Networks}}{{println .IPAddress}}{{end}}')"
from_caddy() { [ -n "$(value TRUST_PROXY)" ] && printf '%s\n' "$ADDRESSES" | grep -qxF "$(value TRUST_PROXY)"; }
verdict "адреса посетителей сервер узнаёт только от Caddy" "сервер верит адресам посетителей не только от Caddy (TRUST_PROXY): лимит входа можно обойти" "$REINSTALL" from_caddy
# extra <настройка> <что она открывает>
extra() {
  verdict "$1 выключена" "включена настройка $1: $2" "если она вам не нужна, уберите её из .env и запустите ${SUDO}sh install.sh" off "$(value "$1")"
}
extra REGISTRATION_ENABLED "создать компанию на сервере может любой, у кого есть ключ регистрации"
extra OAUTH_ENABLED "вход через Google и GitHub ещё не проверен"
extra BILLING_ENABLED "приём оплаты ещё не проверен"
extra LEGACY_IMPORT_ENABLED "при пустой базе сервер возьмёт учётные записи из старых файлов"
verdict "подробный журнал выключен" "включён подробный журнал: в нём больше сведений о людях, чем нужно" \
  "поставьте LOG_LEVEL=info в .env и запустите ${SUDO}sh install.sh" [ "$(value LOG_LEVEL)" != debug ]
if [ ! -e .env ]; then unknown "нет файла .env рядом с check.sh"
else
  private() { case "$(stat -c %a .env 2>/dev/null)" in *00) ;; *) return 1 ;; esac; }
  verdict "файл .env читает только владелец" "файл .env могут прочитать другие пользователи компьютера" "${SUDO}chmod 600 .env" private
fi
# -perm -002: писать может любой пользователь компьютера. Папку выше защищает и запрет трогать чужое (-1000).
WRITABLE="${SUDO}chmod -R o-w ."
if OPEN="$(find .. -maxdepth 0 -perm -002 ! -perm -1000 2>/dev/null && find . -maxdepth 2 ! -type l -perm -002 2>/dev/null)"; then
  case "$OPEN" in ..*) WRITABLE="$WRITABLE; для папки выше: sudo chmod o-w .." ;; esac
  verdict "файлы сервера чужие пользователи не изменят" "в папке сервера или выше может писать любой пользователь компьютера: $(printf '%s' "$OPEN" | tr '\n' ' ')" \
    "$WRITABLE" is_empty "$OPEN"
else unknown "права на папку сервера не прочитаны"; fi
verdict "ключи сервера читает только он сам" "файл с ключами сервера доступен другим" \
  "${SUDO}docker compose exec dirgeltrue-server chmod 600 /app/data/server-secrets.json" \
  same "$(inside '[ ! -e /app/data/server-secrets.json ] || stat -c %a /app/data/server-secrets.json || echo нет; echo да' | tr -d '\n' | sed 's/^600//')" да

echo "Копии базы"
if off "$(value DAILY_BACKUP_ENABLED)"; then
  bad "ежедневные копии выключены" "уберите DAILY_BACKUP_ENABLED из .env и запустите ${SUDO}sh install.sh"
elif ! inside '[ -s /app/data/backup-key.pub ]'; then
  bad "ежедневных копий нет: не создан ключ" "${SUDO}docker compose exec dirgeltrue-server node dist/cli/backup-key.js"
elif [ -n "$(inside 'find /app/data/encrypted-backups -name "dirgeltrue-*.dtb" -mmin -2880 | head -n 1')" ]; then
  good "зашифрованная копия сделана не больше двух суток назад"
else
  bad "зашифрованной копии за последние двое суток нет" \
    "если сервер запущен только что, повторите через несколько минут; причину покажет ${SUDO}docker compose logs dirgeltrue-server"
fi
if off "$(value MIGRATION_BACKUP)"; then
  bad "копия перед изменением базы выключена" "уберите MIGRATION_BACKUP из .env и запустите ${SUDO}sh install.sh"
fi
# Любая база, кроме рабочей. Папку .backup-work-* первый час не считаем: копия может делаться сейчас.
PLAIN="$(inside 'cd /app/data && find . \( -name "*.db*" -o -name "*.sqlite*" \) ! -name "*.used" ! -path ./dirgeltrue.db ! -path ./dirgeltrue.db-wal ! -path ./dirgeltrue.db-shm ! -path ./dirgeltrue.db-journal ! \( -path "./.backup-work-*" -mmin -60 \) && echo конец')"
leftovers() {
  FOUND="$(printf '%s\n' "$PLAIN" | sed '$d; s|^\./||; s|^backups/|backups:|; s|/.*||; s|^backups:|backups/|' | sort -u | tr '\n' ' ')"
  verdict "лишних открытых копий базы на сервере нет" "на сервере лежат открытые копии базы: $FOUND" \
    "проверьте, что в панели все данные на месте. Тогда удалите их: ${SUDO}docker compose exec dirgeltrue-server rm -r /app/data/ИМЯ" is_empty "$FOUND"
}
# Рабочую базу перенесли: среди «лишних» была бы она сама, удалять ничего не предлагаем.
if [ "$(value DATABASE_FILE)" != /app/data/dirgeltrue.db ]; then
  bad "рабочая база лежит не на своём месте (DATABASE_FILE), её копии и обновление под вопросом" "ничего не удаляйте. Верните DATABASE_FILE как было до изменения, вместе с файлом базы"
else case "$PLAIN" in
  # Среди них может быть единственная копия прежней базы: сначала заканчивают обновление, о нём сказано выше.
  *конец) [ -d .update ] || leftovers ;;
  *) unknown "открытые копии базы: папка не прочитана" ;;
esac; fi
# Копии нужно место под две базы и ещё 100 МБ (docs/BACKUP.md).
SPACE="$(inside 'cd /app/data && echo "$(df -Pk . | awk "NR == 2 { print \$4 }") $(du -k dirgeltrue.db | cut -f 1)"')"
case "$SPACE" in
  *[!0-9\ ]* | '' | ' '* | *' ') unknown "место на диске не прочитано" ;;
  *) verdict "места на диске хватает: свободно $((${SPACE% *} / 1024)) МБ" "места на диске мало: свободно $((${SPACE% *} / 1024)) МБ" \
    "освободите место, иначе копии перестанут делаться, а потом остановится и сервер" [ "${SPACE% *}" -gt $((2 * ${SPACE#* } + 102400)) ] ;;
esac

cat <<TEXT

Проверьте сами, отсюда этого не видно:
  - ключ от копий хранится не на этом сервере;
  - копии регулярно забираются на другой компьютер (docs/BACKUP.md);
  - диск сервера зашифрован средствами системы: сама база не зашифрована;
  - программы вне контейнеров и другие контейнеры на этом компьютере вам известны;
  - система и Docker обновляются, лишних людей с доступом к серверу нет.

TEXT
[ "$UNKNOWN" -eq 0 ] || echo "Не удалось проверить: $UNKNOWN."
if [ "$BAD" -gt 0 ]; then
  echo "Нужно исправить: $BAD. Остальное хорошо: $GOOD."
  exit 1
fi
if [ "$UNKNOWN" -gt 0 ]; then
  echo "Плохого не найдено, но проверено не всё."
  exit 2
fi
echo "Всё хорошо, проверок: $GOOD."
