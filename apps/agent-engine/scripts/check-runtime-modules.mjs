// Fails when a runtime node_modules holds a top-level package that the production
// dependencies do not declare (argus#458). deploy.sh runs it on the staging install
// before the swap, so a leftover package never reaches the live runtime folder.
//
// Usage: node check-runtime-modules.mjs <node_modules dir> <runtime package.json>
import { readdirSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// Entries are compared with the declared names. A dot-prefixed entry is pnpm
// metadata (.pnpm, .modules.yaml, .bin) and is never a package. A scope directory
// (@scope) is valid only while a declared dependency lives under it.
export function findLeftoverModules(topLevelEntries, declaredDependencies) {
  const declared = new Set(declaredDependencies);
  const declaredNames = [...declared];

  return topLevelEntries
    .filter((entry) => !entry.startsWith('.'))
    .filter((entry) => {
      if (entry.startsWith('@')) {
        return !declaredNames.some((name) => name.startsWith(`${entry}/`));
      }
      return !declared.has(entry);
    })
    .sort();
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const [nodeModulesDir, packageJsonPath] = process.argv.slice(2);
  if (!nodeModulesDir || !packageJsonPath) {
    process.stderr.write('usage: check-runtime-modules.mjs <node_modules dir> <runtime package.json>\n');
    process.exit(2);
  }

  const runtimePackage = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
  const declaredDependencies = Object.keys(runtimePackage.dependencies ?? {});
  const leftovers = findLeftoverModules(readdirSync(nodeModulesDir), declaredDependencies);

  if (leftovers.length > 0) {
    process.stderr.write(`leftover packages outside the production install: ${leftovers.join(', ')}\n`);
    process.exit(1);
  }
  process.stdout.write('runtime node_modules holds only declared production dependencies\n');
}
