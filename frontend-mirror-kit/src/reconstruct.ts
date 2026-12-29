import { execFile } from 'node:child_process';
import { cp, mkdir, readFile, realpath, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { transform } from 'esbuild';
import { BlobStore } from './blob-store.ts';
import { clusterDesignTokens } from './pack-tokens.ts';
import { validateProfiles } from './profiles.ts';
import { buildApp, preview } from './project-tools.ts';
import { compilePage, Components, pretty } from './reconstruct-jsx.ts';
import { prepareMotion } from './reconstruct-motion.ts';
import { repairGeneratedStyles, validTargets, type RepairView } from './reconstruct-repair.ts';
import type { Presentation } from './presentation.ts';
import { mockStrings, Resources } from './reconstruct-resources.ts';
import type { InteractionRecord, Manifest, VerificationReport } from './types.ts';
import { writeFileAtomic, writeJsonAtomic } from './utils.ts';
import { verifyMirrorOrRebuild } from './verify.ts';

const kit = dirname(dirname(fileURLToPath(import.meta.url)));
const modules = join(kit, 'node_modules');
const exec = promisify(execFile);

interface ReconstructOptions {
  rootDir: string;
  outDir: string;
  mocks?: boolean;
  verify?: boolean;
  repair?: boolean;
  reloads?: number;
}

async function readCapture(root: string, file: string) {
  const path = await realpath(resolve(root, file));
  const rel = relative(root, path);
  if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) throw new Error('Path outside capture');
  return readFile(path, 'utf8');
}

async function scaffold(dir: string) {
  const { dependencies: deps, devDependencies: dev } = JSON.parse(await readFile(join(kit, 'package.json'), 'utf8'));
  await writeJsonAtomic(join(dir, 'package.json'), {
    name: 'reconstructed-app', version: '0.1.0', private: true, type: 'module',
    scripts: { build: 'tsc --noEmit && node project.mjs build', start: 'node project.mjs start' },
    dependencies: { react: deps.react, 'react-dom': deps['react-dom'] },
    devDependencies: { esbuild: deps.esbuild, typescript: dev.typescript,
      '@types/react': deps['@types/react'], '@types/react-dom': deps['@types/react-dom'] },
  });
  await writeJsonAtomic(join(dir, 'tsconfig.json'), {
    compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', jsx: 'react-jsx',
      strict: true, skipLibCheck: true, resolveJsonModule: true, noEmit: true, types: [] }, include: ['src'],
  });
  const tools = await transform(await readFile(join(kit, 'src/project-tools.ts')), { loader: 'ts', format: 'esm' });
  await writeFileAtomic(join(dir, 'project.mjs'), tools.code + `
if (process.argv[2] === 'build') await buildApp(process.cwd());
if (process.argv[2] === 'start') {
  const app = await preview(process.cwd(), Number(process.env.PORT ?? 4173));
  console.log('Preview: ' + app.url);
}
`);
  for (const file of ['main.tsx', 'controls.tsx', 'embedded.tsx', 'motion.ts', 'index.html', 'README.md']) {
    const folder = /\.tsx?$/.test(file) ? 'src' : file === 'index.html' ? 'public' : '';
    await writeFileAtomic(join(dir, folder, file), await readFile(join(kit, 'templates/react', file)));
  }
  await writeFileAtomic(join(dir, '.gitignore'), 'node_modules/\ndist/\nverification/\n');
}

// Use the kit's pinned compiler and types during generation. The exported project
// can then be moved elsewhere and built with its own dependencies.
async function checkTypes(dir: string) {
  const path = join(dir, 'tsconfig.check.json');
  await writeJsonAtomic(path, { extends: './tsconfig.json', compilerOptions: { paths: {
    react: [join(modules, '@types/react/index.d.ts')], 'react/*': [join(modules, '@types/react/*')],
    'react-dom': [join(modules, '@types/react-dom/index.d.ts')], 'react-dom/*': [join(modules, '@types/react-dom/*')],
  } } });
  try {
    await exec(process.execPath, [join(modules, 'typescript/bin/tsc'), '-p', path], { cwd: dir, timeout: 90_000 });
  } catch (error) {
    const output = error instanceof Error && 'stdout' in error ? error.stdout : '';
    throw new Error(`Generated project failed type checking: ${output || error}`);
  } finally { await unlink(path); }
}

