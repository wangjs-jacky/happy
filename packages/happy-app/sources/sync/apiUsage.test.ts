import { describe, expect, it } from 'vitest';
import { calculateTotals, extractModelBreakdown, getUsageBucketTotal, type UsageDataPoint } from './usageAggregation';

describe('apiUsage normalization', () => {
    it('does not double-count real CLI usage-report buckets containing total + breakdowns', () => {
        const usage: UsageDataPoint[] = [
            {
                timestamp: 1796601600,
                tokens: { total: 100, input: 60, output: 20, cache_creation: 10, cache_read: 10 },
                cost: { total: 0.05, input: 0.03, output: 0.02 },
                reportCount: 1,
            },
            {
                timestamp: 1796688000,
                tokens: { total: 50, input: 40, output: 10, cache_creation: 0, cache_read: 0 },
                cost: { total: 0.025, input: 0.02, output: 0.005 },
                reportCount: 1,
            },
        ];

        expect(getUsageBucketTotal(usage[0].tokens)).toBe(100);
        expect(getUsageBucketTotal(usage[0].cost)).toBe(0.05);

        const totals = calculateTotals(usage);
        expect(totals.totalTokens).toBe(150);
        expect(totals.totalCost).toBeCloseTo(0.075, 6);
        // Breakdown field names must never be shown as model names.
        expect(totals.tokensByModel).toEqual({});
        expect(totals.costByModel).toEqual({});
    });

    it('sums component or per-model fields when total is omitted and preserves real model keys', () => {
        const usage: UsageDataPoint[] = [
            {
                timestamp: 1796601600,
                tokens: { 'claude-sonnet-4': 1200, 'gpt-5': 800 },
                cost: { 'claude-sonnet-4': 0.12, 'gpt-5': 0.08 },
                reportCount: 2,
            },
        ];
        expect(extractModelBreakdown(usage[0].tokens)).toEqual({ 'claude-sonnet-4': 1200, 'gpt-5': 800 });
        const totals = calculateTotals(usage);
        expect(totals.totalTokens).toBe(2000);
        expect(totals.totalCost).toBeCloseTo(0.20, 6);
        expect(totals.tokensByModel).toEqual({ 'claude-sonnet-4': 1200, 'gpt-5': 800 });
    });
});
