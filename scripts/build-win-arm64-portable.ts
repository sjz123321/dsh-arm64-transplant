/**
 * Assemble a self-contained Windows ARM64 portable bundle for CLI, Web UI, Office, and Python.
 *
 * The output directory carries:
 * - `app/`: symlink-free production deployment of `@deepseek-ai/dsh` (CLI + Web UI + win32-arm64 native addons)
 * - `primary-runtime/`: locked native ARM64 Node.js, pnpm, Python 3.12, and Office/scientific wheels
 * - `cua-windows/`: optional native win-arm64 `dsh-cua-windows.exe` helper payload
 * - `dsh.cmd` / `dsh-web.cmd`: launchers pinned to the bundled ARM64 Node and Python interpreters
 */

import { execFileSync, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { cp, glob, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { deduplicateStagedWorkspacePackages, materializeStagedLinks } from './build-exe-for-python-sdk-staging.ts'
import { resolveWindowsNodePtyAddons } from './executable-native-pty.ts'
import { pnpmInvocation, verifyStagedDependencies } from './executable-packaging.ts'
import { preparePrimaryRuntime, smokePrimaryRuntime } from './primary-runtime/prepare.ts'

const root = resolve(import.meta.dirname, '..')
const TARGET = 'win-arm64'
const DEPLOY_PACKAGE = '@deepseek-ai/dsh'

/** Parsed command-line options for portable bundle assembly. */
export interface PortableBuildOptions {
  readonly output: string
  readonly cache: string
  readonly primaryRuntime: string | undefined
  readonly cuaHelper: string | undefined
  readonly skipBuild: boolean
  readonly skipSmoke: boolean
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

async function runPnpm(label: string, args: readonly string[]): Promise<void> {
  const [command, commandArgs] = pnpmInvocation([...args])
  await new Promise<void>((resolvePromise, reject) => {
    const child = spawn(command, commandArgs, {
      cwd: root,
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
  assertExists(join(appDir, 'lib', 'bin.js'), 'CLI entry')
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
    '"%DSH_PRIMARY_RUNTIME%\\dependencies\\node\\bin\\node.exe" --heapsnapshot-near-heap-limit=1 --report-on-fatalerror "%DSH_PORTABLE_ROOT%app\\lib\\bin.js" %*',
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

  const appDir = join(options.output, 'app')
  await runPnpm('deploy @deepseek-ai/dsh', [
    '--filter',
    DEPLOY_PACKAGE,
    'deploy',
    '--prod',
    '--config.allow-unused-patches=true',
    '--config.node-linker=hoisted',
    `--config.pnpmfile=${join(root, 'scripts', 'python-runtime-deploy.pnpmfile.mjs')}`,
    '--config.link-workspace-packages=true',
    '--config.hoist-workspace-packages=false',
    appDir,
  ])

  await materializeStagedLinks(appDir)
  await deduplicateStagedWorkspacePackages(appDir, appDir)
  await verifyStagedDependencies(appDir)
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
    const versionOut = execFileSync('cmd.exe', ['/d', '/c', join(options.output, 'dsh.cmd'), '--version'], {
      encoding: 'utf8',
      timeout: 60_000,
    }).trim()
    console.log(`build-win-arm64-portable: smoke dsh --version => ${versionOut}`)
  }

  console.log(`build-win-arm64-portable: ready at ${options.output}`)
}

if (import.meta.main) {
  await main()
}
