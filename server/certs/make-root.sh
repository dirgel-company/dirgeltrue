#!/bin/sh
# Создаёт внутренний центр сертификации, который годится только для DT_DOMAIN.
#
# Caddy умеет создать его сам, но без ограничений: украденным ключом можно было бы подделать
# любой сайт для компьютеров, где этот сертификат установлен. Здесь адрес записан в сам
# сертификат (nameConstraints), а применять его можно только для сайтов (serverAuth).
#
# Повторный запуск ничего не меняет. Если сменился DT_DOMAIN, создаётся новый центр:
# старый для нового адреса не годится, сертификат сотрудникам ставят заново.
set -eu
umask 077

DATA="${CA_DATA_DIR:-/data/caddy}"
DIR="$DATA/pki/authorities/local"
DOMAIN="$(printf '%s' "${DT_DOMAIN:-}" | tr 'A-Z' 'a-z')"

refuse() {
  echo "DT_DOMAIN=«$DOMAIN» не подходит: $1" >&2
  echo "Нужен один адрес без https:// и порта: dt.company.ru, dt.company.internal или IP сервера" >&2
  exit 1
}

# Проверяется вся строка сразу, поэтому перевод строки, пробел или вторая запись не пройдут.
[ -n "$DOMAIN" ] || refuse "адрес не задан"
[ "${#DOMAIN}" -le 253 ] || refuse "слишком длинный"
case "$DOMAIN" in
  *[!a-z0-9.-]*) refuse "лишние знаки (адрес русскими буквами запишите в виде xn--…)" ;;
  .*|-*|*.|*-|*..*|*.-*|*-.*) refuse "лишняя точка или дефис" ;;
esac
case "${DOMAIN##*.}" in
  *[!0-9]*)
    # Имя: разрешено оно и его поддомены, IP-адреса запрещены все.
    LIMITS="permitted;DNS:$DOMAIN,excluded;IP:0.0.0.0/0.0.0.0,excluded;IP:0:0:0:0:0:0:0:0/0:0:0:0:0:0:0:0" ;;
  *)
    # IP: разрешён только он. Имена закрыты тем, что разрешено одно несуществующее.
    echo "$DOMAIN" | grep -Eqx '((25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])\.){3}(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])' || refuse "это не IP-адрес"
    LIMITS="permitted;IP:$DOMAIN/255.255.255.255,permitted;DNS:dirgeltrue.invalid" ;;
esac

# Установщик (install.sh) проверяет этим же кодом адрес до сборки.
[ "${1:-}" != check ] || exit 0

# Отметка пишется последней: прерванный запуск начнётся сначала.
MARK="$DIR/dirgeltrue-domain"
if [ -s "$DIR/root.crt" ] && [ -s "$DIR/root.key" ] && [ "$(cat "$MARK" 2>/dev/null || true)" = "$DOMAIN" ]; then
  echo "Внутренний сертификат для $DOMAIN уже есть"
  exit 0
fi

# Всё, что подписал прежний центр, вместе с ним становится негодным.
rm -rf "$DIR" "$DATA/certificates/local"
mkdir -p "$DIR"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

cat > "$WORK/ca.cnf" <<CNF
[req]
distinguished_name = dn
prompt = no
[dn]
CN = DirgelTrue internal CA $(openssl rand -hex 4)
[ca]
basicConstraints = critical,CA:TRUE,pathlen:1
keyUsage = critical,keyCertSign,cRLSign
extendedKeyUsage = serverAuth
subjectKeyIdentifier = hash
nameConstraints = critical,$LIMITS
CNF

openssl ecparam -name prime256v1 -genkey -noout -out "$DIR/root.key"
openssl req -x509 -new -key "$DIR/root.key" -sha256 -days 3650 -config "$WORK/ca.cnf" -extensions ca -out "$DIR/root.crt"
printf '%s' "$DOMAIN" > "$MARK"
echo "Создан внутренний сертификат для $DOMAIN"
