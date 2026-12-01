// Which test files the merge writer's trial executes (GY-499, GY-3192). The trial runs only the test
// files the change can affect; the install, the compiler configuration and the runner run every file,
// while a change limited to documentation runs none.
//
//   node scripts/ci-tests.mjs affected FILE...            the selection for changed FILEs: `mode: reason`, then
//                                                         the files it runs, one per line (every one when full)
//
// The dependency map is built from the source itself, parsed with TypeScript: a test depends on the
// modules it imports (static and literal dynamic imports), and through each only on the top-level
// declarations the names it takes reach — a class method once reached code reads its name — and on
// the paths a test or test helper reads as data (`'../docs/x.md'`, `join(root, 'e2e/cases')`). With
// a base revision (GRAPHYARD_SELECTION_BASE), a changed file selects only the tests needing the
// declarations its diff touches.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

export const defaultShardCount = 4;
export const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Every test file of the Node suite, as `npm test` runs it by default. */
export function listTestFiles(root = repositoryRoot) {
  return readdirSync(join(root, 'tests')).filter(name => name.endsWith('.test.ts')).sort().map(name => `tests/${name}`);
}

// ---- Shards ------------------------------------------------------------------------------------

/**
 * Splits `files` into `count` shards of as near as possible the same size: the files sorted, dealt
 * round-robin. Deterministic, so every shard job computes the same split independently.
 */
export function shardFiles(files, count = defaultShardCount) {
  if (!Number.isInteger(count) || count < 1) throw new Error(`Shard count must be a positive integer: ${count}`);
  const shards = Array.from({ length: count }, () => []);
  [...new Set(files)].sort().forEach((file, at) => shards[at % count].push(file));
  return shards;
}

/** `"I/N"` as `{ index, count }`, 1-based. */
export function parseShard(text) {
  const match = String(text).match(/^(\d+)\/(\d+)$/);
  const index = Number(match?.[1]), count = Number(match?.[2]);
  if (!match || index < 1 || count < 1 || index > count) throw new Error(`--shard takes I/N with 1 <= I <= N: ${text}`);
  return { index, count };
}

// ---- Affected tests ----------------------------------------------------------------------------

const codeExtension = /\.(?:[cm]?[jt]sx?)$/;
// Changes that alter every test's run without being imported by it: the install, the compiler's
// configuration, and the test runner, the reporters it starts and the sharding it imports.
const fullSuitePaths = [
  /^package(?:-lock)?\.json$/, /^\.npmrc$/, /^tsconfig[\w.-]*\.json$/,
  /^tests\/helpers\/(?:run-tests\.ts|bounded-tests\.mjs|ordered-tests\.mjs|file-durations\.mjs)$/, /^scripts\/ci-tests\.mjs$/,
];
// Documentation no test executes: prose a change cannot break, whether or not a test names its path.
const isDocumentation = file => file.startsWith('docs/') || file.endsWith('.md');
// Fast static rule checks always run in item trials and the release check, whatever the change selects (GY-3826).
// The schema generation guard is one (GY-4067): it reaches the SQL a table's projection embeds only through other
// modules, which an item trial's one-hop selection skips, and it is the check a DDL change must meet before it lands.
const staticRuleTests = [
  'tests/architecture.test.ts',
  'tests/architecture-pinned.test.ts',
  'tests/barrel-imports.test.ts',
  'tests/import-cycles.test.ts',
  'tests/no-old-name.test.ts',
  'tests/knip-clean.test.ts',
  'tests/schema-generation-guard.test.ts',
  'tests/owner-asks-only-for-passwords-money-credentials.test.ts',
  'tests/mainworks-settings-fallback.test.ts',
];
const staticRuleSet = new Set(staticRuleTests);

function trackedFiles(root) {
  try { return execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }).split('\0').filter(Boolean); }
  catch { return walk(root, '').filter(file => !file.startsWith('node_modules/') && !file.startsWith('.git/')); }
}
function walk(root, directory) {
  return readdirSync(join(root, directory), { withFileTypes: true }).flatMap(entry => {
    const path = directory ? `${directory}/${entry.name}` : entry.name;
    if (entry.name === 'node_modules' || entry.name === '.git') return [];
    return entry.isDirectory() ? walk(root, path) : [path];
  });
}

