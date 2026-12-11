import * as React from 'react';
import type { AgentUsageProviderId } from './agentUsageModel';
import type { UsagePanelTab } from './UsagePanel';

export interface SidebarUsageStripProps {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    onOpenUsageDialog: (options: { initialTab: UsagePanelTab; initialProvider?: AgentUsageProviderId | null }) => void;
    onManageAccounts: () => void;
    railMode?: boolean;
    restoreFocusOnClose?: boolean;
    triggerRef?: React.RefObject<any>;
    popoverRef?: React.RefObject<any>;
}

/**
 * Native stub: the persistent sidebar usage status strip & popover is PC Web-only.
 * Mobile users access the unified multi-agent usage view from Settings → Usage or the account menu.
 */
export const SidebarUsageStrip = React.memo(function SidebarUsageStrip(_props: SidebarUsageStripProps) {
    return null;
});
