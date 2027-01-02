import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
    analyzeSource,
    buildBaseline,
    compareAgainstBaseline,
    formatReport,
    isTrackedProductionFile,
    runCli,
} from './check-type-escapes.mjs';

test('detects as-any and explicit-any without false positives on strings, comments, or identifiers', () => {
    const source = [
        'const any = "as any : any";',
        '// as any and : any in a comment',
        'const obj = { any: 1 };',
        'const ok: unknown = obj.any;',
        'const cast1 = ok as any;',
        'const cast2 = <any>ok;',
        'const cast3 = ok as any as string;',
        'function fn(a: any, b: Record<string, any>): any[] {',
        '    return [a, b];',
        '}',
        'const doubleUnknown = ok as unknown as string;',
    ].join('\n');

    const { counts, findings } = analyzeSource('packages/happy-cli/src/sample.ts', source);
    assert.equal(counts['as-any'], 3);
    assert.equal(counts['explicit-any'], 3);
    assert.deepEqual(
        findings.map((f) => [f.rule, f.line]),
        [
            ['as-any', 5],
            ['as-any', 6],
            ['as-any', 7],
            ['explicit-any', 8],
            ['explicit-any', 8],
            ['explicit-any', 8],
        ],
    );
});

test('detects @ts-ignore, @ts-nocheck, and @ts-expect-error without reason in TS and TSX', () => {
    const source = [
        '// @ts-nocheck',
        'const fake = "// @ts-ignore";',
        '// @ts-ignore',
        'const a = 1;',
        '// @ts-expect-error',
        'const b = 2;',
        '// @ts-expect-error: ---',
        'const c = 3;',
        '// @ts-expect-error react-native-web omits this export declaration',
        'const d = 4;',
        '// @ts-expect-error 第三方类型声明缺失',
        'const e = 5;',
        'export function View() {',
        '    return (',
        '        <div',
        '            // @ts-ignore web-only event prop',
        '            onMouseEnter={() => {}}',
        '        >',
        '            {/* @ts-ignore DOM node inside RNW */}',
        '            <span />',
        '            {/* @ts-expect-error */}',
        '            <span />',
        '            {/* @ts-expect-error valid JSX reason */}',
        '            <span />',
        '        </div>',
        '    );',
        '}',
    ].join('\n');

    const { counts, findings } = analyzeSource('packages/happy-app/sources/Sample.tsx', source);
    assert.equal(counts['ts-nocheck'], 1);
    assert.equal(counts['ts-ignore'], 3);
    assert.equal(counts['ts-expect-error-without-reason'], 3);
    assert.deepEqual(
        findings.map((f) => [f.rule, f.line]),
        [
            ['ts-nocheck', 1],
            ['ts-ignore', 3],
            ['ts-expect-error-without-reason', 5],
            ['ts-expect-error-without-reason', 7],
            ['ts-ignore', 16],
            ['ts-ignore', 19],
            ['ts-expect-error-without-reason', 21],
        ],
    );
});

test('tracks production paths and excludes tests, fixtures, trash, and declarations', () => {
    assert.equal(isTrackedProductionFile('packages/happy-app/sources/sync/sync.ts'), true);
    assert.equal(isTrackedProductionFile('packages/happy-cli/src/api/apiSession.ts'), true);
    assert.equal(isTrackedProductionFile('packages/happy-server/sources/app/api/api.ts'), true);

    assert.equal(isTrackedProductionFile('packages/happy-app/sources/sync/sync.test.ts'), false);
    assert.equal(isTrackedProductionFile('packages/happy-app/sources/sync/typesRaw.spec.ts'), false);
    assert.equal(isTrackedProductionFile('packages/happy-app/sources/encryption/aes.appspec.ts'), false);
    assert.equal(isTrackedProductionFile('packages/happy-app/sources/trash/foo/fixture.tsx'), false);
    assert.equal(isTrackedProductionFile('packages/happy-app/sources/test/reactNativeMmkvMock.ts'), false);
    assert.equal(isTrackedProductionFile('packages/happy-app/sources/types/shim.d.ts'), false);
    assert.equal(isTrackedProductionFile('packages/happy-cli/src/__tests__/foo.ts'), false);
    assert.equal(isTrackedProductionFile('packages/happy-cli/src/testing/integrationEnvironment.ts'), false);
    assert.equal(isTrackedProductionFile('packages/happy-server/sources/app/aiServices/testDatabase.ts'), false);
    assert.equal(isTrackedProductionFile('packages/happy-wire/src/index.ts'), false);
});

