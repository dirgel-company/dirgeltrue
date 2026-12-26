#!/bin/sh
# База на время обновления, внутри контейнера, сервер остановлен. Вызывает update.sh:
#   sh -s <команда> <номер обновления> < update-data.sh
#   save   запомнить базу: before-update-<номер>.db
#   state  used, если с тех пор сервер запускали (отметку <копия>.used ставит он сам)
#   clear  забыть эту отметку: решено вернуть прежнюю базу
#   back   вернуть запомненную; нынешняя остаётся рядом, в папке failed-update-<время>
# Запоминается и возвращается один файл, последним действием — переименованием. Поэтому любую
# команду можно прервать и повторить: база либо ещё прежняя, либо уже возвращена целиком.
set -eu
umask 077

# Переносит последние записи из журнала (-wal) в саму базу.
fold() {
  node -e '
    const db = new (require(process.argv[1]))(process.argv[2], { fileMustExist: true });
    db.pragma("wal_checkpoint(TRUNCATE)");
    db.close();' "${APP_DIR:-/app}/node_modules/better-sqlite3" "./$DB" </dev/null
}

# Всё внутри функции: сценарий приходит через вход и должен быть прочитан целиком до первого действия.
main() {
  cd "${DATA_DIR:-/app/data}"
  DB=dirgeltrue.db
  [ -n "${2:-}" ] || { echo "Нужен номер обновления" >&2; exit 2; }
  SAVED="before-update-$2.db"
  case "$1" in
    (save)
      for FILE in before-update-*; do
        [ ! -e "$FILE" ] || echo "От прошлого обновления осталась открытая копия базы: /app/data/$FILE. Если данные на месте, удалите её." >&2
      done
      # Базы ещё нет: возвращать будет нечего.
      [ -e "$DB" ] || exit 0
      NEED=$((102400 + $(du -k "$DB" | cut -f 1)))
      FREE="$(df -Pk . | awk 'NR == 2 { print $4 }')"
      if [ "$FREE" -lt "$NEED" ]; then echo "Мало места на диске для копии базы: свободно $((FREE / 1024)) МБ, нужно $((NEED / 1024)) МБ" >&2; exit 1; fi
      fold
      if [ -s "$DB-wal" ]; then echo "Базу держит другая программа: журнал $DB-wal не закрыт" >&2; exit 1; fi
      cp -p "$DB" "$SAVED.part"
      # Запись на диск до переименования: файл с этим именем значит, что копия полная.
      sync
      mv "$SAVED.part" "$SAVED"
      sync
      ;;
    (state) if [ -e "$SAVED" ] && [ -e "$SAVED.used" ]; then echo used; else echo unused; fi ;;
    (clear) rm -f "$SAVED.used"; sync ;;
    (back)
      rm -f "$SAVED.part"
      [ -e "$SAVED" ] || exit 0
      if [ -e "$DB" ] || [ -e "$DB-wal" ]; then
        # Повреждённая база не складывается, тогда рядом останется и её журнал.
        fold || true
        ASIDE="failed-update-$(date -u +%Y%m%dT%H%M%SZ)-$$"
        mkdir "$ASIDE"
        # Второе имя для того же файла, а не перенос: базы не бывает «нет» ни на миг, иначе сервер,
        # запущенный после обрыва, создал бы пустую.
        for FILE in "$DB" "$DB-wal" "$DB-shm"; do
          if [ -e "$FILE" ]; then ln "$FILE" "$ASIDE/$FILE" 2>/dev/null || cp -p "$FILE" "$ASIDE/$FILE"; fi
        done
        sync
        rm -f "$DB-wal" "$DB-shm"
        echo "База, с которой работала новая версия, лежит в томе данных: $ASIDE"
      fi
      mv -f "$SAVED" "$DB"
      rm -f "$SAVED.used"
      sync
      ;;
    (*) echo "Неизвестная команда: $1" >&2; exit 2 ;;
  esac
}

main "$@"
