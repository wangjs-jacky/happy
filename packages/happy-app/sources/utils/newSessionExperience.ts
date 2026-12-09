import { isAgentId, type AgentId } from '@slopus/happy-wire';
import type { NewSessionAgentType } from '@/sync/persistence';

export type SessionConfigExperience = {
    showPath: boolean;
    showModeDetails: boolean;
    showPermission: boolean;
    showWorktree: boolean;
};

export type RunningSessionInfoExperience = {
    showPath: boolean;
    showModelDetails: boolean;
    showPermission: boolean;
};

export type ComposeHomeExperience = {
    displayAgentType: NewSessionAgentType;
    canAttach: boolean;
    showCreationRail: boolean;
};

export type AgentAttachmentCapability = 'all' | 'image-only' | 'none';

const AGENT_ATTACHMENT_CAPABILITIES: Record<AgentId, AgentAttachmentCapability> = {
    claude: 'all',
    codex: 'all',
    opencode: 'image-only',
    antigravity: 'image-only',
    gemini: 'none',
    openclaw: 'none',
};

export function getAgentAttachmentCapability(agentType: string | null | undefined): AgentAttachmentCapability {
    if (!agentType) {
        return 'all';
    }
    return isAgentId(agentType) ? AGENT_ATTACHMENT_CAPABILITIES[agentType] : 'none';
}

export function isImageOnlyAttachmentAgent(agentType: string | null | undefined): boolean {
    return getAgentAttachmentCapability(agentType) === 'image-only';
}

export function supportsAgentAttachments(
    agentType: string | null | undefined,
    attachments?: ReadonlyArray<{ kind?: string }>,
): boolean {
    const capability = getAgentAttachmentCapability(agentType);
    if (capability === 'all') {
        return true;
    }
    if (capability === 'image-only') {
        return (attachments ?? []).every(attachment => !attachment.kind || attachment.kind === 'image');
    }
    return false;
}

export function getSessionConfigExperience(agentType: NewSessionAgentType): SessionConfigExperience {
    return {
        showPath: true,
        showModeDetails: true,
        showPermission: true,
        showWorktree: true,
    };
}

export function getRunningSessionInfoExperience(agentType: string | null | undefined): RunningSessionInfoExperience {
    return {
        showPath: true,
        showModelDetails: true,
        showPermission: true,
    };
}

export function getComposeHomeExperience(args: {
    agentType: NewSessionAgentType;
    activeImageAgent: boolean;
    imagePluginInstalled: boolean;
}): ComposeHomeExperience {
    const { agentType, activeImageAgent, imagePluginInstalled } = args;
    const displayAgentType = activeImageAgent ? 'codex' : agentType;
    return {
        displayAgentType,
        canAttach: activeImageAgent || getAgentAttachmentCapability(agentType) !== 'none',
        showCreationRail: imagePluginInstalled && !activeImageAgent,
    };
}
