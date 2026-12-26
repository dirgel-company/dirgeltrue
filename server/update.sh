#!/bin/sh
# Ставит сборку, которую скачал и проверил get.sh. Если сервер уже стоит, это обновление:
# запоминает базу и прежнюю версию и сам возвращает их, если новая не заработала.
# В папке сервера, если обновление прервалось (например, отключилось питание):
#   sh update.sh         закончить его
#   sh update.sh back    вернуть прежнюю версию и базу, какой она была перед обновлением
#   sh update.sh keep    оставить новую версию и нынешнюю базу
#
# Пока обновление не закончено, в папке сервера есть .update:
#   old, new   файлы прежней и новой версии: из них back и keep собирают папку целиком
#   image      образ, на котором сервер работал
#   id         номер обновления. База запоминается в томе как before-update-<id>.db, поэтому копию
#              от другого обновления это никогда не возьмёт. Рядом с ней запущенный сервер кладёт
#              <копия>.used: он мог принять данные
#   replaced   новые файлы начали ставить. До этого базу меняла только прежняя версия, она и нужна
#   good       решено оставить новую версию
set -eu
umask 022

stop() { echo "$1" >&2; exit 1; }
# apart: дальше закрытое окно и Ctrl+C работу не обрывают. Запрет из trap действует на cp и mv, но не
# на docker: тот ставит свой обработчик, поэтому его команды идут в отдельном сеансе.
APART=""
apart() {
  trap '' HUP INT TERM PIPE
  if command -v setsid >/dev/null 2>&1; then APART=1; fi
}
docker() { if [ -n "$APART" ]; then setsid docker "$@"; else command docker "$@"; fi; }
# https_open: панель открывается через Caddy с верным сертификатом, как этого требует и install.sh.
https_open() { [ -n "$DOMAIN" ] && { page || { [ -s dirgeltrue-root.crt ] && page --cacert dirgeltrue-root.crt; }; }; }
page() { curl -sf --noproxy '*' --max-time 10 -o /dev/null --resolve "$DOMAIN:443:127.0.0.1" "$@" "https://$DOMAIN/login.html"; }
# server_ok: сам сервер отвечает и читает базу.
server_ok() {
  docker compose exec -T dirgeltrue-server wget -qO- http://127.0.0.1:3000/health 2>/dev/null | grep -q '"status":"ok"'
}
# wait_for <сколько раз> <проверка>
wait_for() {
  LEFT="$1"
  until "$2"; do
    LEFT=$((LEFT - 1))
    [ "$LEFT" -gt 0 ] || return 1
    sleep 2
  done
}
domain() { docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' dirgeltrue-caddy 2>/dev/null | sed -n 's/^DT_DOMAIN=//p' || true; }
# server_image <папка>: образ сервера в её docker-compose.yml.
server_image() { sed -n 's/^ *image: \(dirgeltrue\/server:.*\)$/\1/p' "$1/docker-compose.yml"; }
running_image() { docker inspect -f '{{.Config.Image}}' dirgeltrue-server 2>/dev/null; }
runs_old() { [ "$(running_image)" = "$(cat .update/image)" ]; }
in_data() { docker compose run --rm --no-deps -T dirgeltrue-server "$@"; }
# volume <команда>: действие с базой, сервер остановлен. Сценарий из новой сборки годится и для прежнего образа.
volume() { in_data sh -s "$1" "$(cat .update/id)" < .update/new/update-data.sh; }
version() { cat "$1/VERSION" 2>/dev/null || echo "без номера"; }

# put <папка>: её файлы ложатся поверх нынешних. Сначала всё копируется рядом, на место файл встаёт
# переименованием: нехватка места или отключение питания не оставит обрезанный docker-compose.yml.
put() {
  rm -rf .put && cp -Rp "$1" .put && sync || return 1
  for FILE in $(ls -A .put); do
    case "$FILE" in docker-compose.yml | VERSION) continue ;; esac
    # Обновление .env не меняет: нынешний новее запомненного, если его правили после обрыва.
    if [ "$FILE" = .env ] && [ -s .env ]; then continue; fi
    if [ -d ".put/$FILE" ]; then cp -Rp ".put/$FILE" . || return 1; else mv -f ".put/$FILE" . || return 1; fi
  done
  mv -f .put/docker-compose.yml . || return 1
  if [ -e .put/VERSION ]; then mv -f .put/VERSION . || return 1; else rm -f VERSION; fi
  rm -rf .put
}

