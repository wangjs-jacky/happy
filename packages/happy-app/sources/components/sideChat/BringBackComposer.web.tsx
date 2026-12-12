import * as React from 'react';
import { createPortal } from 'react-dom';
import { useUnistyles } from 'react-native-unistyles';
import { t } from '@/text';
import { useWebPopoverDismiss } from '@/hooks/useWebPopoverDismiss';
import {
    bringBackDraftStore,
    prepareBringBackMessage,
    restoreBringBackSnippets,
    useBringBackSnippets,
} from './bringBackRuntime';
import type { BringBackSnippet } from './bringBackDraft';
import type { BringBackVariant } from './summarizeSideChat';
import type { BringBackComposerProps } from './BringBackComposer';
export { prepareBringBackMessage, restoreBringBackSnippets, useBringBackSnippets };

function BringBackEditorPopover({
    sessionId,
    snippet,
    anchorEl,
    onClose,
}: {
    sessionId: string;
    snippet: BringBackSnippet;
    anchorEl: HTMLElement;
    onClose: (restoreFocus: boolean) => void;
}) {
    const { theme } = useUnistyles();
    const c = theme.colors;
    const popoverRef = React.useRef<HTMLDivElement>(null);
    const textareaRef = React.useRef<HTMLTextAreaElement>(null);
    const [text, setText] = React.useState(snippet.text);
    const [variant, setVariant] = React.useState<BringBackVariant>(snippet.variant);
    const [position, setPosition] = React.useState<{ left: number; top: number }>({ left: 16, top: 16 });

    React.useEffect(() => {
        textareaRef.current?.focus({ preventScroll: true });
    }, []);

    React.useLayoutEffect(() => {
        let frame: number | undefined;
        const updatePosition = () => {
            const panel = popoverRef.current;
            if (!panel || !anchorEl.isConnected) {
                onClose(false);
                return;
            }
            const rect = anchorEl.getBoundingClientRect();
            const panelRect = panel.getBoundingClientRect();
            const margin = 12;
            const maxLeft = Math.max(margin, window.innerWidth - panelRect.width - margin);
            const left = Math.max(margin, Math.min(rect.left, maxLeft));
            const aboveTop = rect.top - panelRect.height - 8;
            const belowTop = rect.bottom + 8;
            const top = aboveTop >= margin
                ? aboveTop
                : Math.min(belowTop, Math.max(margin, window.innerHeight - panelRect.height - margin));
            setPosition({ left, top });
        };
        const schedule = () => {
            if (frame === undefined) {
                frame = requestAnimationFrame(() => {
                    frame = undefined;
                    updatePosition();
                });
            }
        };
        updatePosition();
        window.addEventListener('resize', schedule);
        window.addEventListener('scroll', schedule, true);
        return () => {
            if (frame !== undefined) cancelAnimationFrame(frame);
            window.removeEventListener('resize', schedule);
            window.removeEventListener('scroll', schedule, true);
        };
    }, [anchorEl, onClose]);

    useWebPopoverDismiss({
        enabled: true,
        isInside: (target) =>
            Boolean(popoverRef.current?.contains(target) || anchorEl.contains(target)),
        onDismiss: () => onClose(false),
    });

    React.useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                onClose(true);
            }
        };
        document.addEventListener('keydown', onKeyDown, true);
        return () => document.removeEventListener('keydown', onKeyDown, true);
    }, [onClose]);

    const applyVariant = (nextVariant: BringBackVariant) => {
        setVariant(nextVariant);
        setText(snippet.variants[nextVariant]);
    };

    const handleSave = () => {
        const trimmed = text.trim();
        if (!trimmed) {
            bringBackDraftStore.remove(sessionId, snippet.id);
            onClose(true);
            return;
        }
        if (variant !== snippet.variant && trimmed === snippet.variants[variant].trim()) {
            bringBackDraftStore.selectVariant(sessionId, snippet.id, variant);
        } else {
            bringBackDraftStore.updateText(sessionId, snippet.id, trimmed);
        }
        onClose(true);
    };

    const handleRemove = () => {
        bringBackDraftStore.remove(sessionId, snippet.id);
        onClose(true);
    };

    return createPortal(
        <div
            ref={popoverRef}
            role="dialog"
            aria-label={snippet.sourceTitle}
            data-testid="bring-back-editor"
            style={{
                position: 'fixed',
                left: position.left,
                top: position.top,
                zIndex: 10010,
                width: 'min(440px, calc(100vw - 24px))',
                boxSizing: 'border-box',
                background: c.surface,
                color: c.text,
                border: `1px solid ${c.divider}`,
                borderRadius: 14,
                padding: 14,
                boxShadow: `0 10px 32px ${c.shadow.color}`,
                fontFamily: 'inherit',
                fontSize: 13,
            }}
        >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
                <span style={{ fontWeight: 600, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {snippet.sourceTitle}
                </span>
                {snippet.sourceAgentLabel && (
                    <span style={{ fontSize: 11, color: c.textSecondary, background: c.surfaceHigh, borderRadius: 999, padding: '2px 8px', flexShrink: 0 }}>
                        {snippet.sourceAgentLabel}
                    </span>
                )}
                <button
                    type="button"
                    aria-label={t('common.cancel')}
                    onClick={() => onClose(true)}
                    style={{
                        border: 0,
                        background: 'transparent',
                        color: c.textSecondary,
                        cursor: 'pointer',
                        padding: '2px 6px',
                        borderRadius: 6,
                        font: 'inherit',
                        fontSize: 14,
                    }}
                >
                    ×
                </button>
            </div>
            <div style={{ fontSize: 12, color: c.textSecondary, marginBottom: 8, lineHeight: 1.5 }}>
                {t('sideChat.bringBackEditHint')}
            </div>
            <textarea
                ref={textareaRef}
                data-testid="bring-back-textarea"
                aria-label={snippet.sourceTitle}
                value={text}
                onChange={event => setText(event.target.value)}
                onKeyDown={event => {
                    event.stopPropagation();
                    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                        event.preventDefault();
                        handleSave();
                    }
                }}
                style={{
                    width: '100%',
                    minHeight: 108,
                    maxHeight: 240,
                    boxSizing: 'border-box',
                    resize: 'vertical',
                    borderRadius: 10,
                    border: `1px solid ${c.divider}`,
                    background: c.surfaceHigh,
                    color: c.text,
                    font: 'inherit',
                    fontSize: 13,
                    lineHeight: 1.6,
                    padding: '9px 11px',
                    outlineColor: c.accent,
                }}
            />
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
                <button
                    type="button"
                    data-testid="bring-back-variant-compact"
                    aria-pressed={variant === 'compact'}
                    onClick={() => applyVariant('compact')}
                    style={{
                        border: `1px solid ${variant === 'compact' ? c.accent : c.divider}`,
                        background: variant === 'compact' ? c.surfaceSelected : c.surfaceHigh,
                        color: variant === 'compact' ? c.accent : c.textSecondary,
                        borderRadius: 999,
                        padding: '4px 10px',
                        font: 'inherit',
                        fontSize: 12,
                        cursor: 'pointer',
                    }}
                >
                    {t('sideChat.bringBackCompact')}
                </button>
                <button
                    type="button"
                    data-testid="bring-back-variant-detailed"
                    aria-pressed={variant === 'detailed'}
                    onClick={() => applyVariant('detailed')}
                    style={{
                        border: `1px solid ${variant === 'detailed' ? c.accent : c.divider}`,
                        background: variant === 'detailed' ? c.surfaceSelected : c.surfaceHigh,
                        color: variant === 'detailed' ? c.accent : c.textSecondary,
                        borderRadius: 999,
                        padding: '4px 10px',
                        font: 'inherit',
                        fontSize: 12,
                        cursor: 'pointer',
                    }}
                >
                    {t('sideChat.bringBackDetailed')}
                </button>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 12, paddingTop: 10, borderTop: `1px solid ${c.divider}` }}>
                <button
                    type="button"
                    data-testid="bring-back-editor-remove"
                    onClick={handleRemove}
                    style={{
                        border: 0,
                        background: 'transparent',
                        color: c.textDestructive,
                        borderRadius: 8,
                        padding: '6px 10px',
                        font: 'inherit',
                        fontSize: 12,
                        cursor: 'pointer',
                    }}
                >
                    {t('common.delete')}
                </button>
                <span style={{ flex: 1 }} />
                <button
                    type="button"
                    onClick={() => onClose(true)}
                    style={{
                        border: 0,
                        background: 'transparent',
                        color: c.textSecondary,
                        borderRadius: 8,
                        padding: '6px 10px',
                        font: 'inherit',
                        fontSize: 12,
                        cursor: 'pointer',
                    }}
                >
                    {t('common.cancel')}
                </button>
                <button
                    type="button"
                    data-testid="bring-back-editor-save"
                    onClick={handleSave}
                    style={{
                        border: 0,
                        background: c.button.primary.background,
                        color: c.button.primary.tint,
                        borderRadius: 8,
                        padding: '6px 12px',
                        font: 'inherit',
                        fontSize: 12,
                        fontWeight: 600,
                        cursor: 'pointer',
                    }}
                >
                    {t('common.save')}
                </button>
            </div>
        </div>,
        document.body,
    );
}

