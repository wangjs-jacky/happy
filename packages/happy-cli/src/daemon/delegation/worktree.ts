import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { promisify } from 'node:util';
import type { DelegatedTaskWorkspace, DelegationWorkspaceIsolation } from '@slopus/happy-wire';

const execFileAsync = promisify(execFile);

export interface ProvisionedDelegatedWorkspace {
    workspace: DelegatedTaskWorkspace;
    createdWorktreeRoot?: string;
}

async function runGit(cwd: string, args: string[], timeoutMs = 15_000): Promise<string> {
    const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], {
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    return stdout.trim();
}

function safeShortToken(taskId: string): string {
    const clean = taskId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toLowerCase();
    return clean || randomBytes(4).toString('hex');
}

async function branchExists(repoRoot: string, branch: string): Promise<boolean> {
    try {
        await runGit(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
        return true;
    } catch {
        return false;
    }
}

/**
 * Provision the working directory for a delegated task:
 * - 'shared': reuse parent directory directly.
 * - 'worktree': require a Git repository and create an isolated sibling worktree on a new branch from HEAD.
 * - 'auto': automatically create an isolated worktree if inside a Git repository, or stay 'shared' for non-Git directories.
 */
export async function provisionDelegatedWorkspace(options: {
    taskId: string;
    sourceDirectory: string;
    isolation: DelegationWorkspaceIsolation;
}): Promise<ProvisionedDelegatedWorkspace> {
    const { taskId, sourceDirectory, isolation } = options;
    if (!isAbsolute(sourceDirectory)) {
        throw new Error('Delegated source directory must be an absolute path');
    }
    if (isolation === 'shared') {
        return {
            workspace: {
                mode: 'shared',
                directory: sourceDirectory,
                sourceDirectory,
            },
        };
    }

    let repoRoot: string | null = null;
    try {
        repoRoot = await runGit(sourceDirectory, ['rev-parse', '--show-toplevel']);
    } catch {
        repoRoot = null;
    }

    if (!repoRoot) {
        if (isolation === 'auto') {
            return {
                workspace: {
                    mode: 'shared',
                    directory: sourceDirectory,
                    sourceDirectory,
                },
            };
        }
        throw new Error('Isolated worktree requires a Git repository; target directory is not inside a Git repository');
    }

    let baseCommit: string;
    try {
        baseCommit = await runGit(repoRoot, ['rev-parse', '--verify', 'HEAD']);
    } catch {
        throw new Error('Cannot create isolated Git worktree: repository has no commits on HEAD');
    }
    if (!/^[a-f0-9]{7,64}$/.test(baseCommit)) {
        throw new Error('Cannot create isolated Git worktree: invalid HEAD commit');
    }

    const realRepoRoot = realpathSync(repoRoot);
    const realSourceDir = realpathSync(sourceDirectory);
    const subdir = relative(realRepoRoot, realSourceDir);
    if (subdir.startsWith('..') || isAbsolute(subdir)) {
        throw new Error('Cannot resolve subdirectory relative to Git repository root');
    }

    const repoName = basename(realRepoRoot).replace(/[^a-zA-Z0-9._-]/g, '-') || 'repo';
    const parentOfRepo = dirname(realRepoRoot);
    const baseToken = safeShortToken(taskId);

    let worktreeRoot = '';
    let branch = '';
    for (let attempt = 0; attempt < 8; attempt += 1) {
        const suffix = attempt === 0 ? baseToken : `${baseToken}-${randomBytes(2).toString('hex')}`;
        const candidatePath = join(parentOfRepo, `${repoName}--paws-${suffix}`);
        const candidateBranch = `paws/task-${suffix}`;
        if (existsSync(candidatePath)) continue;
        if (await branchExists(realRepoRoot, candidateBranch)) continue;
        worktreeRoot = candidatePath;
        branch = candidateBranch;
        break;
    }
    if (!worktreeRoot || !branch) {
        throw new Error('Could not allocate a unique isolated worktree path and branch');
    }

    try {
        await runGit(realRepoRoot, ['worktree', 'add', '-b', branch, worktreeRoot, baseCommit], 30_000);
    } catch (error) {
        const message = error instanceof Error ? error.message : 'git worktree add failed';
        throw new Error(`Failed to create isolated Git worktree: ${message}`);
    }

    const targetDirectory = subdir ? join(worktreeRoot, subdir) : worktreeRoot;
    if (!existsSync(targetDirectory)) {
        await cleanupUnusedDelegatedWorktree({ worktreeRoot, sourceDirectory: realRepoRoot, branch }).catch(() => {});
        throw new Error(`Isolated Git worktree was created, but subdirectory "${subdir}" does not exist at HEAD ${baseCommit.slice(0, 12)}`);
    }

    return {
        workspace: {
            mode: 'worktree',
            directory: targetDirectory,
            sourceDirectory,
            worktreeRoot,
            branch,
            baseCommit,
        },
        createdWorktreeRoot: worktreeRoot,
    };
}

/** Clean up a freshly provisioned worktree if worker spawn failed before any turn could run. */
export async function cleanupUnusedDelegatedWorktree(options: {
    worktreeRoot: string;
    sourceDirectory: string;
    branch?: string;
}): Promise<void> {
    const { worktreeRoot, sourceDirectory, branch } = options;
    try {
        await runGit(sourceDirectory, ['worktree', 'remove', '--force', worktreeRoot], 15_000);
    } catch {
        // Best-effort cleanup only; never mask the original spawn error.
    }
    if (branch) {
        try {
            await runGit(sourceDirectory, ['branch', '-D', branch], 10_000);
        } catch {
            // Best-effort cleanup only.
        }
    }
}
