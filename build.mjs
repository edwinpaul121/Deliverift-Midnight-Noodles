/* Build: assemble the source into a deployable site in dist/.
 *
 * The playable page is one HTML file, but the CSS and JS are written out as
 * separate files rather than inlined. That is what lets the site run under a
 * Content-Security-Policy with no 'unsafe-inline' (see deploy/_headers).
 * three.js is copied out of node_modules so nothing is fetched from a CDN at
 * runtime: fewer third parties, no SRI to keep in step, and it still works
 * offline.
 */
import { readFileSync, writeFileSync, mkdirSync, cpSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const SRC = 'src', OUT = 'dist';
const parts = readdirSync(SRC).filter(f => /^\d\d-.*\.js$/.test(f)).sort();
if (!parts.length) throw new Error('no source files found in src/');

// start clean: the r128 vendor files must not linger next to the r160 ones
if (existsSync(join(OUT, 'vendor'))) rmSync(join(OUT, 'vendor'), { recursive: true, force: true });
mkdirSync(join(OUT, 'vendor'), { recursive: true });

let shell = readFileSync(join(SRC, 'shell.html'), 'utf8');

// 1. the stylesheet
cpSync(join(SRC, 'styles.css'), join(OUT, 'styles.css'));

// 2. concatenate the game source
const js = parts.map(f => readFileSync(join(SRC, f), 'utf8')).join('\n');
writeFileSync(join(OUT, 'game.js'), js);

// 3. vendor three.js r160, its loaders and Rapier from node_modules. The
//    loaders import the bare specifier 'three'; rewriting that to the local
//    module means no import map, which would be an inline script.
const need = ['three/build/three.module.js', 'three/examples/jsm/loaders/GLTFLoader.js',
  'three/examples/jsm/loaders/DRACOLoader.js', 'three/examples/jsm/utils/BufferGeometryUtils.js',
  '@dimforge/rapier3d-compat/rapier.es.js'];
const missing = need.filter(f => !existsSync(join('node_modules', f)));
if (missing.length) {
  throw new Error('missing from node_modules: ' + missing.join(', ') + '\n  run "npm install" first');
}
const V = join(OUT, 'vendor');
mkdirSync(join(V, 'loaders'), { recursive: true });
mkdirSync(join(V, 'utils'), { recursive: true });
cpSync(join('node_modules', 'three/build/three.module.js'), join(V, 'three.module.js'));
const local = (file, depth) => readFileSync(join('node_modules', file), 'utf8')
  .replace(/from\s+'three'/g, "from '" + '../'.repeat(depth) + "three.module.js'");
writeFileSync(join(V, 'loaders', 'GLTFLoader.js'), local('three/examples/jsm/loaders/GLTFLoader.js', 1));
writeFileSync(join(V, 'loaders', 'DRACOLoader.js'), local('three/examples/jsm/loaders/DRACOLoader.js', 1));
writeFileSync(join(V, 'utils', 'BufferGeometryUtils.js'), local('three/examples/jsm/utils/BufferGeometryUtils.js', 1));
// post-processing (bloom and the final tone-mapped output); they import each
// other by relative path, so the folder layout is kept as in three.js
mkdirSync(join(V, 'postprocessing'), { recursive: true });
mkdirSync(join(V, 'shaders'), { recursive: true });
['EffectComposer', 'RenderPass', 'ShaderPass', 'MaskPass', 'Pass', 'UnrealBloomPass', 'OutputPass'].forEach(n =>
  writeFileSync(join(V, 'postprocessing', n + '.js'), local('three/examples/jsm/postprocessing/' + n + '.js', 1)));
['CopyShader', 'LuminosityHighPassShader', 'OutputShader'].forEach(n =>
  writeFileSync(join(V, 'shaders', n + '.js'), local('three/examples/jsm/shaders/' + n + '.js', 1)));
cpSync(join('node_modules', 'three/examples/jsm/libs/draco/gltf'), join(V, 'draco'), { recursive: true });
cpSync(join('node_modules', '@dimforge/rapier3d-compat'), join(V, 'rapier'), { recursive: true,
  filter: f => !/\.d\.ts$|README|package\.json$/.test(f) || f.endsWith('rapier3d-compat') });
cpSync(join(SRC, 'boot.mjs'), join(OUT, 'boot.mjs'));
const vendored = true;
writeFileSync(join(OUT, 'index.html'), shell);

// 4. copy the models and anything else public
if (existsSync('public')) cpSync('public', OUT, { recursive: true });

const models = existsSync(join(OUT, 'models')) ? readdirSync(join(OUT, 'models')).filter(f => f.endsWith('.glb')) : [];
console.log(`built dist/ — ${parts.length} source files, ${models.length} models, three.js r160 + Rapier vendored`);
if (!models.length) console.warn('! no .glb models in public/models — cars will fall back to the built-in bodywork.');
