/**
 * Фоновая очистка старых данных. Сроки настраиваются в env:
 *  - события и замечания проверки кода: DEFAULT_RETENTION_DAYS (90), по receivedAt;
 *  - журнал аудита: AUDIT_RETENTION_DAYS (365; 0 — не удалять никогда);
 *  - устройства: DEVICE_RETENTION_DAYS (180), по lastSeen;
 *  - сессии (отозванные/истёкшие старше 30 дней) и счётчики неудачных входов
 *    (старше суток) — сроки постоянные.
 * Компании, разработчики и подписки не удаляются.
 */
import type { RetentionConfig } from '../config';
import type { AuditLogger } from './audit';
import type { Storage } from './db';

export interface RetentionResult {
  readonly events: number;
  readonly findings: number;
  readonly sessions: number;
  readonly devices: number;
  readonly audit: number;
  readonly loginAttempts: number;
}

export function runRetention(
  storage: Storage,
  audit: Pick<AuditLogger, 'purgeOld'>,
  retention: Pick<RetentionConfig, 'defaultRetentionDays' | 'auditRetentionDays' | 'deviceRetentionDays'>
): RetentionResult {
  return {
    events: storage.purgeOldEvents(retention.defaultRetentionDays),
    findings: storage.purgeOldFindings(retention.defaultRetentionDays),
    sessions: storage.purgeExpiredSessions(),
    devices: storage.purgeOldDevices(retention.deviceRetentionDays),
    // 0 = не удалять: purgeOld(0) удалил бы всё, поэтому вызов пропускается.
    audit: retention.auditRetentionDays > 0 ? audit.purgeOld(retention.auditRetentionDays) : 0,
    loginAttempts: storage.purgeLoginAttempts()
  };
}