export function BringBackComposer({ sessionId }: BringBackComposerProps) {
    const snippets = useBringBackSnippets(sessionId);
    const { theme } = useUnistyles();
    const c = theme.colors;
    const [editing, setEditing] = React.useState<{ id: string; anchor: HTMLElement } | null>(null);

    React.useEffect(() => {
        setEditing(null);
    }, [sessionId]);

    const activeSnippet = editing ? snippets.find(item => item.id === editing.id) ?? null : null;

    const closeEditor = React.useCallback((restoreFocus: boolean) => {
        const target = editing?.anchor;
        setEditing(null);
        if (restoreFocus && target?.isConnected) {
            target.focus({ preventScroll: true });
        }
    }, [editing]);

    if (snippets.length === 0) return null;

    return (
        <div
            data-testid="bring-back-composer"
            style={{
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                gap: 6,
                padding: '10px 14px 0',
                color: c.text,
            }}
        >
            <span style={{ fontSize: 11, color: c.textSecondary, flexShrink: 0 }}>
                {t('sideChat.bringBackLabel')}
            </span>
            {snippets.map(snippet => {
                const isOpen = editing?.id === snippet.id;
                return (
                    <span
                        key={snippet.id}
                        data-testid="bring-back-pill"
                        data-snippet-id={snippet.id}
                        style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            maxWidth: '100%',
                            borderRadius: 999,
                            border: `1px solid ${isOpen ? c.accent : c.divider}`,
                            background: isOpen ? c.surfaceSelected : c.surfaceHigh,
                            color: c.text,
                            fontSize: 12,
                            overflow: 'hidden',
                        }}
                    >
                        <button
                            type="button"
                            data-testid="bring-back-pill-edit"
                            aria-expanded={isOpen}
                            title={snippet.text}
                            onClick={event => {
                                if (isOpen) setEditing(null);
                                else setEditing({ id: snippet.id, anchor: event.currentTarget });
                            }}
                            style={{
                                border: 0,
                                background: 'transparent',
                                color: 'inherit',
                                padding: '5px 8px 5px 10px',
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 5,
                                cursor: 'pointer',
                                font: 'inherit',
                                maxWidth: 260,
                                minWidth: 0,
                            }}
                        >
                            <span aria-hidden="true">📎</span>
                            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                {snippet.sourceTitle}
                            </span>
                            <span aria-hidden="true" style={{ color: c.textSecondary, fontSize: 11 }}>✎</span>
                        </button>
                        <button
                            type="button"
                            data-testid="bring-back-remove"
                            aria-label={t('common.delete')}
                            onClick={() => {
                                if (isOpen) setEditing(null);
                                bringBackDraftStore.remove(sessionId, snippet.id);
                            }}
                            style={{
                                border: 0,
                                borderLeft: `1px solid ${c.divider}`,
                                background: 'transparent',
                                color: c.textSecondary,
                                padding: '5px 8px',
                                cursor: 'pointer',
                                font: 'inherit',
                                lineHeight: 1,
                            }}
                        >
                            ×
                        </button>
                    </span>
                );
            })}
            {activeSnippet && editing && (
                <BringBackEditorPopover
                    key={activeSnippet.id}
                    sessionId={sessionId}
                    snippet={activeSnippet}
                    anchorEl={editing.anchor}
                    onClose={closeEditor}
                />
            )}
        </div>
    );
}
