
import { Lock } from 'lucide-react';
import type { ConnectionConfig, ConnectionEnvironment } from '../api/types';

const COMPACT_ENV_LABELS: Record<Exclude<ConnectionEnvironment, 'Unspecified'>, string> = {
  Development: 'Dev',
  Test: 'Test',
  Staging: 'Stage',
  Production: 'Prod',
};

export function ConnectionMarkers({ connection, compact = false }: { connection: ConnectionConfig; compact?: boolean }) {
  const environment = connection.environment;
  return (
    <span className="inline-flex shrink-0 items-center gap-1">
      {environment && environment !== 'Unspecified' && (
        <span title={environment} className={`rounded border px-1.5 py-0.5 font-semibold uppercase tracking-wide ${
          compact ? 'text-[9px]' : 'text-[11px]'
        } ${environment === 'Production'
          ? 'border-red-500/50 bg-red-500/15 text-red-400'
          : 'border-sky-500/40 bg-sky-500/10 text-sky-300'}`}>
          {compact ? COMPACT_ENV_LABELS[environment] : environment}
        </span>
      )}
      {connection.readOnly && (
        <span title="Read-only connection" className="inline-flex items-center gap-1 rounded border border-zinc-700 bg-zinc-800 px-1.5 py-0.5 text-zinc-200">
          <Lock aria-hidden="true" className="h-3 w-3" />
          <span className={compact ? 'sr-only' : 'text-[11px] font-medium'}>Read-only</span>
        </span>
      )}
    </span>
  );
}
