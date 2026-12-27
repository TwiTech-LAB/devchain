import {
  inspectOpencodeConnection,
  opencodeTableColumns,
  SESSION_TABLE,
  withOpencodeDb,
} from '../session-reader/readers/opencode-sqlite.db';
import {
  extractOpencodeUsage,
  readOpencodeStepRows,
} from '../session-reader/readers/opencode-usage';
import type { PricingServiceInterface } from '../session-reader/services/pricing.interface';
import { ChildTotals } from './native-child-models';
import type { ChildRequest, ChildSummary } from './native-child-jsonl';

export const MAX_CHILD_DEPTH = 3;

export function walkOpencodeChildren(
  path: string,
  root: string,
  deadline: number,
  pricing: PricingServiceInterface,
  visit: (id: string, revision: string, read: () => ChildSummary) => void,
) {
  const checkDeadline = () => {
    if (Date.now() >= deadline) throw new Error('Child read deadline');
  };
  return withOpencodeDb(
    path,
    { openRetries: 0, busyTimeoutMs: Math.max(0, Math.min(100, deadline - Date.now())) },
    (db) =>
      db.transaction(() => {
        const { holder } = inspectOpencodeConnection(db, root);
        if (!holder) return;
        const table = SESSION_TABLE[holder];
        const columns = opencodeTableColumns(db, table);
        if (!columns.has('parent_id')) return;
        const filter =
          holder === 'v2' && columns.has('fork_session_id') ? 'AND fork_session_id IS NULL' : '';
        const children = db.prepare<
          [string],
          { id: string; parent_id: string; time_updated: number }
        >(`SELECT id,parent_id,time_updated FROM ${table} WHERE parent_id=? ${filter} ORDER BY id`);
        const freshness = (holder === 'v1' ? ['message', 'part'] : ['session_message']).map(
          (name) =>
            db.prepare(
              `SELECT count(*) AS n,max(time_updated) AS updated FROM ${name} WHERE session_id=?`,
            ),
        );
        const seen = new Set([root]);
        function walk(parent: string, depth: number) {
          checkDeadline();
          for (const child of children.all(parent)) {
            if (seen.has(child.id)) continue;
            seen.add(child.id);
            checkDeadline();
            const partial =
              depth === MAX_CHILD_DEPTH && children.all(child.id).some((c) => !seen.has(c.id));
            const revision = JSON.stringify([
              partial,
              holder,
              child,
              ...freshness.map((q) => q.get(child.id)),
            ]);
            visit(child.id, revision, () => {
              const totals = new ChildTotals(pricing);
              const requests: ChildRequest[] = [];
              for (const step of readOpencodeStepRows(db, child.id, holder!, 'capture')) {
                checkDeadline();
                const row = extractOpencodeUsage([step]).models[0];
                if (!row) continue;
                totals.add(row.model, row, row.firstSeenAt, 'request', row.recordedCostUsd);
                requests.push({ id: step.id ?? '#' + requests.length, row });
              }
              return {
                models: totals.models(),
                requests,
                partial,
              };
            });
            if (depth < MAX_CHILD_DEPTH) walk(child.id, depth + 1);
          }
        }
        walk(root, 1);
      })(),
  );
}
