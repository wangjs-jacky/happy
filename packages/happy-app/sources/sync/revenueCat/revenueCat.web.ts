import {
    RevenueCatInterface,
    CustomerInfo,
    Product,
    Offerings,
    PurchaseResult,
    RevenueCatConfig,
    LogLevel,
    PaywallResult,
    PaywallOptions,
} from './types';

// Web billing / Stripe checkout is retired in Paws Web.
// Keep the platform interface as a no-op stub so @revenuecat/purchases-js is never bundled for Web.
class RevenueCatWeb implements RevenueCatInterface {
    private appUserId = '';

    configure(config: RevenueCatConfig): void {
        this.appUserId = config.appUserID;
    }

    async getCustomerInfo(): Promise<CustomerInfo> {
        return {
            activeSubscriptions: {},
            entitlements: { all: {} },
            originalAppUserId: this.appUserId,
            requestDate: new Date(),
        };
    }

    async getOfferings(): Promise<Offerings> {
        return {
            current: null,
            all: {},
        };
    }

    async getProducts(_productIds: string[]): Promise<Product[]> {
        return [];
    }

    async purchaseStoreProduct(_product: Product): Promise<PurchaseResult> {
        throw new Error('Web purchases are disabled');
    }

    async syncPurchases(): Promise<void> {
        // No-op on Web.
    }

    setLogLevel(_level: LogLevel): void {
        // No-op on Web.
    }

    async presentPaywall(_options?: PaywallOptions): Promise<PaywallResult> {
        return PaywallResult.NOT_PRESENTED;
    }

    async presentPaywallIfNeeded(
        _options?: PaywallOptions & { requiredEntitlementIdentifier: string },
    ): Promise<PaywallResult> {
        return PaywallResult.NOT_PRESENTED;
    }
}

export default new RevenueCatWeb();
