import fs from 'node:fs';
import path from 'node:path';
import type { LiveStudioProjectType, WorkspaceFileEntry } from '../types.ts';
import type { WorkspaceManager } from '../workspace.ts';
import {
  inspectFileCompleteness,
  verifyCrossModuleCompatibility,
} from '../engineering/incrementalBuilder.ts';
import { inspectProjectDependencies } from './dependencyInspector.ts';
import { validateThreeJsProjectStatic } from './toolRegistry.ts';

export interface ProjectRuntimeDetection {
  projectType: LiveStudioProjectType;
  hasIndexHtml: boolean;
  hasDistIndex: boolean;
  previewEntry: string;
  htmlEntries: string[];
}

export function detectProjectRuntime(
  activeRoot: string,
  files: WorkspaceFileEntry[]
): ProjectRuntimeDetection {
  if (!activeRoot) {
    return {
      projectType: 'empty',
      hasIndexHtml: false,
      hasDistIndex: false,
      previewEntry: '',
      htmlEntries: [],
    };
  }
  const hasDistIndex = fs.existsSync(path.join(activeRoot, 'dist', 'index.html'));
  const hasRootIndex = fs.existsSync(path.join(activeRoot, 'index.html'));
  const hasPublicIndex = fs.existsSync(path.join(activeRoot, 'public', 'index.html'));

  const htmlEntries = files
    .map((f) => f.path)
    .filter((p) => /\.html?$/i.test(p))
    .sort((a, b) => {
      const aIdx = /(?:^|\/)index\.html?$/i.test(a) ? 0 : 1;
      const bIdx = /(?:^|\/)index\.html?$/i.test(b) ? 0 : 1;
      if (aIdx !== bIdx) return aIdx - bIdx;
      const aDepth = a.split('/').length;
      const bDepth = b.split('/').length;
      if (aDepth !== bDepth) return aDepth - bDepth;
      try {
        const aMtime = fs.statSync(path.join(activeRoot, a)).mtimeMs;
        const bMtime = fs.statSync(path.join(activeRoot, b)).mtimeMs;
        if (bMtime !== aMtime) return bMtime - aMtime;
      } catch {
        // ignore stat errors
      }
      return a.localeCompare(b);
    });

  let previewEntry = hasDistIndex
    ? 'dist/index.html'
    : hasRootIndex
      ? 'index.html'
      : hasPublicIndex
        ? 'public/index.html'
        : '';

  if (!previewEntry && htmlEntries.length > 0) {
    const indexCandidates = htmlEntries.filter((p) =>
      /(?:^|\/)index\.html?$/i.test(p)
    );
    const pool = indexCandidates.length > 0 ? indexCandidates : htmlEntries;
    let best = pool[0];
    let bestMtime = 0;
    for (const candidate of pool) {
      try {
        const mtime = fs.statSync(path.join(activeRoot, candidate)).mtimeMs;
        if (mtime > bestMtime) {
          bestMtime = mtime;
          best = candidate;
        }
      } catch {
        // ignore
      }
    }
    previewEntry = best;
  }

  const hasIndexHtml = Boolean(previewEntry);

  if (hasDistIndex) {
    return {
      projectType: 'web-dist',
      hasIndexHtml,
      hasDistIndex,
      previewEntry,
      htmlEntries,
    };
  }

  const hasPkgJson = files.some((f) => f.path === 'package.json');
  const hasTsOrJsx = files.some((f) => /\.(tsx|jsx|ts)$/i.test(f.path));
  if (hasRootIndex && (hasPkgJson || hasTsOrJsx)) {
    return {
      projectType: 'web-vite-ts',
      hasIndexHtml,
      hasDistIndex,
      previewEntry,
      htmlEntries,
    };
  }
  if (hasIndexHtml) {
    return {
      projectType: 'web-static',
      hasIndexHtml,
      hasDistIndex,
      previewEntry,
      htmlEntries,
    };
  }
  if (files.some((f) => f.path.endsWith('.py'))) {
    return {
      projectType: 'python',
      hasIndexHtml: false,
      hasDistIndex: false,
      previewEntry: '',
      htmlEntries: [],
    };
  }
  if (hasPkgJson || files.some((f) => /\.(ts|tsx|js|mjs|cjs)$/i.test(f.path))) {
    return {
      projectType: 'node',
      hasIndexHtml: false,
      hasDistIndex: false,
      previewEntry: '',
      htmlEntries: [],
    };
  }
  return {
    projectType: 'empty',
    hasIndexHtml: false,
    hasDistIndex: false,
    previewEntry: '',
    htmlEntries: [],
  };
}