test('baseline allows unchanged or reduced counts and blocks increases with actionable guidance', () => {
    const before = new Map([
        ['packages/happy-app/sources/a.ts', analyzeSource('packages/happy-app/sources/a.ts', 'export const x: any = 1;')],
        ['packages/happy-cli/src/b.ts', analyzeSource('packages/happy-cli/src/b.ts', 'export const y = 1 as any;')],
    ]);
    const baseline = buildBaseline(before);

    // Same counts pass.
    assert.equal(compareAgainstBaseline(before, baseline).ok, true);

    // Reduced counts pass and suggest ratcheting down.
    const reduced = new Map([
        ['packages/happy-app/sources/a.ts', analyzeSource('packages/happy-app/sources/a.ts', 'export const x: unknown = 1;')],
        ['packages/happy-cli/src/b.ts', analyzeSource('packages/happy-cli/src/b.ts', 'export const y = 1 as any;')],
    ]);
    const reducedComp = compareAgainstBaseline(reduced, baseline);
    assert.equal(reducedComp.ok, true);
    assert.equal(reducedComp.improvements.length, 1);
    assert.match(formatReport(reducedComp), /ratchet down/);

    // Swapping explicit-any for as-any still fails because as-any increased from 0 -> 1.
    const swapped = new Map([
        ['packages/happy-app/sources/a.ts', analyzeSource('packages/happy-app/sources/a.ts', 'export const x = 1 as any;')],
        ['packages/happy-cli/src/b.ts', analyzeSource('packages/happy-cli/src/b.ts', 'export const y = 1 as any;')],
    ]);
    const swappedComp = compareAgainstBaseline(swapped, baseline);
    assert.equal(swappedComp.ok, false);
    assert.equal(swappedComp.regressions.length, 1);
    assert.equal(swappedComp.regressions[0].rule, 'as-any');
    const swappedReport = formatReport(swappedComp);
    assert.match(swappedReport, /unknown/);
    assert.match(swappedReport, /Zod/);
    assert.match(swappedReport, /happy-wire/);

    // Adding a @ts-ignore in a brand-new file fails and mentions @ts-expect-error with reason.
    const addedIgnore = new Map([
        ...before,
        ['packages/happy-server/sources/newFile.ts', analyzeSource('packages/happy-server/sources/newFile.ts', '// @ts-ignore\nexport const z = 1;')],
    ]);
    const ignoreComp = compareAgainstBaseline(addedIgnore, baseline);
    assert.equal(ignoreComp.ok, false);
    const ignoreReport = formatReport(ignoreComp);
    assert.match(ignoreReport, /@ts-expect-error/);
    assert.match(ignoreReport, /baseline=0 -> actual=1 \(\+1\)/);
});

test('CLI end-to-end detects new as-any in temp workspace and passes after removal', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'paws-type-escapes-'));
    try {
        const srcDir = join(tmp, 'packages/happy-cli/src');
        mkdirSync(srcDir, { recursive: true });
        const file = join(srcDir, 'demo.ts');
        const baselinePath = join(tmp, 'baseline.json');

        writeFileSync(file, 'export const existing: unknown = 1;\n', 'utf8');

        const capture = () => {
            let out = '';
            let err = '';
            return {
                io: {
                    stdout: { write: (s) => { out += s; } },
                    stderr: { write: (s) => { err += s; } },
                },
                get out() { return out; },
                get err() { return err; },
            };
        };

        const initIo = capture();
        assert.equal(runCli(['--update', '--root', tmp, '--baseline', baselinePath], initIo.io), 0);

        const passIo = capture();
        assert.equal(runCli(['--root', tmp, '--baseline', baselinePath], passIo.io), 0);
        assert.match(passIo.out, /Type-escape check passed/);

        // Introduce a new `as any` and verify failure.
        writeFileSync(file, 'export const existing: unknown = 1;\nexport const leak = existing as any;\n', 'utf8');
        const failIo = capture();
        assert.equal(runCli(['--root', tmp, '--baseline', baselinePath], failIo.io), 1);
        assert.match(failIo.err, /FAILED/);
        assert.match(failIo.err, /packages\/happy-cli\/src\/demo\.ts \[as-any\] baseline=0 -> actual=1 \(\+1\)/);
        assert.match(failIo.err, /happy-wire/);
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
});

test('current repository passes against committed baseline', () => {
    let out = '';
    let err = '';
    const exitCode = runCli([], {
        stdout: { write: (s) => { out += s; } },
        stderr: { write: (s) => { err += s; } },
    });
    assert.equal(exitCode, 0, err || out);
    assert.match(out, /Type-escape check passed/);
});
