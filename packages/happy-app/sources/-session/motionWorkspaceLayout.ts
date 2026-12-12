import { workspaceChatMinWidth, workspaceResizeWidth } from '@/components/fileWorkspace/documentPresentation';

const studioMinimumWidth = 640;
const studioResizeMinimumWidth = 480;

/** The editor owns the main workspace; the conversation remains a readable companion. */
export function getMotionWorkspaceLayout(rowWidth: number, preferredChatWidth: number, chatCollapsed?: boolean, chatResized = false) {
    const reservedStudioWidth = Math.max(studioMinimumWidth, rowWidth * 0.6);
    const initialChatMaximumWidth = Math.max(workspaceChatMinWidth, rowWidth - workspaceResizeWidth - reservedStudioWidth);
    const chatMaximumWidth = Math.max(workspaceChatMinWidth, rowWidth - workspaceResizeWidth - studioResizeMinimumWidth);
    return {
        chatMaximumWidth,
        chatWidth: Math.max(workspaceChatMinWidth, Math.min(preferredChatWidth, chatResized ? chatMaximumWidth : initialChatMaximumWidth)),
        chatCollapsed: chatCollapsed ?? rowWidth < studioMinimumWidth + workspaceResizeWidth + workspaceChatMinWidth,
    };
}
