import * as React from 'react';
import type { AgentTextMessage } from '@/sync/typesMessage';

export type SideChatMessageContextValue = {
    parentSessionId: string;
    sideSessionId: string;
    sideChatTitle: string;
    sideChatAgentLabel: string;
    onBringSingleMessage: (message: AgentTextMessage) => void;
};

export const SideChatMessageContext = React.createContext<SideChatMessageContextValue | null>(null);

export function useSideChatMessageContext(): SideChatMessageContextValue | null {
    return React.useContext(SideChatMessageContext);
}