/**
 * The edges out of one file. `imports`: every file its relative module specifiers resolve to
 * (static and literal dynamic imports, re-exports, require, import.meta.resolve, new URL) — code it
 * runs. `shape`: the same edges per top-level declaration, so a walk can follow only what the names
 * it takes reach (`moduleShape`). `data`: the tracked paths a file outside src/ and web/ names in
 * text (`'../docs/x.md'`, `join(root, 'e2e/cases/a.json')`, a directory it lists) — files it reads.
 * A statement's `listed` holds the paths of its `data` it reaches only by listing a directory: it reads
 * the directory, not each file in it. `files` is the set of tracked files; `directories` maps a
 * directory to the files under it.
 */
function buildPathPattern(files) {
  const roots = [...new Set([...files].map(path => path.split('/')[0]))].filter(name => name !== '.' && name.length > 1).map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`(?<![\\w@.-])((?:\\.{1,2}/)*)((?:${roots.join('|')})(?:/[\\w.@-]+)*/?)(?![\\w@-])`, 'g');
}

export function fileEdges(file, text, files, directories, pathPattern = buildPathPattern(files)) {
  const data = new Set(), directory = posix.dirname(file);
  // Only a test or a test helper reads paths as data; a directory is data only of a file that lists
  // directories, and elsewhere a named directory is a fixture or a scope pattern.
  const scans = /\breaddir(?:Sync)?\b|\bglob\b/.test(text), reads = file.startsWith('tests/');
  const resolveIn = (path, named = false) => {
    const normal = posix.normalize(path).replace(/\/$/, '');
    if (normal.startsWith('..') || !normal || normal === '.') return [];
    // A path ending in a slash names a directory, never the module of that name beside it.
    if (!path.endsWith('/')) for (const candidate of [normal, normal.replace(/\.js$/, '.ts'), normal.replace(/\.js$/, '.tsx'), normal.replace(/\.mjs$/, '.mts'), `${normal}.ts`, `${normal}.tsx`, `${normal}.js`, `${normal}.mjs`, `${normal}/index.ts`, `${normal}/index.js`]) {
      if (files.has(candidate)) return [candidate];
    }
    return directories.has(normal) && (!named || scans) ? Object.assign([...directories.get(normal)], { listing: true }) : [];
  };
  const shape = moduleShape(file, text, specifier => /^\.{1,2}\//.test(specifier) ? resolveIn(posix.join(directory, specifier)) : []);
  const imports = new Set([...shape.imports]);
  if (!reads) return { imports, shape, data };
  // Paths named in a statement's strings, relative to the file or to the repository root.
  for (const statement of shape.statements.flatMap(statement => [statement, ...statement.members])) {
    statement.data = new Set(); statement.listed = new Set();
    const named = new Set();
    for (const [, up, path] of statement.strings.join('\n').matchAll(pathPattern)) {
      const relative = up ? resolveIn(posix.join(directory, up + path), true) : [], found = relative.length ? relative : resolveIn(path, true);
      for (const target of found) if (!imports.has(target)) { statement.data.add(target); data.add(target); if (!found.listing) named.add(target); }
    }
    for (const target of statement.data) if (!named.has(target)) statement.listed.add(target);
  }
  return { imports, shape, data };
}

let typescript;
/**
 * A module's top-level structure, parsed with TypeScript: `statements`, each with the local names it
 * declares, the local names it references and the modules it loads itself (a dynamic import,
 * require, new URL); `bindings`, each imported local name and the module and name it takes (`null`:
 * the whole module); `exports`, each exported name and its local name or the module it re-exports
 * it from; `stars`, the modules `export *` passes on; `effects`, the indexes of statements that run
 * for their effect (no declaration), and `imports`, every module it loads. Type-only syntax is erased
 * before a test runs, so it references nothing.
 */
export function moduleShape(file, text, resolveSpecifier) {
  typescript ??= createRequire(import.meta.url)('typescript');
  const ts = typescript, kind = /\.[cm]?jsx?$/.test(file) ? ts.ScriptKind.JS : file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  const shape = { statements: [], bindings: new Map(), exports: new Map(), stars: [], effects: [], imports: new Set(), loads: [], spans: [] };
  const specifier = node => node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? resolveSpecifier(node.text) : [];
  const exported = node => node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword);
  const isDefault = node => node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.DefaultKeyword);
  const patternNames = (name, into) => { if (ts.isIdentifier(name)) into.add(name.text); else for (const element of name.elements ?? []) if (!ts.isOmittedExpression(element)) patternNames(element.name, into); return into; };
  const load = targets => { for (const target of targets) shape.imports.add(target); return targets; };
  // What a statement references and loads: every identifier outside type syntax, every module a call
  // names, the strings it holds and the property names it reads (`a.name`, `a['name']`, `{ name } = a`).
  const scan = (node, part, skip) => {
    if (ts.isTypeNode(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || skip?.has(node)) return;
    const named = (ts.isPropertyAccessExpression(node.parent) || ts.isPropertyAssignment(node.parent) || ts.isMethodDeclaration(node.parent) || ts.isPropertyDeclaration(node.parent) || ts.isGetAccessor(node.parent) || ts.isSetAccessor(node.parent)) && node.parent.name === node;
    // A property name (`a.name`, `{ name: a }`) names no local; a shorthand `{ name }` does.
    if (ts.isIdentifier(node) && !named) part.refs.add(node.text);
    if ((ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) && ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) part.props.add(node.text);
    if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) part.props.add(node.argumentExpression.text);
    if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) { const key = node.propertyName ?? node.name; if (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) part.props.add(key.text); }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateLiteralToken(node)) part.strings.push(node.text);
    if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && node.arguments?.length) {
      const callee = node.expression, name = callee.kind === ts.SyntaxKind.ImportKeyword ? 'import' : ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : '';
      if (['import', 'require', 'resolve', 'URL'].includes(name)) for (const target of load(specifier(node.arguments[0]))) part.loads.push({ target, name: name === 'import' ? taken(node) : null });
    }
    ts.forEachChild(node, child => scan(child, part, skip));
  };
  // The names a dynamic import takes: `const { a, b } = await import(...)` or `(await import(...)).a`; else the whole module.
  const taken = call => {
    let node = call.parent;
    while (ts.isParenthesizedExpression(node)) node = node.parent;
    if (!ts.isAwaitExpression(node)) return null;
    do node = node.parent; while (ts.isParenthesizedExpression(node));
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.name)) return new Set([node.name.text]);
    if (!ts.isVariableDeclaration(node) || !ts.isObjectBindingPattern(node.name) || node.name.elements.some(element => element.dotDotDotToken || !ts.isIdentifier(element.propertyName ?? element.name))) return null;
    return new Set(node.name.elements.map(element => (element.propertyName ?? element.name).text));
  };
  const part = (node, skip) => { const scanned = { refs: new Set(), loads: [], strings: [], props: new Set() }; scan(node, scanned, skip); return scanned; };
  const line = position => source.getLineAndCharacterOfPosition(position).line + 1;
  const statement = (node, declares) => {
    // A class's methods and accessors are parts of their own, needed once reached code reads their name.
    const methods = ts.isClassDeclaration(node) ? node.members.filter(member => (ts.isMethodDeclaration(member) || ts.isGetAccessor(member) || ts.isSetAccessor(member)) && member.body && (ts.isIdentifier(member.name) || ts.isPrivateIdentifier(member.name) || ts.isStringLiteral(member.name))) : [];
    const scanned = part(node, new Set(methods)), owner = [...declares][0];
    const members = methods.map(member => ({ name: member.name.text, declares: new Set([`${owner}.${member.name.text}`]), ...part(member), first: line(member.getStart(source)), last: line(member.end) }));
    for (const name of declares) scanned.refs.delete(name);
    shape.statements.push({ declares, ...scanned, members });
    // A statement declaring nothing runs on load, except the entry-point guard, which runs only when
    // the file is the process's main module.
    if (!declares.size && !(ts.isIfStatement(node) && /process\.argv\[1\]/.test(node.expression.getText(source)) && /import\.meta\.(?:url|filename|main)/.test(node.expression.getText(source)))) shape.effects.push(shape.statements.length - 1);
  };
  // Each top-level statement's last line and what a change inside it touches: the names it declares
  // (a method, its class and its own name), none for type-only syntax, or `null` for the whole module
  // (an import, an export list, an effect).
  const span = (node, names) => {
    for (const member of shape.statements.at(-1)?.members ?? []) if (names && ts.isClassDeclaration(node)) shape.spans.push({ first: member.first, last: member.last, names: member.declares });
    shape.spans.push({ last: line(node.end), names: names && shape.effects.includes(shape.statements.length - 1) ? null : names });
  };
  for (const node of source.statements) {
    if (ts.isImportDeclaration(node)) {
      const targets = load(specifier(node.moduleSpecifier)), clause = node.importClause;
      // An import touches the declarations using its bindings.
      span(node, clause?.isTypeOnly ? new Set() : clause ? { bindings: new Set([clause.name?.text, clause.namedBindings && ts.isNamespaceImport(clause.namedBindings) ? clause.namedBindings.name.text : undefined, ...(clause.namedBindings && !ts.isNamespaceImport(clause.namedBindings) ? clause.namedBindings.elements.map(element => element.name.text) : [])].filter(Boolean)) } : null);
      if (!clause) { shape.loads.push(...targets); continue; }
      if (clause.isTypeOnly) continue;
      for (const target of targets) {
        if (clause.name) shape.bindings.set(clause.name.text, { target, name: 'default' });
        const named = clause.namedBindings;
        if (named && ts.isNamespaceImport(named)) shape.bindings.set(named.name.text, { target, name: null });
        else for (const element of named?.elements ?? []) if (!element.isTypeOnly) shape.bindings.set(element.name.text, { target, name: (element.propertyName ?? element.name).text });
      }
    } else if (ts.isExportDeclaration(node)) {
      // An export list touches the declarations it exports; a re-export, the whole module.
      span(node, node.isTypeOnly ? new Set() : !node.moduleSpecifier && node.exportClause && !ts.isNamespaceExport(node.exportClause) ? new Set(node.exportClause.elements.map(element => (element.propertyName ?? element.name).text)) : null);
      if (node.isTypeOnly) continue;
      const targets = node.moduleSpecifier ? load(specifier(node.moduleSpecifier)) : null, clause = node.exportClause;
      if (targets && !clause) shape.stars.push(...targets);
      else if (targets && ts.isNamespaceExport(clause)) for (const target of targets) shape.exports.set(clause.name.text, { target, name: null });
      else for (const element of clause?.elements ?? []) {
        if (element.isTypeOnly) continue;
        const name = (element.propertyName ?? element.name).text;
        if (targets) for (const target of targets) shape.exports.set(element.name.text, { target, name });
        else shape.exports.set(element.name.text, { local: name });
      }
    } else if (ts.isExportAssignment(node)) {
      shape.exports.set('default', { local: '*default' }); statement(node, new Set(['*default'])); span(node, new Set(['*default']));
    } else if (ts.isImportEqualsDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.DeclareKeyword)) {
      span(node, ts.isImportEqualsDeclaration(node) ? null : new Set());
    } else if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isEnumDeclaration(node) || ts.isModuleDeclaration(node)) {
      const name = node.name && ts.isIdentifier(node.name) ? node.name.text : '*default';
      if (exported(node)) shape.exports.set(isDefault(node) ? 'default' : name, { local: name });
      statement(node, new Set([name])); span(node, new Set([name]));
    } else if (ts.isVariableStatement(node)) {
      const names = new Set();
      for (const declaration of node.declarationList.declarations) patternNames(declaration.name, names);
      if (exported(node)) for (const name of names) shape.exports.set(name, { local: name });
      statement(node, names); span(node, names);
    } else { statement(node, new Set()); span(node, null); }
  }
  shape.declaring = new Map();
  shape.statements.forEach((statement, at) => { for (const name of statement.declares) shape.declaring.set(name, [...(shape.declaring.get(name) ?? []), at]); });
  return shape;
}

