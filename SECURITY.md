# Security Policy

## Supported Versions

| Version | Supported          |
| ------- | ------------------ |
| 2.0.x   | :white_check_mark: |
| < 2.0   | :x:                |

## Reporting a Vulnerability

Если вы обнаружили уязвимость, **НЕ создавайте публичный Issue**.

Свяжитесь напрямую:
- Telegram: [@Dirgell](https://t.me/Dirgell)
- Email: уточните в Telegram

Мы обязуемся:
1. Ответить в течение 3 дней
2. Назвать срок исправления в ответе: опасные уязвимости исправляем в первую очередь
3. Уведомить вас о выпуске исправления

## Security Features

### Authentication & Authorization
- JWT-based authentication with access/refresh token rotation
- Panel login in an HttpOnly, SameSite=Strict cookie (`__Host-` prefix over https), accepted only with the panel's own request header; only its hash is stored
- bcrypt password hashing (12+ rounds in production)
- Rate limiting on all authentication endpoints
- Account lockout after failed login attempts
- Master key authentication for admin panel

### Data Protection
- All passwords hashed with bcrypt
- IP addresses hashed (SHA-256 with salt) in audit logs
- No sensitive data in logs (automatic redaction)
- SQL injection prevention via prepared statements
- CORS with explicit allowlist in production

### API Security
- Request body size limits
- Rate limiting on all `/api` endpoints except `/api/health`
- Zod validation on all inputs
- Unified error format (no stack traces leaked)
- Request ID tracking for all requests

### Transport Security
- Network requests without https are refused (`426 HTTPS_REQUIRED`), only the same computer may use plain http
- `docker compose` starts Caddy in front of the server: certificates are issued and renewed automatically, TLS 1.2 and 1.3 only, http redirects to https, the server's own port is not published, only Caddy's exact address is trusted for `X-Forwarded-*`
- HSTS support (always on in `docker compose`, configurable otherwise)
- X-Content-Type-Options: nosniff
- X-Frame-Options: DENY
- Content-Security-Policy headers
- X-XSS-Protection headers
- Referrer-Policy: strict-origin-when-cross-origin

### Infrastructure
- Multi-stage Docker build (minimal runtime image)
- Non-root user in container
- `docker compose`: read-only containers without extra privileges, memory/process/log limits, no internet access for the server container
- Health endpoints (`/health`, `/api/health`)
- Prometheus metrics for monitoring
- Audit logging for compliance

## Security Checklist for Deployment

- [ ] JWT_SECRET and IP_HASH_SALT are left empty (the server generates them) or set to random values of at least 32 and 16 characters
- [ ] `server-secrets.json` next to the database is private: together with a copy of the database it lets an outsider log in as the team lead
- [ ] MASTER_KEY is left empty: the master panel is then disabled
- [ ] CORS_ALLOWED_ORIGINS lists only trusted origins
- [ ] NODE_ENV=production
- [ ] HOST=127.0.0.1 when the reverse proxy runs on the same machine
- [ ] TRUST_PROXY lists the reverse proxy, or is `none` when the server is used on the same computer only
- [ ] The reverse proxy sets X-Forwarded-Proto itself and does not pass the client's value
- [ ] HTTPS is configured (`docker compose`: set DT_DOMAIN; otherwise your reverse proxy)
- [ ] With an internal certificate: the `caddy-data` volume holds the key of the internal certificate authority (valid for DT_DOMAIN only), keep it and its copies private
- [ ] Database file is in a secure location with proper permissions
- [ ] Regular backups are configured
- [ ] Monitoring and alerting are set up
- [ ] Audit logs are reviewed periodically