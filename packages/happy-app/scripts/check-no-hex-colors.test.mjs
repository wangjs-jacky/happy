import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
    buildBaseline,
    compareAgainstBaseline,
    formatViolation,
    isExcludedRelativePath,
    scanSourceText,
} from './check-no-hex-colors.mjs';

const SCRIPT_PATH = fileURLToPath(new URL('./check-no-hex-colors.mjs', import.meta.url));

test('scanSourceText detects hex colors in strings, JSX attributes, and template literals with exact positions', () => {
    const code = [
        'import React from "react";',
        'const a = "#fff";',
        'const b = \'#11223344\';',
        'const c = `#abcd`;',
        'const d = `border: 1px solid #000000; color: ${themeColor}; background: #f0f;`;',
        'const el = <Icon color="#FF3B30" />;',
    ].join('\n');

    const findings = scanSourceText('sources/components/Sample.tsx', code);
    assert.deepEqual(
        findings.map(({ line, column, hex }) => ({ line, column, hex })),
        [
            { line: 2, column: 12, hex: '#fff' },
            { line: 3, column: 12, hex: '#11223344' },
            { line: 4, column: 12, hex: '#abcd' },
            { line: 5, column: 30, hex: '#000000' },
            { line: 5, column: 73, hex: '#f0f' },
            { line: 6, column: 25, hex: '#FF3B30' },
        ]
    );
});

test('scanSourceText ignores comments, regexes, JSX text, URL fragments, and invalid hex lengths', () => {
    const code = [
        '// #ffffff in line comment',
        '/* #000000 in block comment */',
        'const re = /#[0-9a-f]{6}/i;',
        'const url1 = "https://example.com/#abc";',
        'const url2 = "https://example.com/page#def012";',
        'const notHex = ["#12", "#12345", "#1234567", "#123456789", "#gggggg"];',
        'const el = (',
        '    <Text>',
        '        {/* #123456 */}',
        '        Don\'t flag prose like #fff or #123456 inside JSX text',
        '    </Text>',
        ');',
    ].join('\n');

    const findings = scanSourceText('sources/components/Ignored.tsx', code);
    assert.deepEqual(findings, []);
});

test('scanSourceText supports inline ignore comments only when a reason is provided', () => {
    const code = [
        'const allowedSameLine = "#111111"; // no-hex-colors-ignore: fixed brand asset',
        '// no-hex-colors-ignore: intentional brand mark',
        'const allowedPrevLine = "#222222";',
        'const disallowedNoReason = "#333333"; // no-hex-colors-ignore:',
        'const disallowedBare = "#444444"; // no-hex-colors-ignore',
        'const disallowedEmptyBlock = "#555555"; /* no-hex-colors-ignore: */',
    ].join('\n');

    const findings = scanSourceText('sources/components/IgnoreReasons.tsx', code);
    assert.deepEqual(
        findings.map((f) => f.hex),
        ['#333333', '#444444', '#555555']
    );
});

test('isExcludedRelativePath excludes theme definitions, dev/trash/tests/text, and generated catalogs', () => {
    const excluded = [
        'sources/theme.ts',
        'sources/themePacks.ts',
        'sources/themePacksData.ts',
        'sources/desktopSkin.ts',
        'sources/importedDesktopSkins.generated.ts',
        'sources/unistyles.ts',
        'sources/app/(app)/dev/colors.tsx',
        'sources/dev/testKernel.ts',
        'sources/trash/experiment.tsx',
        'sources/text/_default.ts',
        'sources/scripts/injectWebLoading.ts',
        'sources/components/Foo.test.tsx',
        'sources/components/Foo.spec.ts',
        'sources/components/agents/imageStyleCatalog.ts',
        'sources/components/agents/imageEffectsCatalogAdapter.ts',
        'sources/components/codingAgents/brandIcons.ts',
        'scripts/check-no-hex-colors.mjs',
    ];
    for (const rel of excluded) {
        assert.equal(isExcludedRelativePath(rel), true, `expected excluded: ${rel}`);
    }

    const included = [
        'sources/components/CommandPalette/CommandPalette.tsx',
        'sources/-session/SessionView.tsx',
        'sources/utils/sessionUtils.ts',
        'sources/app/(app)/settings/account.tsx',
    ];
    for (const rel of included) {
        assert.equal(isExcludedRelativePath(rel), false, `expected included: ${rel}`);
    }
});

