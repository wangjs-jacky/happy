import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanupUnusedDelegatedWorktree, provisionDelegatedWorkspace } from './worktree';

const tempDirs: string[] = [];
afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
    }
});

function createTempGitRepo(): { baseDir: string; repoDir: string; subdir: string; headCommit: string } {
    const baseDir = mkdtempSync(join(tmpdir(), 'paws-wt-test-'));
    tempDirs.push(baseDir);
    const repoDir = join(baseDir, 'demo-repo');
    const subdir = join(repoDir, 'packages', 'app');
    mkdirSync(subdir, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    writeFileSync(join(repoDir, 'README.md'), 'root\n');
    writeFileSync(join(subdir, 'index.ts'), 'export const v = 1;\n');
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
    const headCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
    return { baseDir, repoDir, subdir, headCommit };
}

describe('delegated workspace isolation (Git worktree + auto detection)', () => {
    it('creates an isolated sibling Git worktree on a new branch, preserves monorepo subdirectory, and cleans up cleanly', async () => {
        const { repoDir, subdir, headCommit } = createTempGitRepo();
        const provisioned = await provisionDelegatedWorkspace({
            taskId: '1234abcd-0000-4000-8000-000000000001',
            sourceDirectory: subdir,
            isolation: 'worktree',
        });

        expect(provisioned.workspace.mode).toBe('worktree');
        expect(provisioned.workspace.baseCommit).toBe(headCommit);
        expect(provisioned.workspace.branch).toBe('paws/task-1234abcd');
        expect(provisioned.workspace.worktreeRoot).toBeTruthy();
        expect(provisioned.workspace.directory).toBe(join(provisioned.workspace.worktreeRoot!, 'packages', 'app'));
        expect(existsSync(join(provisioned.workspace.directory, 'index.ts'))).toBe(true);

        // Editing inside the isolated worktree leaves the parent working tree untouched.
        writeFileSync(join(provisioned.workspace.directory, 'index.ts'), 'export const v = 2;\n');
        expect(readFileSync(join(subdir, 'index.ts'), 'utf8')).toBe('export const v = 1;\n');

        await cleanupUnusedDelegatedWorktree({
            worktreeRoot: provisioned.workspace.worktreeRoot!,
            sourceDirectory: repoDir,
            branch: provisioned.workspace.branch,
        });
        expect(existsSync(provisioned.workspace.worktreeRoot!)).toBe(false);
    });

    it('resolves isolation="auto" to worktree inside a Git repo and to shared inside a non-Git directory', async () => {
        const { repoDir } = createTempGitRepo();
        const gitResult = await provisionDelegatedWorkspace({
            taskId: 'aaaa1111-0000-4000-8000-000000000002',
            sourceDirectory: repoDir,
            isolation: 'auto',
        });
        expect(gitResult.workspace.mode).toBe('worktree');
        expect(gitResult.createdWorktreeRoot).toBeTruthy();
        await cleanupUnusedDelegatedWorktree({
            worktreeRoot: gitResult.createdWorktreeRoot!,
            sourceDirectory: repoDir,
            branch: gitResult.workspace.branch,
        });

        const plainDir = mkdtempSync(join(tmpdir(), 'paws-plain-dir-'));
        tempDirs.push(plainDir);
        const plainResult = await provisionDelegatedWorkspace({
            taskId: 'bbbb2222-0000-4000-8000-000000000003',
            sourceDirectory: plainDir,
            isolation: 'auto',
        });
        expect(plainResult.workspace).toEqual({
            mode: 'shared',
            directory: plainDir,
            sourceDirectory: plainDir,
        });
        expect(plainResult.createdWorktreeRoot).toBeUndefined();
    });

    it('fails explicitly when isolation="worktree" is requested on a non-Git directory or empty unborn repo', async () => {
        const plainDir = mkdtempSync(join(tmpdir(), 'paws-nogit-'));
        tempDirs.push(plainDir);
        await expect(provisionDelegatedWorkspace({
            taskId: 'cccc3333-0000-4000-8000-000000000004',
            sourceDirectory: plainDir,
            isolation: 'worktree',
        })).rejects.toThrow(/not inside a Git repository/i);

        const emptyGit = mkdtempSync(join(tmpdir(), 'paws-emptygit-'));
        tempDirs.push(emptyGit);
        execFileSync('git', ['init'], { cwd: emptyGit });
        await expect(provisionDelegatedWorkspace({
            taskId: 'dddd4444-0000-4000-8000-000000000005',
            sourceDirectory: emptyGit,
            isolation: 'worktree',
        })).rejects.toThrow(/no commits on HEAD/i);
    });
});
