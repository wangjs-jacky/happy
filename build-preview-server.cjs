const path = require('node:path');
const root = path.join(__dirname,'packages/happy-server');
const pkg = require(path.join(root,'package.json'));
require('esbuild').buildSync({absWorkingDir:root,entryPoints:['sources/standalone.ts'],outfile:'dist/standalone.mjs',platform:'node',format:'esm',target:'node24',bundle:true,external:Object.keys(pkg.dependencies).filter(x=>!['@slopus/happy-wire','@paws/plugins'].includes(x)),banner:{js:'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);'}});
console.log('Server bundle built');
