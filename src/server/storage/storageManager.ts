import { and, desc, eq } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import { telegramConnections, telegramStorageDestinations } from '../../db/schema.ts';
import { getTelegramEngineConfig } from '../telegram/telegramClientManager.ts';
import { LocalStagingAdapter } from './LocalStagingAdapter.ts';
import type { StorageProviderAdapter } from './StorageAdapter.ts';
import { TelegramMTProtoAdapter } from './TelegramMTProtoAdapter.ts';

const stagingAdapter = new LocalStagingAdapter();
const telegramAdapter = new TelegramMTProtoAdapter();

export function getStorageAdapter(provider: string = 'local_staging'): StorageProviderAdapter {
  if (provider === 'telegram') {
    return telegramAdapter;
  }
  return stagingAdapter;
}

export interface ActiveTenantStorageTarget {
  provider: 'telegram' | 'local_staging';
  adapter: StorageProviderAdapter;
  telegramConnectionId?: string;
  telegramDestinationId?: string;
  telegramChatId?: string;
  destinationTitle?: string;
  connectionLabel?: string;
}

/**
 * Resolves the active storage destination for a tenant:
 * - If Telegram MTProto credentials are configured on the server AND the workspace
 *   has a connected Telegram account with a healthy default destination, routes to Telegram.
 * - Otherwise transparently routes to LocalStagingAdapter so Phase 2 file workflows
 *   remain functional until a Telegram account is connected.
 */
export async function resolveTenantStorageTarget(
  tenantId: string,
): Promise<ActiveTenantStorageTarget> {
  const cfg = getTelegramEngineConfig();
  if (!cfg.configured) {
    return { provider: 'local_staging', adapter: stagingAdapter };
  }

  const rows = await db
    .select({
      destinationId: telegramStorageDestinations.id,
      telegramChatId: telegramStorageDestinations.telegramChatId,
      destinationTitle: telegramStorageDestinations.title,
      isDefault: telegramStorageDestinations.isDefault,
      isHealthy: telegramStorageDestinations.isHealthy,
      connectionId: telegramConnections.id,
      connectionLabel: telegramConnections.label,
    })
    .from(telegramStorageDestinations)
    .innerJoin(
      telegramConnections,
      eq(telegramStorageDestinations.telegramConnectionId, telegramConnections.id),
    )
    .where(
      and(
        eq(telegramStorageDestinations.tenantId, tenantId),
        eq(telegramConnections.tenantId, tenantId),
        eq(telegramConnections.status, 'connected'),
        eq(telegramStorageDestinations.isHealthy, true),
      ),
    )
    .orderBy(desc(telegramStorageDestinations.isDefault), desc(telegramStorageDestinations.createdAt))
    .limit(1);

  const chosen = rows[0];
  if (!chosen) {
    return { provider: 'local_staging', adapter: stagingAdapter };
  }

  return {
    provider: 'telegram',
    adapter: telegramAdapter,
    telegramConnectionId: chosen.connectionId,
    telegramDestinationId: chosen.destinationId,
    telegramChatId: chosen.telegramChatId,
    destinationTitle: chosen.destinationTitle,
    connectionLabel: chosen.connectionLabel,
  };
}
