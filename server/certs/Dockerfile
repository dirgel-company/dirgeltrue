# Одноразовый контейнер: создаёт внутренний центр сертификации для caddy и завершается.
FROM alpine:3.23

RUN apk add --no-cache openssl

COPY make-root.sh /make-root.sh

CMD ["sh", "/make-root.sh"]