/**
 * The dependency map: every tracked file some test file reaches, mapped to the test files that
 * reach it. A test reaches the modules it loads, and from each module only what the names it takes
 * reference — the declarations behind them, the statements every load runs, and the modules those
 * load — transitively; and the paths it or anything it loads outside src/ and web/ reads as data,
 * which are not followed further. A test file maps to itself. `map.declarations` holds, per file, the
 * tests each top-level declaration is needed by; `map.readers` the tests reading each file as data; `map.listers` the tests whose
 * only link to a file is listing its directory; `map.reverse` every code file's importers (built on first use), and
 * `map.texts` each test file's text, for placing a file the map does not hold.
 */
export function dependencyMap(root = repositoryRoot, tests = listTestFiles(root)) {
  const push = (into, key, value) => { let list = into.get(key); if (!list) { list = []; into.set(key, list); } list.push(value); };
  const tracked = trackedFiles(root).filter(file => existsSync(join(root, file)));
  const files = new Set(tracked), directories = new Map(), pathPattern = buildPathPattern(files);
  for (const file of tracked) {
    const parts = file.split('/');
    for (let at = 1; at < parts.length; at++) push(directories, parts.slice(0, at).join('/'), file);
  }
  const none = { imports: new Set(), shape: null, data: new Set() }, edgeCache = new Map(), texts = new Map();
  const text = file => { if (!texts.has(file)) texts.set(file, readFileSync(join(root, file), 'utf8')); return texts.get(file); };
  const edgesOf = file => {
    if (!edgeCache.has(file)) edgeCache.set(file, codeExtension.test(file) && files.has(file) ? fileEdges(file, text(file), files, directories, pathPattern) : none);
    return edgeCache.get(file);
  };
  // Whether `name` is exported by `file`, itself or through its `export *`.
  const provides = (file, name, seen = new Set()) => {
    const shape = edgesOf(file).shape;
    if (!shape || seen.has(file)) return false;
    seen.add(file);
    return shape.exports.has(name) || shape.stars.some(target => provides(target, name, seen));
  };
  const reach = test => {
    // Each module with the names asked of it so far (`null`: all); only newly asked names are queued.
    const asked = new Map([[test, null]]), modules = [[test, null, true]], statements = [], done = new Map(), read = new Set(), listed = new Set(), used = new Map(), props = new Set();
    let methods = [];
    const ask = (file, names) => {
      const had = asked.has(file);
      if (!had) { asked.set(file, names === null ? null : new Set(names)); modules.push([file, names, true]); return; }
      const before = asked.get(file);
      if (before === null) return;
      if (names === null) { asked.set(file, null); modules.push([file, null, false]); return; }
      let added = null;
      for (const name of names) if (!before.has(name)) { before.add(name); (added ??= []).push(name); }
      if (added) modules.push([file, added, false]);
    };
    const askSingle = (file, name) => {
      const had = asked.has(file);
      if (!had) { asked.set(file, name === null ? null : new Set([name])); modules.push([file, name === null ? null : [name], true]); return; }
      const before = asked.get(file);
      if (before === null) return;
      if (name === null) { asked.set(file, null); modules.push([file, null, false]); return; }
      if (!before.has(name)) { before.add(name); modules.push([file, [name], false]); }
    };
    const askBinding = ({ target, name }) => askSingle(target, name);
    const want = (file, at) => {
      let seen = done.get(file);
      if (!seen) { seen = new Set(); done.set(file, seen); }
      if (!seen.has(at)) { seen.add(at); statements.push([file, at]); }
    };
    const take = (file, shape, part) => {
      for (const name of part.declares) { let set = used.get(file); if (!set) { set = new Set(); used.set(file, set); } set.add(name); }
      for (const { target, name } of part.loads) ask(target, name);
      for (const target of part.data ?? []) (part.listed.has(target) ? listed : read).add(target);
      for (const name of part.props) props.add(name);
      for (const ref of part.refs) if (shape.bindings.has(ref)) askBinding(shape.bindings.get(ref)); else for (const at of shape.declaring.get(ref) ?? []) want(file, at);
    };
    for (;;) {
      if (modules.length) {
        const [file, names, first] = modules.pop(), { shape } = edgesOf(file);
        if (!shape) continue;
        if (first) {
          for (const target of shape.loads) ask(target, []);
          for (const at of shape.effects) want(file, at);
        }
        if (names === null) {
          for (let at = 0; at < shape.statements.length; at++) want(file, at);
          for (const target of shape.stars) askSingle(target, null);
          for (const [, entry] of shape.exports) {
            if (entry.local) for (const at of shape.declaring.get(entry.local) ?? []) want(file, at);
            else askBinding(entry);
          }
        } else {
          for (const name of names) {
            const entry = shape.exports.get(name);
            if (entry) {
              if (entry.local) for (const at of shape.declaring.get(entry.local) ?? []) want(file, at);
              else askBinding(entry);
            } else {
              for (const target of shape.stars) if (provides(target, name)) askSingle(target, name);
            }
          }
        }
      } else if (statements.length) {
        const [file, at] = statements.pop(), { shape } = edgesOf(file), statement = shape.statements[at];
        take(file, shape, statement);
        for (const member of statement.members) methods.push([file, shape, member]);
      } else {
        const ready = [], remaining = [];
        for (const entry of methods) (props.has(entry[2].name) ? ready : remaining).push(entry);
        if (!ready.length) break;
        methods = remaining;
        for (const [file, shape, member] of ready) take(file, shape, member);
      }
    }
    const files = new Set([...asked.keys(), ...read]);
    return { files, read, used, listed: [...listed].filter(file => !files.has(file)) };
  };
  const map = new Map(), declarations = new Map(), readers = new Map(), listers = new Map();
  for (const test of tests) {
    const { files: reached, read, used, listed } = reach(test);
    for (const file of reached) push(map, file, test);
    for (const file of listed) { push(map, file, test); push(listers, file, test); }
    for (const file of read) push(readers, file, test);
    for (const [file, names] of used) {
      let byName = declarations.get(file);
      if (!byName) { byName = new Map(); declarations.set(file, byName); }
      for (const name of names) push(byName, name, test);
    }
  }
  map.declarations = declarations; map.readers = readers; map.listers = listers;
  // GY-3750: per file, the tests importing each exported name (`*`: the whole module), directly or through re-exports.
  const importerSets = new Map();
  const imported = (test, target, name, seen = new Set()) => {
    const key = `${target}\0${name}`, shape = edgesOf(target).shape;
    if (seen.has(key)) return;
    seen.add(key);
    let names = importerSets.get(target);
    if (!names) { names = new Map(); importerSets.set(target, names); }
    const at = name ?? '*';
    let set = names.get(at);
    if (!set) { set = new Set(); names.set(at, set); }
    set.add(test);
    if (!shape) return;
    if (name === null) { for (const [, entry] of shape.exports) if (!entry.local) imported(test, entry.target, entry.name, seen); for (const star of shape.stars) imported(test, star, null, seen); return; }
    const entry = shape.exports.get(name);
    if (entry && !entry.local) imported(test, entry.target, entry.name, seen);
    else if (!entry) for (const star of shape.stars) if (provides(star, name)) imported(test, star, name, seen);
  };
  for (const test of tests) {
    const shape = edgesOf(test).shape;
    if (!shape) continue;
    for (const { target, name } of shape.bindings.values()) imported(test, target, name);
    for (const statement of shape.statements) for (const { target, name } of statement.loads) for (const each of name === null ? [null] : [...name]) imported(test, target, each);
  }
  map.importers = new Map();
  for (const [target, names] of importerSets) map.importers.set(target, new Map([...names].map(([at, set]) => [at, [...set]])));
  // Built on first use (only a file the map does not hold needs it): it parses every tracked file.
  let reverse = null;
  Object.defineProperty(map, 'reverse', { get() {
    if (!reverse) { reverse = new Map(); for (const file of tracked) for (const next of edgesOf(file).imports) push(reverse, next, file); }
    return reverse;
  } });
  map.texts = new Map(tests.filter(test => files.has(test)).map(test => [test, text(test)]));
  return map;
}