test('compareAgainstBaseline allows existing counts, allows cleanup, and rejects any new or increased hex colors', () => {
    const baseline = {
        'sources/components/Legacy.tsx': {
            '#000': 1,
            '#fff': 2,
        },
    };

    // Moving lines around or removing one #fff passes and notes stale baseline entries.
    const cleaned = new Map([
        [
            'sources/components/Legacy.tsx',
            [
                { line: 99, column: 5, hex: '#000', normalizedHex: '#000', lineText: '' },
                { line: 120, column: 5, hex: '#FFF', normalizedHex: '#fff', lineText: '' },
            ],
        ],
    ]);
    const cleanedResult = compareAgainstBaseline(cleaned, baseline);
    assert.equal(cleanedResult.newViolations.length, 0);
    assert.equal(cleanedResult.staleEntries, 1);

    // Adding a second #000, a different hex in the same file, and a hex in a new file all fail.
    const regressed = new Map([
        [
            'sources/components/Legacy.tsx',
            [
                { line: 10, column: 5, hex: '#000', normalizedHex: '#000', lineText: '' },
                { line: 20, column: 5, hex: '#000', normalizedHex: '#000', lineText: '' },
                { line: 30, column: 5, hex: '#ff0000', normalizedHex: '#ff0000', lineText: '' },
            ],
        ],
        [
            'sources/components/NewCard.tsx',
            [{ line: 8, column: 15, hex: '#123456', normalizedHex: '#123456', lineText: '' }],
        ],
    ]);
    const regressedResult = compareAgainstBaseline(regressed, baseline);
    assert.deepEqual(
        regressedResult.newViolations.map(({ file, line, hex, foundCount, allowedCount }) => ({
            file,
            line,
            hex,
            foundCount,
            allowedCount,
        })),
        [
            { file: 'sources/components/Legacy.tsx', line: 20, hex: '#000', foundCount: 2, allowedCount: 1 },
            { file: 'sources/components/Legacy.tsx', line: 30, hex: '#ff0000', foundCount: 1, allowedCount: 0 },
            { file: 'sources/components/NewCard.tsx', line: 8, hex: '#123456', foundCount: 1, allowedCount: 0 },
        ]
    );

    const formatted = formatViolation(regressedResult.newViolations[2]);
    assert.match(formatted, /theme\.colors\.\*/);
    assert.match(formatted, /themePacks\.ts/);
});

test('CLI passes on repo baseline, fails when a new hex color is added, and updates baseline deterministically', async () => {
    const repoCheck = spawnSync(process.execPath, [SCRIPT_PATH], { encoding: 'utf8' });
    assert.equal(repoCheck.status, 0, repoCheck.stderr);
    assert.match(repoCheck.stdout, /no-hex-colors: passed/);

    const dir = await mkdtemp(path.join(tmpdir(), 'happy-no-hex-test-'));
    try {
        const compDir = path.join(dir, 'sources', 'components');
        const baselinePath = path.join(dir, 'baseline.json');
        await mkdir(compDir, { recursive: true });
        await writeFile(
            path.join(compDir, 'Legacy.tsx'),
            'export const Legacy = () => ({ backgroundColor: "#111111" });\n',
            'utf8'
        );

        const update = spawnSync(
            process.execPath,
            [SCRIPT_PATH, '--root', dir, '--baseline', baselinePath, '--update-baseline'],
            { encoding: 'utf8' }
        );
        assert.equal(update.status, 0, update.stderr);
        const baselineJson = JSON.parse(await readFile(baselinePath, 'utf8'));
        assert.deepEqual(baselineJson.files, {
            'sources/components/Legacy.tsx': { '#111111': 1 },
        });

        const passRun = spawnSync(
            process.execPath,
            [SCRIPT_PATH, '--root', dir, '--baseline', baselinePath],
            { encoding: 'utf8' }
        );
        assert.equal(passRun.status, 0, passRun.stderr);

        // Introduce a new violation in a new component.
        await writeFile(
            path.join(compDir, 'FreshCard.tsx'),
            'export const FreshCard = () => ({ color: "#ff5500" });\n',
            'utf8'
        );
        const failRun = spawnSync(
            process.execPath,
            [SCRIPT_PATH, '--root', dir, '--baseline', baselinePath],
            { encoding: 'utf8' }
        );
        assert.equal(failRun.status, 1);
        assert.match(failRun.stderr, /sources\/components\/FreshCard\.tsx:1:43/);
        assert.match(failRun.stderr, /#ff5500/);
        assert.match(failRun.stderr, /theme\.colors\.\*/);
        assert.match(failRun.stderr, /themePacks\.ts/);

        // Also test buildBaseline deterministic sorting directly.
        const built = buildBaseline(
            new Map([
                ['sources/b.ts', [{ normalizedHex: '#fff' }, { normalizedHex: '#000' }]],
                ['sources/a.ts', [{ normalizedHex: '#abc' }]],
            ])
        );
        assert.deepEqual(Object.keys(built.files), ['sources/a.ts', 'sources/b.ts']);
        assert.deepEqual(Object.keys(built.files['sources/b.ts']), ['#000', '#fff']);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
