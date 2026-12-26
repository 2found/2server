import {readFileSync, readdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {join, relative} from 'node:path';
const [pack] = JSON.parse(readFileSync(process.argv[2], 'utf8'));
for (const {path} of pack.files) {
  if (/(^|\/)(deployments|node_modules|tests|__pycache__|\.2server|\.git|\.release)(\/|$)|\.local\.|\.tfstate|\.(pem|key|p12|pfx|age|tfplan|tgz)$|(^|\/)\.env(?!\.example$)|(^|\/)secrets\.(env|json|ya?ml)$/.test(path)) throw new Error(`Private file in package: ${path}`);
}
for (const file of ['AGENTS.md', 'BRANDING.md', 'README.md', 'README.vi.md', 'CHANGELOG.md', 'LICENSE', 'SECURITY.md', 'docs/release.md', 'bin/2server.cjs', 'bin/updates.cjs', 'src/cli.ts', 'scripts/bootstrap.sh', 'scripts/metadata-firewall.py', 'scripts/app-networks.py', 'skills/2server/SKILL.md', 'terraform/gcp/access.tf', 'terraform/gcp/access/main.tf']) {
  if (!pack.files.some(f => f.path === file)) throw new Error(`Missing ${file}`);
}
// The licence in the package, package.json and both plugins agree.
const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const pkg = JSON.parse(read('package.json'));
if (pkg.license !== 'Apache-2.0') throw new Error(`package.json license is ${pkg.license}, expected Apache-2.0`);
if (!/Apache License\s+Version 2\.0, January 2004/.test(read('LICENSE'))) throw new Error('LICENSE is not the Apache-2.0 text');
for (const path of ['skills/.claude-plugin/plugin.json', 'skills/.codex-plugin/plugin.json']) {
  const {version, license} = JSON.parse(read(path));
  if (version !== pkg.version || license !== pkg.license) throw new Error(`${path} must have version ${pkg.version} and license ${pkg.license}`);
}
// Runtime imports, dynamic extension commands and YAML definitions all ship.
const sourceRoot = fileURLToPath(new URL('../src/', import.meta.url));
const packed = new Set(pack.files.map(file => file.path));
function checkSources(dir) {
  for (const entry of readdirSync(dir, {withFileTypes: true})) {
    const file = join(dir, entry.name);
    if (entry.name === '__pycache__') continue; // left by the tests; not packed
    if (entry.isDirectory()) checkSources(file);
    else if (!packed.has('src/' + relative(sourceRoot, file)))
      throw new Error(`Missing runtime source/asset: ${relative(sourceRoot, file)}`);
  }
}
checkSources(sourceRoot);
// Keep plugin manifests, skill scripts/references and both catalogs installable.
const pluginRoot = fileURLToPath(new URL('../skills/', import.meta.url));
function checkPlugin(dir) {
  for (const entry of readdirSync(dir, {withFileTypes: true})) {
    const file = join(dir, entry.name);
    if (entry.isDirectory()) checkPlugin(file);
    else if (!packed.has('skills/' + relative(pluginRoot, file)))
      throw new Error(`Missing plugin file: ${relative(pluginRoot, file)}`);
  }
}
checkPlugin(pluginRoot);
for (const file of ['.claude-plugin/marketplace.json', '.agents/plugins/marketplace.json']) {
  if (!packed.has(file)) throw new Error(`Missing marketplace catalog: ${file}`);
}
console.log(`Verified ${pack.files.length} public package files`);