# one_off <q или qa> [отбор]: работающие или все разовые контейнеры (compose run), оставшиеся от прерванной команды.
# Они могут ещё менять базу, а compose down их не убирает. Ищем без compose: его файл может быть испорчен.
one_off() { docker ps "-$@" --filter label=com.docker.compose.oneoff=True --filter label=com.docker.compose.service=dirgeltrue-server; }
# Мешает только работающий: остановленный базу не изменит, даже если docker его не удаляет.
no_one_off() {
  for ONE in $(one_off qa); do docker rm -f "$ONE" >/dev/null 2>&1 || true; done
  REST="$(one_off q)" && [ -z "$REST" ]
}
sweep() { wait_for 15 no_one_off || { echo "Docker не отвечает или не останавливает контейнер прерванного обновления, его покажет: ${SUDO}docker ps. Данные целы. Когда причина устранена, запустите в папке $(pwd): ${SUDO}sh update.sh" >&2; return 1; }; }

# halt: останавливает сервер, конец его журнала остаётся в update-error.log.
halt() {
  (umask 077; docker compose logs --no-color --tail 200 >> update-error.log 2>&1) || true
  # Второй раз — на случай, если прерванная команда успела создать контейнер в последний миг.
  sweep && docker compose down && sweep
}

# finished: обновление закончено. Удаление идёт по одному файлу, поэтому сначала папка перестаёт называться .update.
finished() {
  # Работающий здесь — чья-то живая команда, советовать удалить его нельзя.
  for ONE in $(one_off qa --filter status=exited --filter status=created --filter status=dead); do echo "Остался остановленный контейнер, он ничему не мешает. Удалить: ${SUDO}docker rm -f $ONE" >&2; done
  sync; mv .update .update-done && rm -rf .update-done
}

# drop_copy: запомненная база больше не нужна.
drop_copy() {
  COPY="/app/data/before-update-$(cat .update/id).db"
  docker compose exec -T dirgeltrue-server rm -f "$COPY" "$COPY.part" "$COPY.used" 2>/dev/null ||
    echo "В томе данных осталась открытая копия базы: $COPY. Когда сервер заработает и всё окажется на месте, удалите её в папке $(pwd): ${SUDO}docker compose exec dirgeltrue-server rm $COPY" >&2
}

choice() {
  echo "$1 Выберите сами, в папке $(pwd):
  ${SUDO}sh update.sh back    вернуть прежнюю версию и базу, какой она была перед обновлением
  ${SUDO}sh update.sh keep    оставить новую версию и нынешнюю базу, затем можно поставить исправленную версию" >&2
}

# back: прежняя версия и прежняя база. Прерванный возврат можно повторить.
# Сначала файлы, потом база: запустят сервер посередине — прежняя версия чужую базу не изменит.
back() {
  echo "Возвращаю прежнюю версию и прежнюю базу, не закрывайте окно." >&2
  halt && if [ -e .update/replaced ]; then
    { volume clear || true; } && put .update/old && volume back
  else put .update/old; fi && docker compose up -d ||
    { echo "Вернуть прежнюю версию не получилось, причина выше. Данные целы. Когда причина устранена, запустите в папке $(pwd): ${SUDO}sh update.sh back. Если написано No such image: docs/BACKUP.md, «Нет образа нынешней версии»" >&2; return 1; }
  wait_for 40 server_ok || true
  [ -e .update/replaced ] || drop_copy
  finished || return 1
  if server_ok && { [ -z "$WORKED" ] || wait_for 20 https_open; }; then
    echo "Снова работает прежняя версия ($(version .)), данные на месте." >&2
  else
    echo "Прежняя версия ($(version .)) и данные возвращены, но сервер не отвечает. Причину покажет: ${SUDO}docker compose logs" >&2
  fi
  echo "Почему не заработала новая: $(pwd)/update-error.log" >&2
}

# keep [running]: новая версия остаётся вместе с нынешней базой. Прежняя хранится одна, её образы тоже.
keep() {
  touch .update/good && sync && put .update/new || return 1
  [ "${1:-}" = running ] || echo "Остаётся нынешняя база. Если до этого начинали возврат, база новой версии лежит в томе данных, в папке failed-update-<время>."
  if [ "${1:-}" != running ]; then
    # Запускаем заново: прежние контейнеры и сеть могли остаться от другой версии.
    docker compose down && docker compose up -d && wait_for 15 server_ok || true
  fi
  drop_copy
  if [ -d .update/old ] && [ "$(version .update/old)" != "$(version .)" ]; then
    rm -rf previous && rm -f .update/old/.env && mv .update/old previous ||
      echo "Файлы прежней версии не сохранились в папке previous" >&2
  fi
  finished || return 1
  # Образы нынешней, прежней и устанавливаемой версий остаются, остальные занимали бы место.
  for IMAGE in $(docker images --format '{{.Repository}}:{{.Tag}}'); do
    case "$IMAGE" in
      *:local | *":$(version .)" | *":$(version previous)" | *":$(version "$NEW")") ;;
      dirgeltrue/server:* | dirgeltrue/caddy:* | dirgeltrue/certs:*) docker rmi "$IMAGE" >/dev/null 2>&1 || true ;;
    esac
  done
}

