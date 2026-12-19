import { describe, expect, it } from 'vitest';
import RevenueCatWeb from './revenueCat.web';
import { LogLevel, PaywallResult } from './types';

describe('revenueCat.web', () => {
    it('acts as a safe retired no-op stub without loading web billing SDK', async () => {
        RevenueCatWeb.setLogLevel(LogLevel.DEBUG);
        RevenueCatWeb.configure({ apiKey: 'test_key', appUserID: 'user_123' });

        await expect(RevenueCatWeb.syncPurchases()).resolves.toBeUndefined();
        await expect(RevenueCatWeb.getOfferings()).resolves.toEqual({ current: null, all: {} });
        await expect(RevenueCatWeb.getProducts(['pro'])).resolves.toEqual([]);
        await expect(RevenueCatWeb.presentPaywall()).resolves.toBe(PaywallResult.NOT_PRESENTED);
        await expect(
            RevenueCatWeb.presentPaywallIfNeeded({ requiredEntitlementIdentifier: 'pro' }),
        ).resolves.toBe(PaywallResult.NOT_PRESENTED);

        const info = await RevenueCatWeb.getCustomerInfo();
        expect(info.originalAppUserId).toBe('user_123');
        expect(info.entitlements.all).toEqual({});
        expect(info.activeSubscriptions).toEqual({});

        await expect(
            RevenueCatWeb.purchaseStoreProduct({
                identifier: 'pro',
                priceString: '$0',
                price: 0,
                currencyCode: 'USD',
                title: 'Pro',
                description: '',
            }),
        ).rejects.toThrow('Web purchases are disabled');
    });
});
