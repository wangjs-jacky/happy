import React from 'react';
import { useRouter } from 'expo-router';
import { UsagePanel } from '@/components/usage/UsagePanel';
import { ItemList } from '@/components/ItemList';

export default function UsageSettingsScreen() {
    const router = useRouter();
    return (
        <ItemList style={{ paddingTop: 0 }}>
            <UsagePanel
                onNavigateManageAccounts={() => router.push('/settings/device-environment')}
            />
        </ItemList>
    );
}