export function resolveLocalPreviewFile(
  workspace: WorkspaceManager,
  activeRoot: string,
  rawUrl: string,
  htmlRelDir: string,
  encodedToken: string,
  isDistEntry: boolean
): { absPath: string; relPath: string } | null {
  const cleaned = String(rawUrl || '').trim().split('#')[0].split('?')[0].trim();
  if (
    !cleaned ||
    /^(?:https?:|data:|blob:|mailto:|tel:|javascript:)/i.test(cleaned) ||
    cleaned.startsWith('//')
  ) {
    return null;
  }

  const tokenPrefix = `/live-preview/p/${encodedToken}/`;
  let relCandidate = cleaned;
  let hadRootSlash = false;

  if (relCandidate.startsWith(tokenPrefix)) {
    relCandidate = relCandidate.slice(tokenPrefix.length);
    hadRootSlash = true;
  } else if (relCandidate.startsWith('/live-preview/p/')) {
    const rest = relCandidate.slice('/live-preview/p/'.length);
    const slashIdx = rest.indexOf('/');
    relCandidate = slashIdx >= 0 ? rest.slice(slashIdx + 1) : '';
    hadRootSlash = true;
  } else if (relCandidate.startsWith('/')) {
    relCandidate = relCandidate.replace(/^\/+/, '');
    hadRootSlash = true;
  }

  try {
    relCandidate = decodeURIComponent(relCandidate);
  } catch {
    // keep raw
  }

  const normalizedDir =
    htmlRelDir && htmlRelDir !== '.'
      ? htmlRelDir.split(path.sep).join('/').replace(/^\/+|\/+$/g, '')
      : '';

  const tryPaths: string[] = [];
  if (!hadRootSlash && normalizedDir) {
    tryPaths.push(path.posix.normalize(`${normalizedDir}/${relCandidate}`));
  }
  const normalizedRaw = path.posix.normalize(relCandidate).replace(/^\.\//, '');
  if (normalizedRaw && !tryPaths.includes(normalizedRaw)) {
    tryPaths.push(normalizedRaw);
  }
  if (hadRootSlash && normalizedDir && normalizedRaw) {
    const nestedCandidate = path.posix.normalize(`${normalizedDir}/${normalizedRaw}`);
    if (!tryPaths.includes(nestedCandidate)) {
      tryPaths.push(nestedCandidate);
    }
  }
  if (
    (isDistEntry || fs.existsSync(path.join(activeRoot, 'dist', 'index.html'))) &&
    normalizedRaw &&
    !normalizedRaw.startsWith('dist/')
  ) {
    tryPaths.push(`dist/${normalizedRaw}`);
  }
  if (normalizedDir && normalizedRaw && !normalizedRaw.startsWith('dist/')) {
    tryPaths.push(`${normalizedDir}/dist/${normalizedRaw}`);
  }
  if (normalizedRaw && !normalizedRaw.startsWith('public/')) {
    tryPaths.push(`public/${normalizedRaw}`);
  }
  if (normalizedDir && normalizedRaw && !normalizedRaw.startsWith('public/')) {
    tryPaths.push(`${normalizedDir}/public/${normalizedRaw}`);
  }
  if (normalizedRaw && !path.extname(normalizedRaw)) {
    tryPaths.push(
      `${normalizedRaw}.tsx`,
      `${normalizedRaw}.ts`,
      `${normalizedRaw}.jsx`,
      `${normalizedRaw}.js`,
      `${normalizedRaw}/index.tsx`,
      `${normalizedRaw}/index.ts`,
      `${normalizedRaw}/index.jsx`,
      `${normalizedRaw}/index.js`
    );
    if (normalizedDir) {
      tryPaths.push(
        `${normalizedDir}/${normalizedRaw}.tsx`,
        `${normalizedDir}/${normalizedRaw}.ts`,
        `${normalizedDir}/${normalizedRaw}.jsx`,
        `${normalizedDir}/${normalizedRaw}.js`,
        `${normalizedDir}/${normalizedRaw}/index.tsx`,
        `${normalizedDir}/${normalizedRaw}/index.ts`
      );
    }
  }

  for (const candidate of tryPaths) {
    if (!candidate || candidate.startsWith('..')) continue;
    try {
      const candidatePath = workspace.safePath(candidate, activeRoot, false);
      if (fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile()) {
        return { absPath: candidatePath, relPath: candidate };
      }
    } catch {
      continue;
    }
  }
  return null;
}

export async function bundlePreviewModuleWithEsbuild(
  entryAbsPath: string,
  projectRoot: string,
  externalBarePackages = false
): Promise<{ code: string; usesTailwindDirectives: boolean }> {
  const esbuild = await import('esbuild');
  let usesTailwindDirectives = false;
  const plugins: import('esbuild').Plugin[] = [];

  if (externalBarePackages) {
    plugins.push({
      name: 'minato-external-bare-packages',
      setup(build) {
        build.onResolve({ filter: /^[^./]/ }, (args) => {
          if (path.isAbsolute(args.path)) return undefined;
          return { path: args.path, external: true };
        });
      },
    });
  }

  plugins.push({
    name: 'minato-inline-css',
    setup(build) {
      build.onLoad({ filter: /\.css$/ }, (args) => {
        let css = fs.readFileSync(args.path, 'utf-8');
        if (/@(?:import\s+["']tailwindcss["']|tailwind\s+(?:base|components|utilities))/i.test(css)) {
          let loadedBuiltCss = false;
          const distAssetsDir = path.join(projectRoot, 'dist', 'assets');
          if (fs.existsSync(distAssetsDir)) {
            const builtCssFiles = fs
              .readdirSync(distAssetsDir)
              .filter((f) => f.endsWith('.css'));
            if (builtCssFiles.length > 0) {
              css = builtCssFiles
                .map((f) =>
                  fs.readFileSync(path.join(distAssetsDir, f), 'utf-8')
                )
                .join('\n');
              loadedBuiltCss = true;
            }
          }
          if (!loadedBuiltCss) {
            usesTailwindDirectives = true;
            css = css.replace(/@(?:import\s+["']tailwindcss["']|tailwind\s+(?:base|components|utilities))\s*;?/gi, '');
          }
        }
        return {
          contents: `const s=document.createElement('style');s.textContent=${JSON.stringify(css)};document.head.appendChild(s);export default s;`,
          loader: 'js',
        };
      });
    },
  });

  const result = await esbuild.build({
    entryPoints: [entryAbsPath],
    absWorkingDir: projectRoot,
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    jsx: 'automatic',
    define: {
      'process.env.NODE_ENV': '"production"',
    },
    plugins,
  });
  return {
    code: result.outputFiles?.[0]?.text || '',
    usesTailwindDirectives,
  };
}

export async function validatePreviewBundleInWorkspace(
  workspace: WorkspaceManager,
  activeRoot: string,
  files?: WorkspaceFileEntry[]
): Promise<{
  runtime: ProjectRuntimeDetection;
  esbuildBundleOk: boolean | null;
  esbuildBundleError?: string;
  scriptEntryRel?: string;
}> {
  const fileList = files || workspace.listFiles('', activeRoot, 300);
  const runtime = detectProjectRuntime(activeRoot, fileList);
  let esbuildBundleOk: boolean | null = null;
  let esbuildBundleError: string | undefined;
  let scriptEntryRel: string | undefined;

  if (runtime.previewEntry) {
    try {
      const entryHtml = workspace.readFile(runtime.previewEntry, activeRoot);
      const scriptMatches = Array.from(
        entryHtml.matchAll(/<script\b([^>]*)\bsrc\s*=\s*["']([^"']+)["']([^>]*)>/gi)
      );
      for (const m of scriptMatches) {
        const src = m[2];
        if (!src || /^https?:\/\//i.test(src)) continue;
        const relDir = path.posix.dirname(runtime.previewEntry);
        const resolvedScript = resolveLocalPreviewFile(
          workspace,
          activeRoot,
          src,
          relDir,
          '',
          runtime.projectType === 'web-dist'
        );
        if (resolvedScript) {
          scriptEntryRel = resolvedScript.relPath;
          const hasNm = fs.existsSync(path.join(activeRoot, 'node_modules'));
          await bundlePreviewModuleWithEsbuild(
            resolvedScript.absPath,
            activeRoot,
            !hasNm
          );
          esbuildBundleOk = true;
        }
      }
    } catch (err: unknown) {
      esbuildBundleOk = false;
      esbuildBundleError = err instanceof Error ? err.message : String(err);
    }
  }

  return {
    runtime,
    esbuildBundleOk,
    esbuildBundleError,
    scriptEntryRel,
  };
}

export async function runLiveStudioWorkspaceValidation(
  workspace: WorkspaceManager,
  activeRoot: string
) {
  const files = workspace.listFiles('', activeRoot, 300);
  const completenessIssues: Array<{ file: string; issues: string[] }> = [];
  for (const f of files) {
    if (!/\.(ts|tsx|js|jsx|html|css|json)$/i.test(f.path)) continue;
    try {
      const content = workspace.readFile(f.path, activeRoot);
      const rep = inspectFileCompleteness(f.path, content);
      if (!rep.complete) {
        completenessIssues.push({ file: f.path, issues: rep.issues });
      }
    } catch {
      // ignore binary/unreadable
    }
  }

  const crossModule = verifyCrossModuleCompatibility(
    activeRoot,
    files.map((f) => f.path)
  );
  const deps = inspectProjectDependencies(activeRoot);
  const webgl = validateThreeJsProjectStatic(activeRoot);
  const bundleCheck = await validatePreviewBundleInWorkspace(
    workspace,
    activeRoot,
    files
  );

  const ok =
    completenessIssues.length === 0 &&
    crossModule.ok &&
    webgl.ok &&
    bundleCheck.esbuildBundleOk !== false;

  return {
    ok,
    runtime: bundleCheck.runtime,
    completenessIssues,
    crossModule,
    dependencies: deps,
    webgl,
    esbuildBundleOk: bundleCheck.esbuildBundleOk,
    esbuildBundleError: bundleCheck.esbuildBundleError,
  };
}