# resume <back, keep или ничего>: приводит прерванное обновление к одному из двух итогов.
resume() {
  echo "Прошлое обновление прервалось, сначала заканчиваю его. Это не прерывается, не закрывайте окно."
  apart
  sweep || return 1
  if [ -e .update/good ]; then
    keep || return 1
    [ "$1" != back ] || { echo "Новая версия уже была принята, поэтому возврат сделан не был. Как вернуться к прежней: docs/BACKUP.md, «Вернуться к прежней версии»" >&2; return 1; }
    return 0
  fi
  if [ -n "$1" ]; then "$1"; return; fi
  if ! server_ok; then
    if [ ! -e .update/replaced ]; then back; return; fi
    halt || return 1
    USED="$(volume state)" || { choice "Не удалось узнать, принимала ли новая версия данные, причина выше."; return 1; }
    # Сервер после обрыва не запускали: терять нечего.
    if [ "$USED" != used ]; then back; return; fi
    # Он мог неделю работать и принимать данные: молча вернуть прежнюю базу нельзя.
    { docker compose up -d && wait_for 15 server_ok; } ||
      { choice "После обновления сервер уже запускали, и он мог принять данные, а сейчас он не отвечает."; return 1; }
  fi
  # Сервер работает, значит, и база нужна та, с которой он работает.
  if runs_old; then put .update/old && drop_copy && finished; else keep running; fi
}

finish() {
  CODE=$?
  # Повторное прерывание и закрытое окно не должны остановить возврат на полпути.
  apart
  set +e
  if [ -n "$CHANGED" ]; then
    # Прервать могли команду, чей вывод шёл в файл: дальше снова пишем на экран (8).
    # Окно закрыли — писать некуда, а возврат нужен.
    { echo >&8; } 2>/dev/null || exec 8>/dev/null
    exec >&8 2>&8
    back
    CODE=1
  else
    # Недоделанная копия прежних файлов: в ней .env.
    rm -rf .update-part
  fi
  exit "$CODE"
}

