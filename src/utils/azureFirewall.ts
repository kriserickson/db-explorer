
import { api, EngineError } from '../api/client';
import type { AzureFirewallOffer } from '../api/types';
import { create } from 'zustand';
import { alertDialog, confirmDialog } from '../store/useDialogStore';

export const useAzureFirewallProgress = create<{ pending: number }>(() => ({ pending: 0 }));

const offers = new Map<string, Promise<boolean>>();

export function offerAzureFirewallRule(offer: AzureFirewallOffer | null | undefined): Promise<boolean> {
  if (!offer) return Promise.resolve(false);
  const key = offer.server + '/' + offer.ipAddress;
  const existing = offers.get(key);
  if (existing) return existing;

  const decision = (async () => {
    const approved = await confirmDialog({
      title: 'Allow this IP in Azure SQL?',
      message: `Azure SQL blocked ${offer.ipAddress}. Add a server-level firewall rule for this single IP on ${offer.server} in the ${offer.subscription} subscription? Azure may take a few minutes to apply the rule.`,
      confirmLabel: 'Add Firewall Rule',
    });
    if (!approved) return false;
    useAzureFirewallProgress.setState(({ pending }) => ({ pending: pending + 1 }));
    try {
      await api.addAzureFirewallRule(offer.ticket);
      return true;
    } catch (error) {
      void alertDialog({
        title: 'Azure firewall rule failed',
        message: error instanceof Error ? error.message : String(error),
      });
      return false;
    } finally {
      useAzureFirewallProgress.setState(({ pending }) => ({ pending: pending - 1 }));
    }
  })();
  offers.set(key, decision);
  void decision.finally(() => {
    // Parallel schema and database requests can finish a little apart.
    globalThis.setTimeout(() => offers.delete(key), 3000);
  });
  return decision;
}

export async function retryWithAzureFirewall<T>(connect: () => Promise<T>): Promise<T> {
  try {
    return await connect();
  } catch (error) {
    if (error instanceof EngineError && await offerAzureFirewallRule(error.azureFirewall)) return connect();
    throw error;
  }
}
