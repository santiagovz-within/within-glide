import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { createRequire } from 'node:module';
import ts from 'typescript';

/** Small synchronous loader for node:test suites with explicit service substitutions. */
export function loadTypeScript(filename, dependencies = {}, cache = new Map()) {
  const path = resolve(filename);
  if (cache.has(path)) return cache.get(path).exports;
  const loaded = { exports: {} };
  cache.set(path, loaded);
  const require = createRequire(path);
  const { outputText } = ts.transpileModule(readFileSync(path, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  });
  const localRequire = name => {
    if (Object.hasOwn(dependencies, name)) return dependencies[name];
    const relative = name.startsWith('@/') ? resolve('src', name.slice(2))
      : name.startsWith('.') ? resolve(dirname(path), name) : null;
    if (relative) {
      const candidate = [relative, `${relative}.ts`, `${relative}.tsx`, `${relative}/index.ts`].find(existsSync);
      if (candidate) return loadTypeScript(candidate, dependencies, cache);
    }
    return require(name);
  };
  new Function('require', 'module', 'exports', outputText)(localRequire, loaded, loaded.exports);
  return loaded.exports;
}
