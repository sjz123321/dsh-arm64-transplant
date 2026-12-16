/**
 * Assemble a self-contained Windows ARM64 portable bundle for CLI, Web UI, Office, and Python.
 *
 * The output directory carries:
 * - `app/`: symlink-free production installation of `@deepseek-ai/dsh` and its full
 *   dependency + peerDependency closure (CLI + Web UI + win32-arm64 native addons)
 * - `primary-runtime/`: locked native ARM64 Node.js, pnpm, Python 3.12, and Office/scientific wheels
 * - `cua-windows/`: optional native win-arm64 `dsh-cua-windows.exe` helper payload
 * - `dsh.cmd` / `dsh-web.cmd`: launchers pinned to the bundled ARM64 Node and Python interpreters
 */

import { execFileSync, spawn } from 'node:child_process'
import { existsSync, globSync, mkdtempSync, readFileSync } from 'node:fs'
import { cp, glob, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import yaml from 'js-yaml'
import { DESKTOP_RUNTIME_DEPENDENCY_OVERRIDES, DESKTOP_RUNTIME_PATCHES } from '../apps/desktop/scripts/runtime-patch-policy.ts'
import { materializeStagedLinks } from './build-exe-for-python-sdk-staging.ts'
import { resolveWindowsNodePtyAddons } from './executable-native-pty.ts'
import { pnpmInvocation } from './executable-packaging.ts'
import { acceptsNpmPlatform } from './npm-platform.ts'
import { preparePrimaryRuntime, smokePrimaryRuntime } from './primary-runtime/prepare.ts'

const root = resolve(import.meta.dirname, '..')
const TARGET = 'win-arm64'
const TARGET_PLATFORM = 'win32'
const TARGET_ARCH = 'arm64'
const ROOT_PACKAGE = '@deepseek-ai/dsh'
const WORKSPACE_MANIFEST_PATTERNS = [
  'apps/*/package.json',
  'packages/*/*/package.json',
  'vendor/*/package.json',
  'vendor/im/*/package.json',
  'native/system/packages/*/package.json',
] as const
const PACK_BATCH_SIZE = 80

/** Parsed command-line options for portable bundle assembly. */
export interface PortableBuildOptions {
  readonly output: string
  readonly cache: string
  readonly primaryRuntime: string | undefined
  readonly cuaHelper: string | undefined
  readonly skipBuild: boolean
  readonly skipSmoke: boolean
}

interface WorkspacePackage {
  readonly name: string
  readonly version: string
  readonly directory: string
  readonly manifest: Readonly<Record<string, unknown>>
}

/**
 * Parse CLI arguments for the Windows ARM64 portable builder.
 * @param args - Arguments after the script entrypoint.
 * @returns Validated paths and stage toggles.
 */
export function parsePortableArgs(args: readonly string[]): PortableBuildOptions {
  const { values } = parseArgs({
    args: [...args],
    options: {
      output: { type: 'string', default: join(root, 'dist-win-arm64-portable') },
      cache: { type: 'string', default: join(root, '.cache', 'win-arm64-primary-runtime') },
      'primary-runtime': { type: 'string' },
      'cua-helper': { type: 'string' },
      'skip-build': { type: 'boolean', default: false },
      'skip-smoke': { type: 'boolean', default: false },
    },
    allowPositionals: false,
  })
  return {
    output: resolve(values.output),
    cache: resolve(values.cache),
    primaryRuntime: values['primary-runtime'] === undefined ? undefined : resolve(values['primary-runtime']),
    cuaHelper: values['cua-helper'] === undefined ? undefined : resolve(values['cua-helper']),
    skipBuild: values['skip-build'],
    skipSmoke: values['skip-smoke'],
  }
}

async function runPnpm(label: string, args: readonly string[], cwd: string = root): Promise<void> {
  const [command, commandArgs] = pnpmInvocation([...args])
  await new Promise<void>((resolvePromise, reject) => {
    const child = spawn(command, commandArgs, {
      cwd,
      stdio: 'inherit',
      env: process.env,
    })
    child.once('error', reject)
    child.once('close', (code, signal) => {
      if (code === 0) resolvePromise()
      else reject(new Error(`build-win-arm64-portable: ${label} failed (${String(code ?? signal)})`))
    })
  })
}

function discoverWorkspacePackages(): Map<string, WorkspacePackage> {
  const packages = new Map<string, WorkspacePackage>()
  for (const manifestPath of globSync([...WORKSPACE_MANIFEST_PATTERNS], { cwd: root }).sort()) {
    const normalized = manifestPath.replaceAll('\\', '/')
    const manifest = JSON.parse(readFileSync(join(root, manifestPath), 'utf8')) as Record<string, unknown>
    if (manifest.private === true) continue
    if (typeof manifest.name !== 'string' || typeof manifest.version !== 'string') continue
    packages.set(manifest.name, {
      name: manifest.name,
      version: manifest.version,
      directory: normalized.slice(0, normalized.length - '/package.json'.length),
      manifest,
    })
  }
  return packages
}

function dependencyNames(manifest: Readonly<Record<string, unknown>>, section: string): string[] {
  const value = manifest[section]
  if (value === undefined || value === null || typeof value !== 'object' || Array.isArray(value)) return []
  return Object.keys(value).sort()
}

function selectPortableClosure(packages: ReadonlyMap<string, WorkspacePackage>): WorkspacePackage[] {
  const selected = new Map<string, WorkspacePackage>()
  const visit = (name: string): void => {
    if (selected.has(name)) return
    const pkg = packages.get(name)
    if (pkg === undefined) return
    selected.set(name, pkg)
    for (const section of ['dependencies', 'peerDependencies'] as const) {
      for (const dependency of dependencyNames(pkg.manifest, section)) {
        visit(dependency)
      }
    }
    for (const dependency of dependencyNames(pkg.manifest, 'optionalDependencies')) {
      const optional = packages.get(dependency)
      if (optional === undefined) continue
      if (acceptsNpmPlatform(optional.manifest.os, TARGET_PLATFORM)
        && acceptsNpmPlatform(optional.manifest.cpu, TARGET_ARCH)) {
        visit(dependency)
      }
    }
  }
  if (!packages.has(ROOT_PACKAGE)) {
    throw new Error(`build-win-arm64-portable: workspace package ${ROOT_PACKAGE} not found`)
  }
  visit(ROOT_PACKAGE)
  return [...selected.values()].sort((left, right) => left.name.localeCompare(right.name))
}

function tarballFilename(pkg: WorkspacePackage): string {
  const unscoped = pkg.name.startsWith('@') ? pkg.name.slice(1).replace('/', '-') : pkg.name
  return `${unscoped}-${pkg.version}.tgz`
}

async function packWorkspaceClosure(selected: readonly WorkspacePackage[], tarballDir: string): Promise<void> {
  await mkdir(tarballDir, { recursive: true })
  for (let index = 0; index < selected.length; index += PACK_BATCH_SIZE) {
    const batch = selected.slice(index, index + PACK_BATCH_SIZE)
    await runPnpm(`pack batch ${String(Math.floor(index / PACK_BATCH_SIZE) + 1)}`, [
      'pack',
      '--recursive',
      '--workspace-concurrency=8',
      ...batch.map(pkg => `--filter=./${pkg.directory}`),
      '--pack-destination',
      tarballDir,
    ])
  }
  for (const pkg of selected) {
    const file = join(tarballDir, tarballFilename(pkg))
    if (!existsSync(file)) {
      throw new Error(`build-win-arm64-portable: missing packed tarball for ${pkg.name} at ${file}`)
    }
  }
}

async function installStandaloneApp(selected: readonly WorkspacePackage[], tarballDir: string, appDir: string): Promise<void> {
  const stagingRoot = mkdtempSync(join(tmpdir(), 'dsh-win-arm64-app-'))
  try {
    const stagedTarballs = join(stagingRoot, '.tarballs')
    await cp(tarballDir, stagedTarballs, { recursive: true })

    const tarballSpecs = Object.fromEntries(
      selected.map(pkg => [pkg.name, `file:./.tarballs/${tarballFilename(pkg)}`]),
    )
    await writeFile(join(stagingRoot, 'package.json'), `${JSON.stringify({
      name: '@deepseek-ai/dsh-win-arm64-portable-app',
      private: true,
      type: 'module',
      dependencies: tarballSpecs,
    }, null, 2)}\n`, 'utf8')

    const packedNames = selected.map(pkg => pkg.name)
    const pnpmfile = [
      "'use strict'",
      `const packed = new Set(${JSON.stringify(packedNames)})`,
      'module.exports = {',
      '  hooks: {',
      '    readPackage(pkg) {',
      '      if (pkg.optionalDependencies) {',
      '        for (const name of Object.keys(pkg.optionalDependencies)) {',
      "          if ((name.startsWith('@deepseek-ai/dsh-') || name.startsWith('@deepseek-ai/node-addon-system-')) && !packed.has(name)) {",
      '            delete pkg.optionalDependencies[name]',
      '          }',
      '        }',
      '      }',
      '      return pkg',
      '    },',
      '  },',
      '}',
      '',
    ].join('\n')
    await writeFile(join(stagingRoot, '.pnpmfile.cjs'), pnpmfile, 'utf8')

    const rootWorkspace = yaml.load(await readFile(join(root, 'pnpm-workspace.yaml'), 'utf8')) as {
      overrides?: Record<string, string>
      allowBuilds?: Record<string, boolean>
      patchedDependencies?: Record<string, string>
    }

    const overrides: Record<string, string> = {}
    for (const [key, value] of Object.entries(rootWorkspace.overrides ?? {})) {
      if (!value.startsWith('link:')) overrides[key] = value
    }
    Object.assign(overrides, DESKTOP_RUNTIME_DEPENDENCY_OVERRIDES, tarballSpecs)

    const allowBuilds: Record<string, boolean> = {}
    for (const [key, value] of Object.entries(rootWorkspace.allowBuilds ?? {})) {
      if (key.startsWith('@deepseek-ai/dsh-subprocess-local@')) continue
      allowBuilds[key] = value
    }
    const subprocessLocalSpec = tarballSpecs['@deepseek-ai/dsh-subprocess-local']
    allowBuilds['@deepseek-ai/dsh-subprocess-local'] = true
    if (subprocessLocalSpec !== undefined) {
      allowBuilds[`@deepseek-ai/dsh-subprocess-local@${subprocessLocalSpec.replace('file:./', 'file:')}`] = true
    }

    const patchedDependencies: Record<string, string> = {}
    await mkdir(join(stagingRoot, 'patches'), { recursive: true })
    for (const [spec, rule] of Object.entries(DESKTOP_RUNTIME_PATCHES)) {
      if (rule.scope !== 'shared') continue
      const sourceRel = rootWorkspace.patchedDependencies?.[spec]
      if (sourceRel === undefined) {
        throw new Error(`build-win-arm64-portable: missing root patch path for ${spec}`)
      }
      const targetRel = `patches/${spec.replaceAll('/', '__')}.patch`
      await cp(join(root, sourceRel), join(stagingRoot, targetRel))
      patchedDependencies[spec] = targetRel
    }

    await writeFile(join(stagingRoot, 'pnpm-workspace.yaml'), yaml.dump({
      packages: ['.'],
      nodeLinker: 'hoisted',
      autoInstallPeers: true,
      packageImportMethod: 'copy',
      enableGlobalVirtualStore: false,
      allowUnusedPatches: true,
      overrides,
      allowBuilds,
      patchedDependencies,
    }), 'utf8')

    await runPnpm('install standalone app', [
      'install',
      '--prod',
      '--no-frozen-lockfile',
      '--config.ignore-workspace-root-check=true',
    ], stagingRoot)

    await materializeStagedLinks(stagingRoot)

    await mkdir(appDir, { recursive: true })
    const excludedPmEntries = new Set(['.bin', '.pnpm', '.modules.yaml', '.pnpm-workspace-state-v1.json'])
    const sourceModules = join(stagingRoot, 'node_modules')
    await cp(sourceModules, join(appDir, 'node_modules'), {
      recursive: true,
      dereference: true,
      filter: source => !excludedPmEntries.has(source.slice(sourceModules.length + 1).split(sep)[0] ?? ''),
    })
    await writeFile(join(appDir, 'package.json'), `${JSON.stringify({
      name: '@deepseek-ai/dsh-win-arm64-portable-app',
      private: true,
      type: 'module',
    }, null, 2)}\n`, 'utf8')
  } finally {
    await rm(stagingRoot, { recursive: true, force: true })
  }
}

async function pruneForeignNativePayloads(appDir: string): Promise<void> {
  const prebuildsDir = join(appDir, 'node_modules', 'node-pty', 'prebuilds')
  if (existsSync(prebuildsDir)) {
    for (const entry of await readdir(prebuildsDir, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name !== 'win32-arm64') {
        await rm(join(prebuildsDir, entry.name), { recursive: true, force: true })
      }
    }
    for await (const pdb of glob('**/*.pdb', { cwd: prebuildsDir })) {
      await rm(join(prebuildsDir, pdb), { force: true })
    }
  }

  const deepseekScope = join(appDir, 'node_modules', '@deepseek-ai')
  if (existsSync(deepseekScope)) {
    for (const entry of await readdir(deepseekScope, { withFileTypes: true })) {
      if (
        entry.isDirectory()
        && entry.name.startsWith('libreoffice-kit-')
        && entry.name !== 'libreoffice-kit-win32-arm64'
      ) {
        await rm(join(deepseekScope, entry.name), { recursive: true, force: true })
      }
    }
  }

  const koffiLib = join(appDir, 'node_modules', '@koromix', 'koffi-win32-arm64', 'win32_arm64', 'koffi.lib')
  await rm(koffiLib, { force: true })

  for await (const file of glob('node_modules/**/{*.map,*.d.ts,*.d.mts,*.d.cts,*.tsbuildinfo}', {
    cwd: appDir,
    exclude: ['node_modules/**/assets/**'],
  })) {
    await rm(join(appDir, file), { force: true })
  }
}

function assertExists(path: string, label: string): void {
  if (!existsSync(path)) {
    throw new Error(`build-win-arm64-portable: missing required ${label} at ${path}`)
  }
}

function verifyPortableTree(outputDir: string, expectCuaHelper: boolean): void {
  const appDir = join(outputDir, 'app')
  const runtimeDir = join(outputDir, 'primary-runtime')
  assertExists(join(appDir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'), 'CLI entry')
  assertExists(join(appDir, 'node_modules', '@deepseek-ai', 'cordis-plugin-group', 'lib', 'index.js'), 'Cordis group plugin')
  assertExists(join(appDir, 'node_modules', '@deepseek-ai', 'dsh-web-frontend', 'dist', 'index.html'), 'Web UI bundle')
  assertExists(join(appDir, 'node_modules', '@deepseek-ai', 'libreoffice-kit-win32-arm64', 'package.json'), 'LibreOffice Kit win32-arm64 engine')
  assertExists(join(appDir, 'node_modules', '@koromix', 'koffi-win32-arm64', 'package.json'), 'Koffi win32-arm64 binding')
  assertExists(join(appDir, 'node_modules', '@vscode', 'ripgrep-win32-arm64', 'bin', 'rg.exe'), 'ripgrep win32-arm64 binary')
  resolveWindowsNodePtyAddons(join(appDir, 'node_modules', 'node-pty'), 'arm64')
  assertExists(join(runtimeDir, 'dependencies', 'node', 'bin', 'node.exe'), 'bundled ARM64 Node.js')
  assertExists(join(runtimeDir, 'dependencies', 'python', 'python.exe'), 'bundled ARM64 Python')
  assertExists(join(runtimeDir, 'runtime.json'), 'primary-runtime manifest')
  if (expectCuaHelper) {
    assertExists(join(outputDir, 'cua-windows', 'dsh-cua-windows.exe'), 'win-arm64 CUA helper')
  }
}

async function writeLaunchers(outputDir: string, version: string, hasCuaHelper: boolean): Promise<void> {
  const dshCmd = [
    '@echo off',
    'setlocal DisableDelayedExpansion',
    'set "DSH_PORTABLE_ROOT=%~dp0"',
    'set "DSH_PRIMARY_RUNTIME=%DSH_PORTABLE_ROOT%primary-runtime"',
    'set "PATH=%DSH_PRIMARY_RUNTIME%\\dependencies\\node\\bin;%DSH_PRIMARY_RUNTIME%\\dependencies\\python;%DSH_PRIMARY_RUNTIME%\\dependencies\\python\\Scripts;%PATH%"',
    '"%DSH_PRIMARY_RUNTIME%\\dependencies\\node\\bin\\node.exe" --heapsnapshot-near-heap-limit=1 --report-on-fatalerror "%DSH_PORTABLE_ROOT%app\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js" %*',
    'exit /b %errorlevel%',
    '',
  ].join('\r\n')

  const dshWebCmd = [
    '@echo off',
    'call "%~dp0dsh.cmd" web %*',
    'exit /b %errorlevel%',
    '',
  ].join('\r\n')

  const readme = [
    `DeepSeek Harness ${version} - Windows ARM64 Portable Bundle`,
    '',
    'Contents:',
    '- app/             : Native win32-arm64 dsh CLI, Web UI, LibreOffice Kit, node-pty, koffi, ripgrep, sharp',
    '- primary-runtime/ : Native win32-arm64 Node.js 24, pnpm, Python 3.12, numpy/pandas/pillow/lxml/Office libraries',
    ...(hasCuaHelper ? ['- cua-windows/     : Native win-arm64 dsh-cua-windows.exe helper'] : []),
    '',
    'Quick Start:',
    '1. Extract this archive to a local directory (for example, C:\\tools\\dsh-arm64).',
    '2. Add that directory to your user PATH (optional, so you can run `dsh` anywhere).',
    '3. Set DEEPSEEK_API_KEY in your environment or .env file.',
    '4. Run `dsh.cmd --version` or `dsh-web.cmd` (or `dsh.cmd web`) to start the local Web UI.',
    '',
  ].join('\r\n')

  await writeFile(join(outputDir, 'dsh.cmd'), dshCmd, 'utf8')
  await writeFile(join(outputDir, 'dsh-web.cmd'), dshWebCmd, 'utf8')
  await writeFile(join(outputDir, 'README.txt'), readme, 'utf8')
}

async function main(): Promise<void> {
  if (process.platform !== 'win32' || process.arch !== 'arm64') {
    throw new Error(`build-win-arm64-portable: requires a native Windows ARM64 host, got ${process.platform}-${process.arch}`)
  }

  const options = parsePortableArgs(process.argv.slice(2))
  if (options.output === root || root.startsWith(options.output + sep)) {
    throw new Error(`build-win-arm64-portable: refusing to clear output directory ${options.output}: it contains the repo root`)
  }

  const rootManifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as { version: string }

  if (!options.skipBuild) {
    await runPnpm('build', ['run', 'build'])
  }

  await rm(options.output, { recursive: true, force: true })
  await mkdir(options.output, { recursive: true })

  const workspacePackages = discoverWorkspacePackages()
  const closure = selectPortableClosure(workspacePackages)
  console.log(`build-win-arm64-portable: selected ${String(closure.length)} workspace packages for @deepseek-ai/dsh closure`)

  const tarballDir = mkdtempSync(join(tmpdir(), 'dsh-win-arm64-tarballs-'))
  const appDir = join(options.output, 'app')
  try {
    await packWorkspaceClosure(closure, tarballDir)
    await installStandaloneApp(closure, tarballDir, appDir)
  } finally {
    await rm(tarballDir, { recursive: true, force: true })
  }

  await pruneForeignNativePayloads(appDir)

  const runtimeDestination = join(options.output, 'primary-runtime')
  if (options.primaryRuntime !== undefined) {
    assertExists(join(options.primaryRuntime, 'runtime.json'), 'prebuilt primary-runtime')
    await cp(options.primaryRuntime, runtimeDestination, { recursive: true })
  } else {
    await preparePrimaryRuntime({
      target: TARGET,
      output: options.output,
      cache: options.cache,
      version: rootManifest.version,
    })
  }

  const hasCuaHelper = options.cuaHelper !== undefined
  if (options.cuaHelper !== undefined) {
    assertExists(join(options.cuaHelper, 'dsh-cua-windows.exe'), 'win-arm64 CUA helper input')
    await cp(options.cuaHelper, join(options.output, 'cua-windows'), { recursive: true })
    const stagedCuaPackage = join(appDir, 'node_modules', '@deepseek-ai', 'dsh-cua-windows')
    if (existsSync(stagedCuaPackage)) {
      const binDest = join(stagedCuaPackage, 'native', 'bin', 'win-arm64')
      await mkdir(dirname(binDest), { recursive: true })
      await cp(options.cuaHelper, binDest, { recursive: true })
    }
  }

  await writeLaunchers(options.output, rootManifest.version, hasCuaHelper)

  const manifest = {
    schemaVersion: 1,
    version: rootManifest.version,
    platform: 'win32',
    arch: 'arm64',
    commit: process.env.GITHUB_SHA ?? undefined,
    hasCuaHelper,
  }
  await writeFile(join(options.output, 'build-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')

  verifyPortableTree(options.output, hasCuaHelper)

  if (!options.skipSmoke) {
    smokePrimaryRuntime(runtimeDestination)
    const dshCmd = join(options.output, 'dsh.cmd')
    const smokeHome = mkdtempSync(join(tmpdir(), 'dsh-portable-smoke-'))
    try {
      const smokeEnv = { ...process.env, DSH_HOME: smokeHome, DSH_TELEMETRY_DISABLED: '1' }
      const versionOut = execFileSync('cmd.exe', ['/d', '/c', dshCmd, '--version'], {
        encoding: 'utf8',
        env: smokeEnv,
        timeout: 60_000,
      }).trim()
      console.log(`build-win-arm64-portable: smoke dsh --version => ${versionOut}`)

      const dumpOut = execFileSync('cmd.exe', ['/d', '/c', dshCmd, '--profile', 'web', '--dump-default-config'], {
        encoding: 'utf8',
        env: smokeEnv,
        timeout: 60_000,
      })
      if (!dumpOut.includes('@deepseek-ai/dsh-web-app')) {
        throw new Error('build-win-arm64-portable: web profile dump did not include @deepseek-ai/dsh-web-app')
      }
      console.log('build-win-arm64-portable: smoke dsh --profile web --dump-default-config passed')
    } finally {
      await rm(smokeHome, { recursive: true, force: true })
    }
  }

  console.log(`build-win-arm64-portable: ready at ${options.output}`)
}

if (import.meta.main) {
  await main()
}