/**
 * The tests for a file the map does not hold: those reaching or naming it, or any file that imports
 * it, transitively. A test names a file by its file name (a code file's with any code extension).
 */
function unmappedTests(file, map) {
  const seen = new Set([file]), queue = [file];
  while (queue.length) for (const next of map.reverse?.get(queue.pop()) ?? []) if (!seen.has(next)) { seen.add(next); queue.push(next); }
  const selected = new Set();
  for (const path of seen) {
    for (const test of map.get(path) ?? []) selected.add(test);
    const name = posix.basename(path), stem = name.replace(codeExtension, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const named = new RegExp(`(?<![\\w-])${codeExtension.test(name) ? `${stem}\\.[cm]?[jt]sx?` : name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`);
    for (const [test, text] of map.texts ?? []) if (named.test(text)) selected.add(test);
  }
  return selected;
}

/**
 * The top-level declarations each changed code file's diff from `base` to `head` (default: the
 * working tree) touches, on both sides of every hunk, or `null` for a file the change touches as a whole: a
 * test file, an import, an export list or a statement run on load, or a diff git cannot answer.
 */
export function changedDeclarations(changed, base, root = repositoryRoot, head = null) {
  const result = new Map();
  for (const file of changed) {
    if (!codeExtension.test(file) || /\.test\.[cm]?[jt]sx?$/.test(file)) { result.set(file, null); continue; }
    let diff;
    try { diff = execFileSync('git', ['diff', '-U0', '--no-renames', '--no-ext-diff', base, ...(head ? [head] : []), '--', file], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }); }
    catch { result.set(file, null); continue; }
    const show = revision => { try { return execFileSync('git', ['show', `${revision}:${file}`], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; } };
    const side = text => text === null ? null : moduleShape(file, text, () => []);
    const before = side(show(base)), after = side(head ? show(head) : existsSync(join(root, file)) ? readFileSync(join(root, file), 'utf8') : null);
    let names = new Set();
    const touch = (shape, from, count) => {
      for (let line = from; line < from + count && names; line++) {
        const span = shape?.spans.find(entry => (entry.first ?? 0) <= line && line <= entry.last);
        if (!shape || span?.names === null) names = null;
        else if (span?.names.bindings) for (const statement of shape.statements.flatMap(statement => [statement, ...statement.members])) { if ([...span.names.bindings].some(binding => statement.refs.has(binding))) { if (!statement.declares.size) names = null; else for (const name of statement.declares) names?.add(name); } }
        else if (span) for (const name of span.names) names.add(name);
      }
    };
    for (const [, from, count = '1', to, length = '1'] of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) { touch(before, Number(from), Number(count)); touch(after, Number(to), Number(length)); }
    result.set(file, names);
  }
  return result;
}

/**
 * GY-3750: for an item's trial, the exported names of each changed src file a change confined to
 * function bodies and non-exported code reaches — the changed top-level declarations and every one
 * using them, in the file — or `null` when the change alters an exported signature, a type, an
 * export, a statement run on load, a test, a new or deleted file, or any file outside src/.
 */
export function changedExports(changed, base, root = repositoryRoot, head = null) {
  typescript ??= createRequire(import.meta.url)('typescript');
  const ts = typescript, result = new Map();
  const show = (revision, file) => { try { return execFileSync('git', ['show', `${revision}:${file}`], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; } };
  // A file's outline — what a change must leave alone to stay narrow — and each top-level name's text and the identifiers it uses.
  const read = (file, text) => {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const listed = new Map();
    for (const node of source.statements) if (ts.isExportDeclaration(node) && !node.moduleSpecifier && node.exportClause && ts.isNamedExports(node.exportClause)) for (const element of node.exportClause.elements) listed.set((element.propertyName ?? element.name).text, [...(listed.get((element.propertyName ?? element.name).text) ?? []), element.name.text]);
    const bodiless = node => {
      let out = '', at = node.getStart(source);
      const visit = child => {
        const body = (ts.isFunctionLike(child) && child.body) || null;
        if (body) { out += text.slice(at, body.getStart(source)) + '{}'; at = body.end; ts.forEachChild(child, inner => { if (inner !== body) visit(inner); }); }
        else ts.forEachChild(child, visit);
      };
      visit(node);
      return out + text.slice(at, node.end);
    };
    const outline = [], names = new Map(), effects = new Set(), imports = new Map();
    const uses = (node, into = new Set()) => { const collect = child => { if (ts.isIdentifier(child)) into.add(child.text); ts.forEachChild(child, collect); }; collect(node); return into; };
    for (const node of source.statements) {
      const exported = node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword), isDefault = node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.DefaultKeyword);
      const declared = ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isEnumDeclaration(node) ? [node.name?.text ?? 'default']
        : ts.isVariableStatement(node) ? node.declarationList.declarations.flatMap(declaration => ts.isIdentifier(declaration.name) ? [declaration.name.text] : [null]) : [];
      // An import is each local binding's module and imported name: a binding that changes changes every body using it.
      if (ts.isImportDeclaration(node) && node.importClause) {
        const from = node.moduleSpecifier.getText(source), clause = node.importClause, named = clause.namedBindings;
        if (clause.name) imports.set(clause.name.text, `${from}:default`);
        if (named && ts.isNamespaceImport(named)) imports.set(named.name.text, `${from}:*`);
        else for (const element of named?.elements ?? []) imports.set(element.name.text, `${from}:${(element.propertyName ?? element.name).text}`);
        continue;
      }
      if (!declared.length || declared.includes(null)) { outline.push(node.getText(source)); if (!ts.isExportDeclaration(node) && !ts.isInterfaceDeclaration(node) && !ts.isTypeAliasDeclaration(node)) uses(node, effects); continue; }
      const exports = declared.flatMap(name => exported ? [isDefault ? 'default' : name] : listed.get(name) ?? []);
      if (exports.length) outline.push(bodiless(node));
      for (const name of declared) names.set(name, { text: node.getText(source), uses: uses(node), exports });
    }
    return { outline: outline.join('\n'), names, effects, imports };
  };
  for (const file of changed) {
    if (isDocumentation(file)) continue;
    if (!file.startsWith('src/') || !/\.[cm]?tsx?$/.test(file) || /\.test\.[cm]?tsx?$/.test(file)) return null;
    const before = show(base, file), after = head ? show(head, file) : existsSync(join(root, file)) ? readFileSync(join(root, file), 'utf8') : null;
    if (before === null || after === null) return null;
    const old = read(file, before), now = read(file, after);
    if (old.outline !== now.outline || [...now.imports].some(([name, from]) => old.imports.has(name) && old.imports.get(name) !== from)) return null;
    const reached = new Set([...now.names].filter(([name, entry]) => old.names.get(name)?.text !== entry.text).map(([name]) => name));
    for (const name of old.names.keys()) if (!now.names.has(name)) reached.add(name);
    // An import added or removed reaches the declarations using it, whose own text changed with it too.
    for (const name of new Set([...old.imports.keys(), ...now.imports.keys()])) if (old.imports.has(name) !== now.imports.has(name)) reached.add(name);
    for (let grew = true; grew;) {
      grew = false;
      for (const [name, entry] of now.names) if (!reached.has(name) && [...reached].some(used => entry.uses.has(used))) { reached.add(name); grew = true; }
    }
    // A statement run on load, or an export list, that uses what changed changes every importer.
    if ([...reached].some(name => now.effects.has(name))) return null;
    result.set(file, new Set([...reached].flatMap(name => now.names.get(name)?.exports ?? [])));
  }
  return result;
}

