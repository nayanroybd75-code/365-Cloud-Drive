import { db } from '../../db/index.ts';
import { activityLogs } from '../../db/schema.ts';
import { redactMetadata } from '../security/crypto.ts';

export interface AuditEventInput {
  tenantId?: string | null;
  actorUserId?: string | null;
  action: string;
  resourceType: string;
  resourceId?: string | null;
  metadata?: Record<string, unknown>;
  ipAddress?: string | null;
  userAgent?: string | null;
}

export async function recordAuditLog(event: AuditEventInput): Promise<void> {
  try {
    await db.insert(activityLogs).values({
      tenantId: event.tenantId ?? null,
      actorUserId: event.actorUserId ?? null,
      action: event.action,
      resourceType: event.resourceType,
      resourceId: event.resourceId ?? null,
      metadataJson: redactMetadata(event.metadata),
      ipAddress: event.ipAddress ?? null,
      userAgent: event.userAgent ? event.userAgent.slice(0, 300) : null,
    });
  } catch (error) {
    // Audit write errors should be logged internally without exposing secrets
    console.error('Failed to persist activity audit log:', error);
  }
}