export async function reconstruct(options: ReconstructOptions) {
  if (options.repair && !options.verify) throw new Error('Repair requires verification');
  const root = await realpath(options.rootDir);
  const dir = resolve(options.outDir);
  const manifest: Manifest = JSON.parse(await readCapture(root, 'manifest.json'));
  if (!['owner', 'licensed'].includes(manifest.rights?.mode)) throw new Error('Reconstruction requires an owner or licensed capture');
  if (manifest.coverage?.accessBlocks?.length) throw new Error('Reconstruction requires an accessible capture. Check coverage.accessBlocks.');
  const profiles = validateProfiles(manifest.viewports);
  if (!manifest.routes?.length) throw new Error('No captured routes');
  const paths = manifest.routes.map(route => {
    const url = new URL(route.url);
    if (!/^[a-z0-9_-]+$/i.test(route.slug) || url.origin !== manifest.targetOrigin || url.pathname.startsWith('//')) {
      throw new Error('Invalid captured route');
    }
    return url.pathname + url.search;
  });
  await mkdir(dirname(dir), { recursive: true });
  await mkdir(dir).catch(error => {
    if (error.code === 'EEXIST') throw new Error(`Output already exists: ${dir}. Choose a new directory to preserve edits.`);
    throw error;
  });
  await scaffold(dir);
  const store = new BlobStore(root);
  const components = new Components();
  const copied = new Set<string>();
  const pages: string[] = [];
  const imports = new Set<string>();
  const warnings: string[] = [];
  const variants = [];
  const styles = new Map<string, string>();
  const repairViews: RepairView[] = [];
  for (const profile of profiles) {
    const bindings = options.mocks ? await mockStrings(manifest, store, profile.name) : new Map<string, string | null>();
    for (const [index, route] of manifest.routes.entries()) {
      const resources = new Resources(manifest.assets, profile.name, store);
      const pack = route.rebuildPack;
      const dom = pack.postJsDomByViewport?.[profile.name] ?? (profile === profiles[0] && route.postJsDomPath);
      if (!dom) throw new Error(`Missing post-JavaScript DOM for ${route.slug}:${profile.name}`);
      const file = pack.interactionsByViewport?.[profile.name] ?? (profile === profiles[0] && pack.interactions);
      const actions: InteractionRecord[] = file ? JSON.parse(await readCapture(root, file)) : [];
      const hoverLabels = new Set(actions.filter(a => a.action === 'hover').map(a => a.label));
      const embeddedFile = pack.embeddedByViewport?.[profile.name];
      const motionFile = pack.motionByViewport?.[profile.name];
      const presentationPath = pack.presentationByViewport?.[profile.name];
      const presentation: Presentation | undefined = presentationPath ? JSON.parse(await readCapture(root, presentationPath)) : undefined;
      const motion = prepareMotion(motionFile ? JSON.parse(await readCapture(root, motionFile)) : undefined);
      for (const warning of motion.warnings) resources.warnings.add(warning);
      const { Page, css, ...meta } = await compilePage({ source: await readCapture(root, dom), url: route.url,
        presentation,
        embedded: embeddedFile ? JSON.parse(await readCapture(root, embeddedFile)) : undefined,
        paths, resources, components, bindings, hoverLabels });
      await resources.copy(dir, copied);
      const styleKey = options.repair ? JSON.stringify([index, profile.name]) : css;
      if (!styles.has(styleKey)) {
        const file = `styles/page${styles.size + 1}.css`;
        styles.set(styleKey, file);
        await writeFileAtomic(join(dir, 'src', file), css);
      }
      const cssFile = styles.get(styleKey)!;
      const variant = { path: paths[index]!, profile, css: `/${cssFile}`, motion: motion.animations, ...meta };
      if (options.repair && !presentation?.truncated) {
        repairViews.push({ route: route.slug, path: variant.path, profile, css: cssFile, evidence: validTargets(presentation?.targets) });
      }
      imports.add(Page);
      pages.push(`{ Page: ${Page}, ...${JSON.stringify(variant)} }`);
      variants.push({ route: route.slug, profile: profile.name, component: Page, css: variant.css });
      for (const message of resources.warnings) warnings.push(`${route.slug}:${profile.name}: ${message}`);
    }
  }
  for (const [name, code] of components.files) {
    await writeFileAtomic(join(dir, 'src/components', `${name}.tsx`), await pretty(code));
  }
  const headers = [...imports].map(name => `import { ${name} } from './components/${name}';`);
  await writeFileAtomic(join(dir, 'src/pages.ts'), await pretty(`import type { PageVariant } from './main';\n${headers.join('\n')}\nexport const pages: PageVariant[] = [${pages.join(',')}];`));
  await writeJsonAtomic(join(dir, 'src/mocks/data.json'), Object.fromEntries(components.data));
  await writeJsonAtomic(join(dir, 'public/routes.json'), paths);
  await writeJsonAtomic(join(dir, 'public/frames.json'), [...components.framePaths]);
  const samples = await readCapture(root, '_tools/computed-styles.json');
  await writeJsonAtomic(join(dir, 'src/styles/tokens.json'), clusterDesignTokens(JSON.parse(samples)));
  const summary = { outDir: dir, routes: paths.length, variants, components: components.files.size,
    assets: copied.size, bindings: components.data.size, warnings };
  await writeJsonAtomic(join(dir, 'reconstruction.json'), summary);
  await checkTypes(dir);
  await buildApp(dir, [modules]);
  let report: VerificationReport | undefined;
  let repair: Awaited<ReturnType<typeof repairGeneratedStyles>>['repair'] | undefined;
  if (options.verify) {
    const server = await preview(dir);
    try {
      const verify = (folder: string) => verifyMirrorOrRebuild({ rootDir: root, reportDir: join(dir, folder),
        candidateOrigin: server.url, reloads: options.reloads, verifyInteractions: true,
        ...(options.repair && { minSsim: 0.98, maxMismatchRatio: 0.02, maxBoxShiftPx: 4 }) });
      report = await verify(options.repair ? 'verification/baseline' : 'verification');
      if (options.repair) {
        const attempt = await repairGeneratedStyles(dir, server.url, repairViews, report, () => verify('verification/proposal'));
        repair = attempt.repair;
        report = attempt.verification;
        await cp(join(dir, 'verification', repair.status === 'applied' ? 'proposal' : 'baseline'), join(dir, 'verification'), { recursive: true });
        await writeJsonAtomic(join(dir, 'reconstruction.json'), { ...summary, repair });
      }
    } finally { await server.close(); }
  }
  return { ...summary, report, repair };
}
