/* Bootstrap: three.js r160 and Rapier ship only as ES modules, while the game
 * is four plain scripts sharing one scope (src/01..04, concatenated into
 * game.js). This module loads the libraries, exposes them as the globals the
 * game expects — THREE (with the loaders hung off it, as r128 had them) and
 * RAPIER — waits for Rapier's WebAssembly to initialise, then starts the game.
 * The build rewrites the loaders' bare 'three' imports to the local copy, so
 * no import map (an inline script) is needed and the CSP stays strict.
 */
import * as THREE_NS from './vendor/three.module.js';
import { GLTFLoader } from './vendor/loaders/GLTFLoader.js';
import { DRACOLoader } from './vendor/loaders/DRACOLoader.js';
import { EffectComposer } from './vendor/postprocessing/EffectComposer.js';
import { RenderPass } from './vendor/postprocessing/RenderPass.js';
import { UnrealBloomPass } from './vendor/postprocessing/UnrealBloomPass.js';
import { OutputPass } from './vendor/postprocessing/OutputPass.js';
import RAPIER from './vendor/rapier/rapier.es.js';

const stat = document.getElementById('loadStat');
// the module namespace is frozen, so the game gets a plain copy it can extend
window.THREE = Object.assign({}, THREE_NS, { GLTFLoader, DRACOLoader, EffectComposer, RenderPass, UnrealBloomPass, OutputPass });

try {
  if (stat) stat.textContent = 'Starting the physics engine…';
  await RAPIER.init();
  window.RAPIER = RAPIER;
} catch (err) {
  // boot() reports this on the loading screen: the car needs Rapier to drive
  console.error('[noodles] Rapier failed to start:', err);
  window.RAPIER = null;
}

const s = document.createElement('script');
s.src = 'game.js';
document.body.appendChild(s);
