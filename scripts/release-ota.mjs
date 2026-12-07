#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

const rootDir = process.cwd();
const wwwDir = path.join(rootDir, 'www');
const updatesDir = path.join(rootDir, 'updates');
const manifestPath = path.join(updatesDir, 'version.json');
const bundleZipPath = path.join(updatesDir, 'www-bundle.zip');
const appJsPath = path.join(wwwDir, 'app.js');

fs.mkdirSync(updatesDir, { recursive: true });

let currentManifest = {
  version: '1.0.0',
  versionCode: 0,
  minApkVersionCode: 1,
  bundleUrl: 'https://raw.githubusercontent.com/void3001/mom_care_mobile/main/updates/www-bundle.zip',
  mandatory: false
};

if (fs.existsSync(manifestPath)) {
  try {
    currentManifest = { ...currentManifest, ...JSON.parse(fs.readFileSync(manifestPath, 'utf8')) };
  } catch (_) {}
}

const nextVersion = process.argv[2] || currentManifest.version || '1.0.0';
const nextCode = process.argv[2] ? (Number(currentManifest.versionCode || 0) + 1) : Math.max(1, Number(currentManifest.versionCode || 1));
const nextNotes = process.argv[3] || `MomCare v${nextVersion} mobile update.`;

// Keep APP_BUILTIN_VERSION & APP_BUILTIN_VERSION_CODE in sync inside www/app.js
if (fs.existsSync(appJsPath)) {
  let appJs = fs.readFileSync(appJsPath, 'utf8');
  appJs = appJs
    .replace(/const APP_BUILTIN_VERSION = '[^']*';/, `const APP_BUILTIN_VERSION = '${nextVersion}';`)
    .replace(/const APP_BUILTIN_VERSION_CODE = \d+;/, `const APP_BUILTIN_VERSION_CODE = ${nextCode};`);
  fs.writeFileSync(appJsPath, appJs, 'utf8');
}

if (fs.existsSync(bundleZipPath)) {
  fs.unlinkSync(bundleZipPath);
}

if (process.platform === 'win32') {
  const psCmd = `$ProgressPreference = 'SilentlyContinue'; Compress-Archive -Path '${wwwDir.replace(/'/g, "''")}\\*' -DestinationPath '${bundleZipPath.replace(/'/g, "''")}' -Force`;
  execSync(`powershell -NoProfile -Command "${psCmd}"`, { stdio: 'inherit' });
} else {
  execSync(`cd "${wwwDir}" && zip -r "${bundleZipPath}" .`, { stdio: 'inherit' });
}

const baseBundleUrl = (currentManifest.bundleUrl || 'https://raw.githubusercontent.com/void3001/mom_care_mobile/main/updates/www-bundle.zip').split('?')[0];
const manifest = {
  version: nextVersion,
  versionCode: nextCode,
  minApkVersionCode: currentManifest.minApkVersionCode || 1,
  releasedAt: new Date().toISOString(),
  releaseNotes: nextNotes,
  bundleUrl: `${baseBundleUrl}?v=${nextCode}`,
  mandatory: false
};

fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
console.log(`\n✅ Created OTA bundle for v${nextVersion} (versionCode ${nextCode})`);
console.log(`   - ${manifestPath}`);
console.log(`   - ${bundleZipPath}`);
console.log(`\nNext: git add updates www && git commit -m "Release v${nextVersion}" && git push`);
