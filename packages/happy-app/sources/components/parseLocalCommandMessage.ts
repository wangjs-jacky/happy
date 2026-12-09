/**
 * Parses Claude Agent SDK's local-slash-command wrapper messages.
 *
 * When a `/foo` command runs, the SDK injects synthetic user messages whose
 * content is XML-like tags such as:
 *   <local-command-caveat>...</local-command-caveat>
 *   <command-message>foo</command-message><command-name>/foo</command-name>
 *   <command-message>foo</command-message><command-name>/foo</command-name><command-args>the args</command-args>
 *
 * Rendered through markdown unchanged they look like raw HTML in the chat —
 * and because the old parser only stripped <command-message>/<command-name>,
 * any command WITH arguments left a non-empty <command-args> tag behind, so
 * it fell through to plain text instead of collapsing to a chip (looked like
 * the user's message duplicated, and the "command ran" chip never showed).
 *
 * We strip / collapse them into structured intents the renderer can show
 * (or hide) cleanly, carrying the args out separately so the renderer can
 * display them as the user's actual prompt.
 */

export type LocalCommandMessage =
    | { kind: 'caveat' }
    | { kind: 'command-run'; commandName: string; args?: string }
    | { kind: 'text'; text: string };

const CAVEAT_RE = /^\s*<local-command-caveat>[\s\S]*?<\/local-command-caveat>\s*$/;
const COMMAND_NAME_RE = /<command-name>\s*\/?([^<]+?)\s*<\/command-name>/;
const COMMAND_ARGS_RE = /<command-args>\s*([\s\S]*?)\s*<\/command-args>/;
const COMMAND_MESSAGE_RE = /<command-message>[\s\S]*?<\/command-message>/g;
const COMMAND_NAME_TAG_RE = /<command-name>[\s\S]*?<\/command-name>/g;
const COMMAND_ARGS_TAG_RE = /<command-args>[\s\S]*?<\/command-args>/g;

export function parseLocalCommandMessage(text: string): LocalCommandMessage {
    if (CAVEAT_RE.test(text)) {
        return { kind: 'caveat' };
    }

    const nameMatch = text.match(COMMAND_NAME_RE);
    if (nameMatch) {
        const argsMatch = text.match(COMMAND_ARGS_RE);
        const args = argsMatch?.[1].trim();

        // If the message is just the command wrappers (after stripping all of
        // them only whitespace remains), collapse to a chip. The args, if any,
        // are surfaced separately so the renderer can show them as the user's
        // actual prompt rather than as raw XML.
        const stripped = text
            .replace(COMMAND_MESSAGE_RE, '')
            .replace(COMMAND_NAME_TAG_RE, '')
            .replace(COMMAND_ARGS_TAG_RE, '')
            .trim();
        if (stripped.length === 0) {
            return {
                kind: 'command-run',
                commandName: nameMatch[1],
                args: args && args.length > 0 ? args : undefined,
            };
        }
        // Mixed content: keep the surrounding text, drop the tags.
        return { kind: 'text', text: stripped };
    }

    return { kind: 'text', text };
}

export function formatLocalCommandText(commandName: string, args?: string): string {
    const normalizedName = commandName.replace(/^\/+/, '').trim();
    const normalizedArgs = args?.trim();
    return normalizedArgs && normalizedArgs.length > 0
        ? `/${normalizedName} ${normalizedArgs}`
        : `/${normalizedName}`;
}

// A pure slash-command invocation: starts with `/`, a command token
// (letters, digits, `:`, `-`, `_`), optionally followed by whitespace +
// args. Deliberately strict so paths like `/etc/hosts` or a lone `/`
// do NOT match.
const SLASH_COMMAND_CAPTURE_RE = /^\/([a-zA-Z][\w:-]*)(?:\s+([\s\S]*))?$/;

export function parseUserSlashCommandInput(text: string): { commandName: string; args?: string } | null {
    const trimmed = text.trim();
    const match = trimmed.match(SLASH_COMMAND_CAPTURE_RE);
    if (!match) {
        return null;
    }
    // Guard: a real wrapper message also contains <command-name>; never
    // treat that as raw user slash-command input.
    if (parseLocalCommandMessage(trimmed).kind !== 'text') {
        return null;
    }
    const args = match[2]?.trim();
    return {
        commandName: match[1],
        args: args && args.length > 0 ? args : undefined,
    };
}

export function matchesLocalCommandEcho(
    echo: { commandName: string; args?: string },
    wrapper: { commandName: string; args?: string },
): boolean {
    return (
        echo.commandName.toLowerCase() === wrapper.commandName.toLowerCase()
        && (echo.args ?? '').trim() === (wrapper.args ?? '').trim()
    );
}

/**
 * True when this user-text message is the user's OWN echoed slash-command
 * input (e.g. `/superpowers:brainstorming do the thing`) that the Claude
 * Agent SDK may re-emit as a `<command-message>/<command-name>` wrapper.
 *
 * Gated on `hasLocalId` so we only ever identify a message the user actually
 * sent from Happy, never an agent/SDK-originated one.
 */
export function isUserSlashCommandEcho(text: string, hasLocalId: boolean): boolean {
    if (!hasLocalId) {
        return false;
    }
    return parseUserSlashCommandInput(text) !== null;
}
