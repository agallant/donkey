// Packs the plugin library (cargo build -p donkey) into what hosts load: Donkey.clap and
// Donkey.vst3 everywhere, plus Donkey.component (Audio Unit) on macOS. One library serves every
// format: it exports the CLAP entry point and clap-wrapper's VST3 and AU ones.
//
//   npm run plugin:bundle -- <library> <output folder>

import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const NAME = 'Donkey';
const ID = 'io.github.agallant.donkey';
const VENDOR = 'Donkey';
const DESCRIPTION = 'Wavetable, FM and additive synth with arpeggiator, parts and effects';
// Audio Unit codes: an instrument ("music device"); Apple reserves all-lowercase manufacturer codes.
const AU = { type: 'aumu', subtype: 'Dnky', manufacturer: 'Dnky' };

const [lib, out] = process.argv.slice(2);
if (!lib || !out) {
  console.error('Usage: plugin-bundle <library> <output folder>');
  process.exit(2);
}

const version = /\[workspace\.package\][^[]*?version\s*=\s*"([^"]+)"/.exec(readFileSync('plugin/Cargo.toml', 'utf8'))?.[1] ?? '0.0.0';
const [major = 0, minor = 0, patch = 0] = version.split('.').map((n) => Number.parseInt(n, 10) || 0);

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function plist(extra = ''): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key><string>English</string>
  <key>CFBundleExecutable</key><string>${NAME}</string>
  <key>CFBundleIdentifier</key><string>${ID}</string>
  <key>CFBundleName</key><string>${NAME}</string>
  <key>CFBundleDisplayName</key><string>${NAME}</string>
  <key>CFBundlePackageType</key><string>BNDL</string>
  <key>CFBundleSignature</key><string>????</string>
  <key>CFBundleShortVersionString</key><string>${version}</string>
  <key>CFBundleVersion</key><string>${version}</string>
  <key>CFBundleSupportedPlatforms</key><array><string>MacOSX</string></array>
  <key>LSMinimumSystemVersion</key><string>10.13</string>
  <key>NSHumanReadableCopyright</key><string>${xml(VENDOR)}</string>
  <key>NSHighResolutionCapable</key><true/>${extra}
</dict>
</plist>
`;
}

const audioComponents = `
  <key>NSPrincipalClass</key><string></string>
  <key>AudioComponents</key>
  <array>
    <dict>
      <key>name</key><string>${xml(`${VENDOR}: ${NAME}`)}</string>
      <key>description</key><string>${xml(DESCRIPTION)}</string>
      <key>factoryFunction</key><string>GetPluginFactoryAUV2</string>
      <key>manufacturer</key><string>${AU.manufacturer}</string>
      <key>subtype</key><string>${AU.subtype}</string>
      <key>type</key><string>${AU.type}</string>
      <key>version</key><integer>${(major << 16) | (minor << 8) | patch}</integer>
      <key>sandboxSafe</key><true/>
      <key>resourceUsage</key>
      <dict>
        <key>temporary-exception.files.all.read-write</key><true/>
      </dict>
    </dict>
  </array>`;

/** A fresh, empty path for one output. */
function fresh(path: string): string {
  rmSync(path, { recursive: true, force: true });
  return path;
}

mkdirSync(out, { recursive: true });
const made: string[] = [];

if (process.platform === 'darwin') {
  for (const [ext, extra] of [['clap', ''], ['vst3', ''], ['component', audioComponents]] as const) {
    const bundle = fresh(join(out, `${NAME}.${ext}`));
    mkdirSync(join(bundle, 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(join(bundle, 'Contents', 'PkgInfo'), 'BNDL????');
    writeFileSync(join(bundle, 'Contents', 'Info.plist'), plist(extra));
    copyFileSync(lib, join(bundle, 'Contents', 'MacOS', NAME));
    made.push(bundle);
  }
} else {
  const arm = process.arch === 'arm64';
  const clap = fresh(join(out, `${NAME}.clap`));
  copyFileSync(lib, clap);
  made.push(clap);
  // VST3's folder layout, which every current host reads.
  const windows = process.platform === 'win32';
  const tag = windows ? (arm ? 'arm64-win' : 'x86_64-win') : arm ? 'aarch64-linux' : 'x86_64-linux';
  const vst3 = fresh(join(out, `${NAME}.vst3`));
  const dir = join(vst3, 'Contents', tag);
  mkdirSync(dir, { recursive: true });
  copyFileSync(lib, join(dir, windows ? `${NAME}.vst3` : `${NAME}.so`));
  made.push(vst3);
}

console.log(`Bundled ${NAME} ${version}:\n${made.map((m) => `  ${m}`).join('\n')}`);
