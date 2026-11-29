// Builds desktop/dist from the Android app's web code (one code base for both apps) and writes the
// version for the Windows build. The only difference: index.html also loads desktop.js before app.js.
import { cpSync, rmSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url)), root = join(here, '..');
const www = join(root, 'app/src/main/assets/www'), dist = join(here, 'dist');

rmSync(dist, { recursive: true, force: true });
cpSync(www, dist, { recursive: true });
copyFileSync(join(here, 'desktop.js'), join(dist, 'desktop.js'));

const idx = join(dist, 'index.html'), html = readFileSync(idx, 'utf8');
const tag = '<script type="module" src="app.js"></script>';
if (html.split(tag).length !== 2) throw new Error('index.html: app.js script tag not found exactly once');
writeFileSync(idx, html.replace(tag, '<script src="desktop.js"></script>\n' + tag));

const gradle = readFileSync(join(root, 'app/build.gradle.kts'), 'utf8');
const m = gradle.match(/val appVersion = "(\d+\.\d+\.\d+)"/);
if (!m) throw new Error('appVersion not found in app/build.gradle.kts');
writeFileSync(join(here, 'src-tauri/tauri.version.json'), JSON.stringify({ version: m[1] }) + '\n');
console.log(`dist ready, version ${m[1]}, build ${process.env.BUILD_NUMBER || 'local'}`);
