const { existsSync, copyFileSync, cpSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } = require('node:fs');
const { dirname, join } = require('node:path');
const { spawnSync } = require('node:child_process');

// Called inside the exclusive build lock, before promotion. Live dist retains
// lazy chunks for existing workers. Only a fresh, private build can be packed.
function stagePackage(packageDir, stagingDist, requiredOutputs) {
    const root = dirname(stagingDist);
    const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'));
    const allowed = ['dist', 'bin', 'scripts', 'tools/archives', 'tools/licenses', 'package.json'];
    if (JSON.stringify(manifest.files) !== JSON.stringify(allowed) || !requiredOutputs.length)
        throw new Error('Review changed CLI packaging inputs');
    if (manifest.dependencies?.['@slopus/happy-wire'] || manifest.dependencies?.['@wangjs-jacky/paws-agent'])
        throw new Error('Workspace runtimes must stay bundled');
    for (const output of requiredOutputs) {
        if (!existsSync(join(stagingDist, output))) throw new Error('Missing fresh CLI output: ' + output);
    }
    const check = path => {
        const info = lstatSync(path);
        if (info.isDirectory()) {
            for (const name of readdirSync(path)) check(join(path, name));
        } else if (!info.isFile()) throw new Error('Unexpected link or special file in CLI package');
        else if (/\.[cm]?js$/.test(path) && /(?:\bfrom\s*|\b(?:import|require)\s*\(\s*|\bimport\s*)['"](?:@slopus\/happy-wire|@wangjs-jacky\/paws-agent)(?:['"]|\/)/.test(readFileSync(path, 'utf8'))) {
            throw new Error('External workspace import: ' + path);
        }
    };
    check(stagingDist);
    for (const dir of ['bin', 'scripts', 'tools/archives', 'tools/licenses']) {
        const source = join(packageDir, dir);
        cpSync(source, join(root, dir), { recursive: true, filter: path => {
            const info = lstatSync(path);
            if (!info.isDirectory() && !info.isFile()) throw new Error('Unexpected link in ' + dir);
            return true;
        } });
    }
    for (const file of readdirSync(packageDir).filter(name => /^(readme|licen[sc]e)(\.md|\.txt)?$/i.test(name))) {
        if (lstatSync(join(packageDir, file)).isFile()) copyFileSync(join(packageDir, file), join(root, file));
    }
    delete manifest.devDependencies;
    writeFileSync(join(root, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
    return root;
}

function packRelease(packageDir, stagingDist, requiredOutputs, destination) {
    const cwd = stagePackage(packageDir, stagingDist, requiredOutputs);
    mkdirSync(destination, { recursive: true });
    if (readdirSync(destination).length) throw new Error('CLI pack destination must be empty');
    const result = spawnSync('npm', ['pack', '--ignore-scripts', '--silent', '--pack-destination', destination],
        { cwd, stdio: 'inherit', shell: process.platform === 'win32' });
    if (result.error) throw result.error;
    const artifacts = readdirSync(destination);
    if (result.status !== 0 || artifacts.length !== 1 || !artifacts[0].endsWith('.tgz')) throw new Error('CLI packing failed');
}
module.exports = { stagePackage, packRelease };
