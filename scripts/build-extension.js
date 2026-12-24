import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/**
 * Assembles loadable extension folders from the built SDK.
 *
 * Chrome reads `extension/` directly (load unpacked). Firefox gets its own
 * directory because MV3 background differs: `background.service_worker` in
 * Chrome, `background.scripts` in Firefox.
 */
const bundle = path.resolve('dist/bookmarklet/jiratack.js');
if (!fs.existsSync(bundle)) {
  console.error('[JiraTack] SDK bundle missing. Run `npm run build` first.');
  process.exit(1);
}

// S10-02: never stamp the copied bundle with a hash that belongs to another
// build. The raw dist bundle still carries the placeholder, so its SHA-256 is
// the same value embed-sdk.js wrote to version.js. A mismatch means
// build:bookmarklet ran without embed-sdk (or the bundle was replaced).
const rawBundle = fs.readFileSync(bundle, 'utf8');
const bundleVersion = crypto.createHash('sha256').update(rawBundle).digest('hex').slice(0, 12);
const versionFile = path.resolve('src/lib/version.js');
const versionSource = fs.existsSync(versionFile) ? fs.readFileSync(versionFile, 'utf8') : '';
const declaredVersion = (versionSource.match(/SDK_VERSION\s*=\s*'([^']+)'/) || [])[1];
if (!declaredVersion || declaredVersion !== bundleVersion) {
  console.error(
    `[JiraTack] SDK version mismatch: dist/bookmarklet/jiratack.js hashes to ${bundleVersion} but `
    + `src/lib/version.js declares ${declaredVersion || 'nothing'}. Run \`npm run build\` first.`,
  );
  process.exit(1);
}

const SOURCE = 'src/extension';
const shared = ['background.js', 'bridge.js', 'connect.js', 'options.html', 'options.js'];

// The two packages are one release. A mismatched version means one of them
// was forgotten, and the store sees a version that is not the build.
const chromeManifest = JSON.parse(fs.readFileSync(path.join(SOURCE, 'manifest.chrome.json'), 'utf8'));
const firefoxManifest = JSON.parse(fs.readFileSync(path.join(SOURCE, 'manifest.firefox.json'), 'utf8'));
if (chromeManifest.version !== firefoxManifest.version) {
  console.error(
    `[JiraTack] manifest versions differ: Chrome ${chromeManifest.version}, Firefox ${firefoxManifest.version}.`,
  );
  process.exit(1);
}
const targets = [
  { dir: 'dist/extension-chrome', manifest: 'manifest.chrome.json' },
  { dir: 'dist/extension-firefox', manifest: 'manifest.firefox.json' },
];

// config parser lives with the shared modules so it can be unit tested
if (!fs.existsSync('src/shared/extensionConfig.js')) {
  console.error('[JiraTack] src/shared/extensionConfig.js missing.');
  process.exit(1);
}

for (const target of targets) {
  fs.mkdirSync(target.dir, { recursive: true });

  const copy = (from, to) => {
    const src = path.resolve(from);
    const dest = path.resolve(to);
    if (src === dest) return;
    fs.copyFileSync(src, dest);
  };

  copy(bundle, path.join(target.dir, 'sdk.js'));

  // Accessibility engine (D51): injected into the isolated world on demand.
  // It ships in the package because MV3 forbids fetching code at runtime.
  const axeSource = path.resolve('node_modules/axe-core/axe.min.js');
  if (!fs.existsSync(axeSource)) {
    console.error('[JiraTack] axe-core is missing. Run `npm install`.');
    process.exit(1);
  }
  copy(axeSource, path.join(target.dir, 'axe.js'));

  // Spelling engine (D51): its own bundle, injected on first use.
  const spellingSource = path.resolve('dist/spelling/spelling.js');
  if (!fs.existsSync(spellingSource)) {
    console.error('[JiraTack] spelling bundle missing. Run `npm run build` first.');
    process.exit(1);
  }
  copy(spellingSource, path.join(target.dir, 'spelling.js'));

  // dist keeps the placeholder; the extension must self-identify (D13/5.19).
  const sdkPath = path.join(target.dir, 'sdk.js');
  const source = fs.readFileSync(sdkPath, 'utf8');
  fs.writeFileSync(sdkPath, source.split('__JIRATACK_SDK_VERSION__').join(bundleVersion));

  for (const file of shared) {
    copy(path.join(SOURCE, file), path.join(target.dir, file));
  }

  if (target.manifest === 'manifest.chrome.json') {
    // Chrome's MV3 recorder needs an offscreen document; Firefox falls back to
    // getDisplayMedia in the page.
    copy(path.join(SOURCE, 'offscreen.html'), path.join(target.dir, 'offscreen.html'));
    copy(path.join(SOURCE, 'offscreen.js'), path.join(target.dir, 'offscreen.js'));
  }

  // shared config parser lives with the other shared modules so it is tested
  copy('src/shared/extensionConfig.js', path.join(target.dir, 'extensionConfig.js'));

  // icons are shared by every package
  const iconSource = path.resolve(SOURCE, 'icons');
  const iconTarget = path.resolve(target.dir, 'icons');
  fs.mkdirSync(iconTarget, { recursive: true });
  for (const file of fs.readdirSync(iconSource)) {
    fs.copyFileSync(path.join(iconSource, file), path.join(iconTarget, file));
  }
  copy(path.join(SOURCE, target.manifest), path.join(target.dir, 'manifest.json'));

  console.log(`[JiraTack] extension assembled at ${target.dir}`);
}

const manifest = JSON.parse(fs.readFileSync(path.resolve('dist/extension-chrome/manifest.json'), 'utf8'));
console.log(`[JiraTack] ${manifest.name} ${manifest.version} \u2014 load unpacked from ./dist/extension-chrome`);
