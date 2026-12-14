// Packages only what Lambda needs into .aws-build/ (no .env, data/ or dev tooling).
// The AWS SDK is provided by the Lambda Node.js runtime, so only runtime deps are installed.
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, '.aws-build');

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT);
for (const item of ['lambda.js', 'lib', 'public']) fs.cpSync(path.join(ROOT, item), path.join(OUT, item), { recursive: true });

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
fs.writeFileSync(path.join(OUT, 'package.json'), JSON.stringify({ name: pkg.name, version: pkg.version, private: true, type: 'module', dependencies: pkg.dependencies }, null, 2));
execSync('npm install --omit=dev --no-audit --no-fund --silent', { cwd: OUT, stdio: 'inherit' });

const files = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? files(path.join(dir, d.name)) : [path.join(dir, d.name)]));
const bytes = files(OUT).reduce((n, f) => n + fs.statSync(f).size, 0);
console.log(`Built .aws-build/ (${(bytes / 1024).toFixed(0)} KB).`);
