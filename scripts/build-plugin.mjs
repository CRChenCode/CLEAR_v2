import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import JavaScriptObfuscator from 'javascript-obfuscator';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');
const sourceDir = path.join(repoRoot, 'plugin');
const outputDir = path.join(repoRoot, 'plugin-dist');

const jsEntries = [
  'background.js',
  'shared_detection_pipeline.js',
  'content_gpt.js',
  'content_gemini.js',
  'popup.js',
  'options.js',
];

const obfuscateEnabled = process.env.CLEAR_OBFUSCATE !== '0';

async function ensureCleanDir(dir) {
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(dir, { recursive: true });
}

async function copyNonJsAssets(srcDir, dstDir) {
  const entries = await fs.readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);

    if (entry.isDirectory()) {
      await fs.mkdir(dstPath, { recursive: true });
      await copyNonJsAssets(srcPath, dstPath);
      continue;
    }

    const shouldCopyJsAsset = entry.isFile() && entry.name.endsWith('.js') && srcPath.includes(`${path.sep}vendor${path.sep}`);
    if (entry.isFile() && (!entry.name.endsWith('.js') || shouldCopyJsAsset)) {
      await fs.copyFile(srcPath, dstPath);
    }
  }
}

async function buildJsFiles() {
  const entryPoints = jsEntries.map((name) => path.join(sourceDir, name));
  await esbuild.build({
    entryPoints,
    outdir: outputDir,
    bundle: false,
    minify: true,
    sourcemap: false,
    legalComments: 'none',
    charset: 'utf8',
    target: ['chrome120'],
    format: 'iife',
    logLevel: 'info',
  });
}

function obfuscateCode(code) {
  const result = JavaScriptObfuscator.obfuscate(code, {
    compact: true,
    simplify: true,
    renameGlobals: false,
    transformObjectKeys: false,
    deadCodeInjection: false,
    selfDefending: false,
    stringArray: true,
    stringArrayThreshold: 0.8,
    stringArrayWrappersCount: 1,
    stringArrayEncoding: [],
    splitStrings: false,
    unicodeEscapeSequence: false,
  });
  return result.getObfuscatedCode();
}

async function obfuscateBuiltJsFiles() {
  for (const fileName of jsEntries) {
    const filePath = path.join(outputDir, fileName);
    const code = await fs.readFile(filePath, 'utf8');
    const obfuscated = obfuscateCode(code);
    await fs.writeFile(filePath, obfuscated, 'utf8');
  }
}

async function run() {
  await ensureCleanDir(outputDir);
  await copyNonJsAssets(sourceDir, outputDir);
  await buildJsFiles();

  if (obfuscateEnabled) {
    await obfuscateBuiltJsFiles();
  }

  const mode = obfuscateEnabled ? 'minified + obfuscated' : 'minified';
  console.log(`Built extension to plugin-dist (${mode}).`);
  console.log('Load unpacked from: plugin-dist/');
}

run().catch((error) => {
  console.error('Build failed:', error);
  process.exitCode = 1;
});