/**
 * The test files a change affects, the full suite and why, or nothing. The full suite runs when a
 * changed file is the install or configuration, or when the changed files are unknown. A changed file
 * selects the tests reaching it — only those needing the declarations it touches, where `declarations`
 * (`changedDeclarations`) names them — and a file the map does not hold the tests that import or name
 * it. A change limited to documentation selects nothing: no test executes it. A narrowed selection
 * (`declarations` given: an item's trial against its base) skips the tests whose only link to a
 * changed file is listing its directory (GY-3541); the batch gate selects with no base and runs them.
 * `exports` (`changedExports`, an item's trial only) narrows to the direct importers (GY-3866).
 */
export function selectAffected(changed, map, tests, declarations, exports) {
  const all = selectWhole(changed, map, tests, declarations);
  if (exports === undefined) return all;
  if (!changed || changed.some(file => fullSuitePaths.some(pattern => pattern.test(file)))) return { ...all, reason: `selected ${all.files.length} of ${all.files.length} reachable: ${all.reason}` };
  // GY-3866: an item's trial runs only the tests importing a changed file directly (one hop) — of a
  // change confined to function bodies and non-exported src code (GY-3750), only those importing the
  // exported names it reaches — the tests reading it as data, changed tests and the static rules; the
  // release check's sweep runs the transitive importers.
  const direct = new Set(changed.flatMap(file => {
    const names = map.importers?.get(file), reached = exports?.get(file);
    const importers = !names ? [] : reached ? [...reached, '*'].flatMap(name => names.get(name) ?? []) : [...names.values()].flat();
    return [file, ...importers, ...(map.readers?.get(file) ?? [])];
  }));
  const files = all.files.filter(test => direct.has(test) || staticRuleSet.has(test));
  return { mode: 'affected', reason: `selected ${files.length} of ${all.files.length} reachable: the trial runs the direct importers of ${changed.length} changed file(s)`, files };
}

