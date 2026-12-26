// Local Markdown links, and every `2srv …` command in README, docs and skill,
// checked against src/cli/commands.ts and the shipped template commands.
import {spawnSync} from 'node:child_process';
import {existsSync, readFileSync, readdirSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
function markdown(dir) {
  return readdirSync(dir, {withFileTypes: true}).flatMap(e =>
    e.isDirectory() ? markdown(join(dir, e.name)) : e.name.endsWith('.md') ? [join(dir, e.name)] : []);
}
const guides = [...['README.md', 'README.vi.md', 'SECURITY.md'].map(f => join(root, f)),
  ...markdown(join(root, 'docs')), ...markdown(join(root, 'skills'))];
// Commands are not checked in these: the changelog is history, and BRANDING.md
// names words not to use.
const linked = [...guides, ...['AGENTS.md', 'BRANDING.md', 'CHANGELOG.md'].map(f => join(root, f))];
// Extra files named on the command line are checked for commands only.
const commandFiles = [...guides, ...process.argv.slice(2).map(f => resolve(f))];
const errors = [];
for (const file of linked) {
  const content = readFileSync(file, 'utf8').replace(/^```[^\n]*\n[\s\S]*?^```\s*$/gm, '');
  for (const match of content.matchAll(/\]\(([^\s)]+)\)/g)) {
    const link = match[1];
    if (/^(?:[a-z][a-z0-9+.-]*:|#)/i.test(link)) continue;
    const path = decodeURIComponent(link.split('#')[0]);
    if (!existsSync(resolve(dirname(file), path))) errors.push(`${file}: broken link ${link}`);
  }
}

const dump = spawnSync('bun', ['-e', `
  import {commands} from './src/cli/commands';
  import {aliases, nouns, verbs} from './src/shared/cli/resource-request';
  import {connectionFlags} from './src/shared/cli/control-options';
  import {extensionRegistry} from './src/modules/extensions/application/registry';
  import {fileHelp} from './src/modules/source/cli/command';
  import {resourceHelp} from './src/cli/resources';
  console.log(JSON.stringify({commands, aliases, nouns, verbs, connectionFlags, fileHelp, resourceHelp,
    templates: extensionRegistry.flatMap(e => Object.entries(e.commands ?? {}))}));`], {cwd: root, encoding: 'utf8'});
if (dump.status !== 0) throw new Error(`Cannot read the command table with bun:\n${dump.error?.message ?? dump.stderr}`);
const {commands, aliases, nouns, verbs, connectionFlags, templates, fileHelp, resourceHelp} = JSON.parse(dump.stdout);

const flagsOf = lines => lines.flatMap(line => line.match(/(?<![\w-])(?:--[a-z][a-z-]*|-[fo](?![\w-]))/g) ?? []);
const starts = (path, words) => words.every((word, i) => path[i] === word);
// What `app NAME <op>` accepts without a template, and the verb each one is.
const appVerbs = {get: 'get', deploy: 'deploy', logs: 'logs', restart: 'reload', delete: 'delete', rollback: 'rollback', scale: 'scale', help: 'help'};

// Returns why `words` (everything after 2srv) is not a command, or undefined.
function problem(words) {
  const args = words.filter((w, i) => !connectionFlags.includes(w) && !connectionFlags.includes(words[i - 1]));
  if (!args.length || ['--version', '-v', 'version', '--help', '-h'].includes(args[0])) return;
  const end = args.findIndex(a => a.startsWith('-'));
  let lead = end < 0 ? args : args.slice(0, end);
  if (lead[0] === 'help') {
    const rest = lead.slice(1).filter(w => w !== 'legacy' && !/^[A-Z_]+$/.test(w));
    return commands.some(c => starts(c.path, rest.slice(0, c.path.length))) || !rest.length ? undefined : 'no help for it';
  }
  const flags = args.filter(a => /^--?[a-z]/.test(a)).map(a => a.split('=')[0]);
  // A placeholder for the command itself, as in `2srv COMMAND --help`.
  if (lead.length && /^[A-Z_]+$/.test(lead[0])) return;
  if (!lead.length) return 'no command';
  // Options the command table leaves to the longer help texts.
  let found, more = [];
  if (lead[0] === 'app' && lead.length > 1 && !(lead[1] in appVerbs)) {
    const op = lead[2] ?? 'get';
    if (/^[A-Z_<]/.test(op)) return;
    const template = templates.filter(([name]) => name === op);
    if (!(op in appVerbs) && !template.length) return `no app command "${op}"`;
    found = op in appVerbs
      ? commands.filter(c => c.path.join(' ') === appVerbs[op] || c.path.join(' ') === 'app')
      : [{usage: template.map(([, detail]) => detail.usage ?? ''), mutates: template.some(([, detail]) => !detail.readOnly)},
        ...commands.filter(c => c.path.join(' ') === op)];
    // A legacy server manifest instead of the saved connection.
    more = ['-f', '--file'];
  } else {
    const noun = w => nouns.includes(aliases[w] ?? w);
    if (noun(lead[0]) && verbs.includes(lead[1])) lead = [lead[1], lead[0], ...lead.slice(2)];
    if (lead[0] === 'get-log') lead = ['logs', ...lead.slice(1)];
    for (let n = lead.length; n > 0 && !found; n--) {
      const exact = commands.filter(c => c.path.length === n && starts(c.path, lead.slice(0, n)));
      if (!exact.length) continue;
      const deeper = commands.some(c => c.path.length > n && starts(c.path.slice(0, n), lead.slice(0, n)));
      if (deeper && lead.length > n) return `no command "${lead.slice(0, n + 1).join(' ')}"`;
      found = exact;
    }
    if (!found) return `no command "${lead.join(' ')}"`;
    if (verbs.includes(lead[0]) && lead[1] && !/[./]/.test(lead[1]) && !noun(lead[1])
      && !commands.some(c => c.path.length > 1 && starts(c.path, lead.slice(0, 2)))) return `no resource "${lead[1]}"`;
  }
  const allowed = new Set(['--help', '-h', '--json', ...connectionFlags, ...found.flatMap(c => flagsOf(c.usage)),
    ...(found.some(c => c.mutates) ? ['--apply'] : []), ...more]);
  if (verbs.includes(lead[0]) || lead[0] === 'apply' || lead[0] === 'plan') {
    // `VERB -f FILE` takes the source-file options, `VERB RESOURCE` the
    // resource ones; both take a legacy server manifest.
    const help = lead.length > 1 ? [resourceHelp, '--env-file'] : [fileHelp];
    for (const flag of [...flagsOf(help), '-f', '--file']) if (flag !== '--apply') allowed.add(flag);
  }
  const unknown = flags.filter(f => !allowed.has(f));
  if (unknown.length) return `unknown option ${unknown.join(', ')}`;
}

// `<a|b>` names several commands; square brackets mark what is optional.
function expand(text) {
  const choice = /<([a-z0-9-]+(?:\|[a-z0-9-]+)+)>/.exec(text);
  return choice ? choice[1].split('|').flatMap(word => expand(text.replace(choice[0], word))) : [text];
}
const invocation = /^(?:\$ )?(?:2srv|2server|bun (?:2server\/)?src\/cli\.ts)(?=\s|$)/;
function invocations(content) {
  const found = [];
  const prose = content.replace(/^[ \t]*```[^\n]*\n([\s\S]*?)^[ \t]*```\s*$/gm, (_, block) => {
    for (const line of block.replace(/\\\n\s*/g, ' ').split('\n'))
      found.push(...line.split(/&&|;| \| /).map(part => part.trim()));
    return '';
  });
  // A span may wrap over two lines of a paragraph, never over a blank one.
  for (const match of prose.matchAll(/`((?:[^`\n]|\n(?!\n))+)`/g)) found.push(match[1].replaceAll('\n', ' '));
  return found.filter(text => invocation.test(text));
}
let checked = 0;
for (const file of commandFiles) {
  for (const text of invocations(readFileSync(file, 'utf8'))) {
    checked++;
    const rest = text.replace(invocation, '').replace(/\s#.*$/, '').replace(/\s(?:2?>|<\s).*$/, '')
      .replace(/"[^"]*"|'[^']*'/g, 'VALUE');
    for (const variant of expand(rest)) {
      const why = problem(variant.replace(/[[\]…]/g, ' ').split(/\s+/).filter(Boolean));
      if (why) errors.push(`${file}: \`${text}\`: ${why}`);
    }
  }
}
if (errors.length) throw new Error(`Documentation problems:\n${[...new Set(errors)].join('\n')}`);
console.log(`Verified ${checked} commands and the local file links in ${linked.length} Markdown files (external URLs/anchors not checked)`);
