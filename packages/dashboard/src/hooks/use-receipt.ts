import { useEffect, useState } from 'react';
import { fetchJson, type OverviewPayload } from './use-overview';
import { receiptData, type ReceiptData } from '../utils/receipt-data';

type Result = { status: 'loading' | 'error' | 'pending' | 'empty' } | { status: 'ready'; data: ReceiptData; projects: OverviewPayload['filters']['options']['projects'] };

export function useReceipt(query: string | null, revision: number): Result {
  const [result, setResult] = useState<{ key: string; value: Result }>();
  const key = revision + ':' + query;
  useEffect(() => {
    if (!query) return;
    const controller = new AbortController();
    async function load() {
      try {
        const ov = await fetchJson<OverviewPayload>('/api/v1/public/overview?' + query, {
          signal: controller.signal, cache: 'no-store',
        });
        if (!ov.ok || !ov.costCoverage) throw new Error('Invalid overview');
        let value: Result;
        if (ov.activeDays) value = { status: 'ready', data: receiptData(ov), projects: ov.filters.options.projects };
        else value = { status: ov.costCoverage.snapshotDays ? 'empty' : 'pending' };
        if (!controller.signal.aborted) setResult({ key, value });
      } catch {
        if (!controller.signal.aborted) setResult({ key, value: { status: 'error' } });
      }
    }
    void load();
    return () => controller.abort();
  }, [key, query]);
  return result?.key === key ? result.value : { status: 'loading' };
}