function selectWhole(changed, map, tests, declarations) {
  if (!changed) return { mode: 'full', reason: 'the changed files are unknown', files: tests };
  const effective = changed.filter(file => !isDocumentation(file));
  if (!effective.length) return { mode: 'affected', reason: `${changed.length} changed file(s) are documentation only`, files: [] };
  for (const file of effective) if (fullSuitePaths.some(pattern => pattern.test(file))) return { mode: 'full', reason: `${file} changes the install, the test runner or configuration`, files: tests };
  const testsFor = file => {
    if (!map.has(file)) return [...unmappedTests(file, map)];
    const names = declarations?.get(file), listers = declarations ? map.listers?.get(file) ?? [] : [];
    return names ? [...(map.readers?.get(file) ?? []), ...[...names].flatMap(name => map.declarations?.get(file)?.get(name) ?? [])] : map.get(file).filter(test => !listers.includes(test));
  };
  const selected = new Set([...effective.flatMap(testsFor), ...staticRuleTests.filter(test => tests.includes(test))]);
  if (selected.size === tests.length) return { mode: 'full', reason: `every test file reaches the ${effective.length} changed file(s)`, files: tests };
  return { mode: 'affected', reason: `${selected.size} of ${tests.length} test files are affected by ${effective.length} changed file(s)`, files: tests.filter(test => selected.has(test)) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'affected') {
    // GRAPHYARD_SELECTION_BASE (the merge writer's trial sets its base tip) narrows each changed file to the declarations its diff touches.
    const base = process.env.GRAPHYARD_SELECTION_BASE;
    // GRAPHYARD_SELECTION_IMPORTERS (an item's trial, never the batch gate) narrows the selection to the tests importing a changed file directly.
    const selection = selectAffected(args, dependencyMap(), listTestFiles(), base ? changedDeclarations(args, base) : undefined, base && process.env.GRAPHYARD_SELECTION_IMPORTERS ? changedExports(args, base) : undefined);
    // The files follow in both modes, so the merge writer's trial runs exactly this selection; an empty one runs nothing.
    console.log(`${selection.mode}: ${selection.reason}`); if (selection.files.length) console.log(selection.files.join('\n'));
  } else {
    throw new Error('Usage: ci-tests affected FILE...');
  }
}