# Всё внутри функции: обновление заменяет и этот файл.
main() {
  STARTED="$(pwd)"
  NEW="$(CDPATH='' cd "$(dirname "$0")" && pwd)"
  ACTION=""
  case "${1:-}" in
    '') cd "$NEW" ;;
    back | keep) ACTION="$1"; cd "$NEW" ;;
    *) CDPATH='' cd "$1"; shift ;;
  esac
  TARGET="$(pwd)"
  SUDO="${SUDO_USER:+sudo }"
  CHANGED=""
  WORKED=""
  # Папку .update, созданную через sudo, обычный пользователь не прочитает и решил бы, что её нет.
  [ ! -d .update ] || [ -w .update ] || stop "Нужны права администратора: sudo sh update.sh${ACTION:+ $ACTION}"
  # Второе обновление рядом приняло бы идущее за прерванное.
  if command -v flock >/dev/null 2>&1; then
    exec 9< .
    flock -n 9 || stop "Обновление уже идёт в другом окне"
  fi
  exec 8>&2
  trap finish EXIT
  trap 'exit 1' HUP INT TERM PIPE
  # Остатки обрыва в самом начале и в самом конце: обновление либо не началось, либо закончилось.
  rm -rf .update-part .update-done .put || stop "Нужны права администратора: sudo sh update.sh${ACTION:+ $ACTION}"

  if [ -d .update ]; then
    resume "$ACTION" || exit 1
    if [ "$NEW" = "$TARGET" ]; then
      DOMAIN="$(domain)"
      wait_for 5 server_ok || stop "Стоит версия $(version .), но сервер не отвечает. Причину покажет: ${SUDO}docker compose logs"
      wait_for 5 https_open || stop "Версия $(version .) работает, но https не открывается. Запустите: ${SUDO}sh install.sh"
      echo "Готово, работает версия $(version .)."
      exit 0
    fi
    # Дальше новое обновление: его снова можно остановить.
    APART=""
    trap 'exit 1' HUP INT TERM PIPE
  fi
  [ "$NEW" != "$TARGET" ] || stop "Прерванного обновления нет. Обновляют сервер командой sh get.sh, она лежит рядом с папкой сервера"

  # Адрес записан после первого удачного запуска. До него возвращать нечего.
  if ! grep -q '^DT_DOMAIN=.' .env 2>/dev/null; then
    put "$NEW" || stop "Файлы не скопировались в $TARGET, проверьте место и права, затем повторите"
    cd "$STARTED"
    sh "$TARGET/install.sh" "$@"
    exit 0
  fi

  # Всё, что можно проверить, проверяется, пока сервер работает.
  DOMAIN="$(domain)"
  ASKED="$(printf '%s' "${1:-}" | tr 'A-Z' 'a-z')"
  [ -z "$ASKED" ] || [ -z "$DOMAIN" ] || [ "$ASKED" = "$DOMAIN" ] ||
    stop "Сервер работает на адресе $DOMAIN, а не $ASKED. Чтобы обновить его, запустите sh get.sh без адреса. Ничего не изменено"
  docker image inspect "$(server_image "$NEW")" >/dev/null 2>&1 || stop "Нет образа новой версии, запустите sh get.sh ещё раз. Ничего не изменено"
  if wait_for 5 https_open; then WORKED=1; fi
  OLD_IMAGE="$(running_image || server_image .)"
  # Возврату нужны все образы, а чистка Docker убирает и образ certs: его контейнер давно завершился.
  for IMAGE in "$OLD_IMAGE" $(sed -n 's/^ *image: *\(dirgeltrue\/.*\)$/\1/p' docker-compose.yml); do
    docker image inspect "$IMAGE" >/dev/null 2>&1 ||
      stop "Нет образа нынешней версии ($IMAGE): если новая не заработает, вернуться будет не к чему. Ничего не изменено. Как вернуть образ: $TARGET/docs/BACKUP.md, «Нет образа нынешней версии»"
  done

  echo "Обновляю: $(version .) → $(version "$NEW"). Сервер остановится, при большой базе на несколько минут. Не закрывайте окно."
  (umask 077; mkdir -p .update-part/old && : > update-error.log)
  for FILE in $(ls -A "$NEW") .env; do
    if [ -e "$FILE" ]; then cp -Rp "$FILE" .update-part/old/ || stop "Прежние файлы не скопировались, проверьте место на диске. Ничего не изменено"; fi
  done
  cp -Rp "$NEW" .update-part/new || stop "Новые файлы не скопировались, проверьте место на диске. Ничего не изменено"
  echo "$OLD_IMAGE" > .update-part/image
  echo "$(date -u +%Y%m%dT%H%M%SZ)-$$" > .update-part/id
  # До переименования всё должно лежать на диске: из пустого .env после отключения питания ключи не вернуть.
  sync
  mv .update-part .update
  CHANGED=1
  docker compose down
  # Сначала копия, потом новые файлы: запустят сервер руками после обрыва — либо это прежняя версия,
  # либо копия уже есть и сервер оставит рядом с ней отметку.
  echo "Запоминаю базу."
  volume save
  touch .update/replaced
  sync
  put "$NEW"
  # Отдельно от запуска: у большой базы это долго, а у запуска есть предел ожидания.
  echo "Готовлю базу к новой версии."
  in_data node dist/cli/migrate.js >> update-error.log 2>&1 ||
    { tail -n 3 update-error.log >&2; echo "База к новой версии не подготовлена, причина выше." >&2; exit 1; }
  if grep -q 'Копия БД перед миграцией не зашифрована' update-error.log; then
    echo "Внимание: копия базы перед изменением не зашифрована, ключа от копий ещё не было. Она в томе данных, папка backups."
  fi
  if (cd "$STARTED" && DT_UPDATE="$WORKED" sh "$TARGET/install.sh" "$@") && wait_for 15 server_ok; then
    CHANGED=""
    keep running || stop "Новая версия работает, но обновление не закончено, причина выше. Запустите в папке $(pwd): ${SUDO}sh update.sh"
    rm -f update-error.log
    echo
    echo "Обновлено: работает версия $(version .). Как вернуться к прежней: docs/BACKUP.md, «Обновление»."
    exit 0
  fi
  # https не открывался и до обновления, а сам сервер исправен: возврат ничего не починит.
  if [ -z "$WORKED" ] && server_ok; then
    CHANGED=""
    keep running || true
    echo "Новая версия работает, но https не открывается. До обновления он тоже не открывался, поэтому прежнюю версию не возвращаю." >&2
  fi
  exit 1
}

main "$@"
