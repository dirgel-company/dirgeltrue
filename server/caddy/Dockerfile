# Caddy с нашей настройкой внутри: так она обновляется вместе с контейнером, а запертому
# caddy не мешают права на файл у того, кто скачал репозиторий.
FROM caddy:2.11.9-alpine

COPY --chmod=644 Caddyfile /etc/caddy/Caddyfile
