/**
 * dsh-team-model 分发包验证：不启动 dsh，直接调用**已安装运行时自己的**函数，
 * 检查「打出来的 tarball 装进 profile 就能被识别、装载、激活」这条契约。
 *
 * 覆盖：
 *  1. 工作区：`dsh.bundle.patch` 声明、补丁存在、真实 loadOverlayPatches + composeEntries 得到唯一 Host entry、
 *     平台与 dsh 兼容性断言
 *  2. 真实 `npm pack` 到临时目录并解包：清单里该有的都在（补丁/locale/icon/lib/README），不该有的都没带（src/scripts）
 *  3. 解包后的产物再过一遍 loader：补丁仍能组出唯一 entry，真实 readPluginMeta 读出中英标题与图标
 *  4. 用**解包产物**在临时 DSH_HOME 里真实 `dsh plugin add`（一次性 profile，不碰在线 profile）：
 *     记录退出码，核对 bundle 被选中、profile 装载未跳过、恰好一条本包 entry、`--dump-config` 输出该 entry
 *
 * 运行时位置：`DSH_RUNTIME` 指向 dsh 安装包根目录（含 package.json 的那一层）。
 * 该环境变量、npm、pnpm 都是门禁的必需条件；只有显式 `TM_SKIP_INSTALL=1` 才跳过第 4 步（并在结论里标出 skipped）。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const MANIFEST = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const NAME = MANIFEST.name

let failures = 0
let skipped = 0
function check(name, condition, detail) {
  if (condition) {
    console.log(`  ok   ${name}`)
    return true
  }
  failures += 1
  console.log(`  FAIL ${name}${detail === undefined || detail === '' ? '' : ` — ${detail}`}`)
  return false
}
function skip(name, why) {
  skipped += 1
  console.log(`  skip ${name} — ${why}`)
}

/** 同步执行并保留退出码与两路输出；不抛异常，让调用方断言。 */
function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 180_000, ...options })
  return {
    code: result.status,
    signal: result.signal,
    out: `${result.stdout ?? ''}${result.stderr ?? ''}`,
    stderr: result.stderr ?? '',
  }
}
function brief(result) {
  const tail = result.out.trim().split('\n').slice(-3).join(' | ')
  return `exit=${String(result.code)}${result.signal === null ? '' : ` signal=${result.signal}`}${tail === '' ? '' : ` ${tail.slice(0, 300)}`}`
}

const tempDirs = []
function scratch(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

/** 把包目录以真实 node_modules 布局暴露给 Node ESM 解析器（readPluginMeta 需要）。 */
function importScope(packageDir) {
  const scope = scratch('tm-resolve-')
  const link = join(scope, 'node_modules', ...NAME.split('/'))
  mkdirSync(dirname(link), { recursive: true })
  symlinkSync(packageDir, link)
  return pathToFileURL(join(scope, 'placeholder.js')).href
}

/** 用 file: 依赖 + node_modules 链接搭一个一次性 profile（不碰活跃 profile）。 */
function scratchProfile(packageDir) {
  const dir = scratch('tm-profile-')
  const link = join(dir, 'node_modules', ...NAME.split('/'))
  mkdirSync(dirname(link), { recursive: true })
  symlinkSync(packageDir, link)
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-tm-package-check',
    private: true,
    dependencies: { [NAME]: `file:${packageDir}` },
    dsh: { profile: { bundles: [NAME] } },
  }, undefined, 2) + '\n')
  return dir
}

/** 找 dsh 安装包根目录：环境变量优先，其次常见全局布局。 */
function findRuntime() {
  const candidates = []
  if (process.env.DSH_RUNTIME !== undefined && process.env.DSH_RUNTIME !== '') candidates.push(process.env.DSH_RUNTIME)
  const root = run('npm', ['root', '-g'])
  if (root.code === 0) candidates.push(join(root.out.trim(), '@deepseek-ai', 'dsh'))
  candidates.push(join(dirname(process.execPath), '..', 'lib', 'node_modules', '@deepseek-ai', 'dsh'))
  for (const candidate of candidates) {
    const dir = resolve(candidate)
    if (existsSync(join(dir, 'package.json')) && existsSync(join(dir, 'node_modules', '@deepseek-ai', 'dsh-app-boot', 'package.json'))) return dir
  }
  return undefined
}

const runtimeDir = findRuntime()
if (!check('找到 dsh 安装（DSH_RUNTIME）', runtimeDir !== undefined, '设置 DSH_RUNTIME 指向 @deepseek-ai/dsh 包根目录')) {
  console.log('\n无法反射真实运行时，分发包契约不成立')
  process.exit(1)
}
const boot = await import(pathToFileURL(join(runtimeDir, 'node_modules', '@deepseek-ai', 'dsh-app-boot', 'lib', 'index.js')).href)
const operations = await import(pathToFileURL(join(runtimeDir, 'node_modules', '@deepseek-ai', 'dsh-plugin-manager', 'lib', 'types', 'operations.js')).href)
const installAnchor = join(runtimeDir, 'package.json')
const runtimeVersion = boot.getDshRuntimeVersion()
console.log(`runtime: ${runtimeDir} (${runtimeVersion})`)

/** 对任意包目录跑 loader 级契约（工作区与解包产物共用）。 */
function assertLoaderContract(label, packageDir) {
  const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'))
  const bundle = manifest.dsh?.bundle
  if (!check(`${label}: package.json 声明 dsh.bundle.patch`, bundle?.patch !== undefined, JSON.stringify(manifest.dsh))) return
  const patchPaths = boot.bundlePatchPaths(packageDir, bundle)
  if (!check(`${label}: 补丁文件存在`, patchPaths.length > 0 && patchPaths.every((file) => existsSync(file)), patchPaths.join(', '))) return
  const rows = boot.composeEntries([patchPaths.flatMap((file) => boot.loadOverlayPatches('test-package', file))])
  const ours = rows.filter((row) => row.name === NAME)
  check(`${label}: 补丁只插入一条本包 entry`, rows.length === 1 && ours.length === 1, JSON.stringify(rows))
  check(`${label}: entry 带稳定 id（供用户层按 id 覆写）`, ours[0]?.id === 'dsh-team-model', JSON.stringify(ours[0]))
  check(`${label}: entry 未被标记 disabled`, ours[0]?.disabled === undefined || ours[0]?.disabled === false, JSON.stringify(ours[0]?.disabled))
  if (bundle.platforms !== undefined) {
    let platformError
    try {
      boot.assertBundlePlatform(bundle.platforms, process.platform)
    } catch (error) {
      platformError = error
    }
    check(`${label}: dsh.bundle.platforms 在当前平台可用`, platformError === undefined, String(platformError))
  }
  const issue = boot.evaluatePluginCompatibility(manifest)
  check(`${label}: dsh 兼容性要求全部满足`, issue === undefined, JSON.stringify(issue))
  const meta = boot.readPluginMeta(NAME, importScope(packageDir))
  check(`${label}: readPluginMeta 无诊断`, meta?.error === undefined, String(meta?.error))
  check(`${label}: readPluginMeta 读出英文标题`, typeof meta?.title?.en === 'string' && meta.title.en !== NAME, JSON.stringify(meta?.title))
  check(`${label}: readPluginMeta 读出中文标题`, typeof meta?.title?.zh === 'string' && meta.title.zh !== '', JSON.stringify(meta?.title))
  check(`${label}: readPluginMeta 读出图标 data URI`, typeof meta?.icon === 'string' && meta.icon.startsWith('data:image/svg+xml;base64,'), String(meta?.icon).slice(0, 32))
}

try {
  console.log('工作区 manifest / 补丁 / 元数据')
  assertLoaderContract('工作区', ROOT)

  const exportsMap = MANIFEST.exports ?? {}
  for (const key of ['.', './client', './package.json', './locale/*.json', './icon']) {
    check(`exports 声明 ${key}`, exportsMap[key] !== undefined, Object.keys(exportsMap).join(', '))
  }
  const locales = {}
  for (const language of ['en', 'zh']) {
    const file = join(ROOT, 'locale', `${language}.json`)
    if (!check(`locale/${language}.json 存在`, existsSync(file))) continue
    try {
      locales[language] = JSON.parse(readFileSync(file, 'utf8'))
    } catch (error) {
      check(`locale/${language}.json 是合法 JSON`, false, String(error))
    }
    const meta = locales[language]?.meta ?? {}
    check(`locale/${language} meta.title 非空`, typeof meta.title === 'string' && meta.title.trim() !== '', JSON.stringify(meta.title))
    check(`locale/${language} meta.description 非空`, typeof meta.description === 'string' && meta.description.trim() !== '', JSON.stringify(meta.description))
  }
  if (locales.en !== undefined && locales.zh !== undefined) {
    check('中文标题不是英文标题的占位复制', locales.zh.meta?.title !== locales.en.meta?.title, `${locales.zh.meta?.title} / ${locales.en.meta?.title}`)
  }
  const iconFile = join(ROOT, 'icon.svg')
  if (check('icon.svg 存在', existsSync(iconFile))) {
    const icon = readFileSync(iconFile, 'utf8')
    check('icon.svg 是 SVG 根元素', /^\s*<svg[\s>]/u.test(icon), icon.slice(0, 40))
    check('icon.svg 带 viewBox（可缩放）', /viewBox="[^"]+"/u.test(icon), '')
    check('icon.svg 小于 256 KiB', statSync(iconFile).size <= 256 * 1024, String(statSync(iconFile).size))
  }
  const clientExport = exportsMap['./client']
  const clientPath = typeof clientExport === 'string'
    ? clientExport
    : clientExport?.default ?? clientExport?.import ?? clientExport?.require
  if (check('exports["./client"] 指向存在的文件', typeof clientPath === 'string' && existsSync(join(ROOT, clientPath)), String(clientPath))) {
    const banner = readFileSync(join(ROOT, clientPath), 'utf8').match(/__ModuleLoader__\.load\(\{\s*id:\s*"([^"]+)"/u)
    check('client 产物以包名注册 ModuleLoader', banner?.[1] === NAME, banner?.[1])
    check('dsh.client.platform = web', MANIFEST.dsh?.client?.platform === 'web', JSON.stringify(MANIFEST.dsh?.client))
  }

  console.log('npm pack → 解包后的实际产物')
  const packDir = scratch('tm-pack-')
  const packed = run('npm', ['pack', '--json', '--pack-destination', packDir, '--ignore-scripts'], { cwd: ROOT })
  if (!check('npm pack 成功', packed.code === 0, brief(packed))) {
    console.log('\n打包失败，后续产物检查无意义')
    throw new Error('pack failed')
  }
  let tarball
  try {
    tarball = join(packDir, JSON.parse(packed.out.slice(packed.out.indexOf('[')))[0].filename)
  } catch (error) {
    check('npm pack 输出可解析', false, `${String(error)} ${brief(packed)}`)
  }
  let packageDir
  if (check('tarball 已生成', tarball !== undefined && existsSync(tarball), String(tarball))) {
    const extractDir = scratch('tm-unpack-')
    const untar = run('tar', ['-xzf', tarball, '-C', extractDir])
    if (check('tarball 可解包', untar.code === 0, brief(untar))) {
      packageDir = join(extractDir, 'package')
      const files = []
      const walk = (dir, prefix) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
          if (entry.isDirectory()) walk(join(dir, entry.name), rel)
          else files.push(rel)
        }
      }
      walk(packageDir, '')
      for (const file of ['package.json', 'README.md', 'cordis.patch.yml', 'dsh.plugin.json', 'icon.svg', 'locale/en.json', 'locale/zh.json', 'lib/index.js', 'lib/client.js', 'lib/types/index.d.ts']) {
        check(`打包包含 ${file}`, files.includes(file), files.join(', '))
      }
      for (const forbidden of ['src', 'scripts', 'node_modules', 'reviews', 'package-lock.json']) {
        check(`打包不含 ${forbidden}`, files.every((file) => file !== forbidden && !file.startsWith(`${forbidden}/`)), '')
      }
      check('打包的 client 产物仍以包名注册 ModuleLoader',
        /__ModuleLoader__\.load\(\{\s*id:\s*"([^"]+)"/u.exec(readFileSync(join(packageDir, 'lib', 'client.js'), 'utf8'))?.[1] === NAME, '')
      assertLoaderContract('解包产物', packageDir)
    }
  }

  console.log('一次性 profile 真实安装（dsh plugin add）')
  if (process.env.TM_SKIP_INSTALL === '1') {
    skip('一次性 profile 真实安装', 'TM_SKIP_INSTALL=1 显式跳过')
  } else if (packageDir === undefined) {
    check('一次性 profile 真实安装', false, '没有可安装的解包产物')
  } else {
    const pnpmBin = [process.env.TM_PNPM, join(dirname(dirname(runtimeDir)), 'pnpm', 'pnpm')]
      .filter((candidate) => typeof candidate === 'string' && candidate !== '')
      .find((candidate) => existsSync(candidate))
    const dshBin = join(runtimeDir, 'lib', 'bin.js')
    if (!check('找到 pnpm 与 dsh bin.js', pnpmBin !== undefined && existsSync(dshBin), `pnpm=${String(pnpmBin)} dshBin=${dshBin}`)) {
      check('一次性 profile 真实安装', false, '设置 TM_PNPM 指向 pnpm 可执行文件')
    } else {
      const home = scratch('tm-install-home-')
      const env = { ...process.env, DSH_HOME: home, PATH: `${dirname(pnpmBin)}:${process.env.PATH ?? ''}` }
      const install = run(process.execPath, [
        dshBin, 'plugin', '--profile', 'pkgcheck', 'add', `link:${packageDir}`, '--offline', '--ignore-scripts',
      ], { env, cwd: home })
      check('dsh plugin add 退出码为 0', install.code === 0, brief(install))
      check('安装未被降级为普通依赖', !/declares no dsh\.bundle/u.test(install.out), brief(install))
      const profileDir = join(home, 'profiles', 'pkgcheck')
      const profileManifestPath = join(profileDir, 'package.json')
      if (check('一次性 profile 清单已生成', existsSync(profileManifestPath), brief(install))) {
        const selected = JSON.parse(readFileSync(profileManifestPath, 'utf8')).dsh?.profile?.bundles ?? []
        check('安装后 bundle 列表选中本包', selected.includes(NAME), JSON.stringify(selected))
        const installed = boot.loadProfileDirectory('test-package', profileDir, installAnchor, { userLayer: false })
        check('安装后的 profile 未跳过本包', installed.skippedBundles.length === 0, JSON.stringify(installed.skippedBundles))
        const ownRows = boot.composeEntries(installed.layers.map((layer) => layer.patches)).filter((row) => row.name === NAME)
        check('安装后的 profile 恰好一条本包 entry', ownRows.length === 1, JSON.stringify(ownRows))
        check('安装后的本包 entry 可与用户层按 id 对齐', ownRows[0]?.id === 'dsh-team-model', JSON.stringify(ownRows[0]?.id))
        const dump = run(process.execPath, [dshBin, '--profile', 'pkgcheck', '--dump-config'], { env, cwd: home })
        check('--dump-config 退出码为 0', dump.code === 0, brief(dump))
        check('--dump-config 出现 id dsh-team-model', /id: dsh-team-model\b/u.test(dump.out), brief(dump))
        check('--dump-config 出现本包 name', dump.out.includes(`name: '${NAME}'`), brief(dump))
      }
    }
  }
} catch (error) {
  if (String(error?.message ?? error) !== 'pack failed') {
    failures += 1
    console.log(`  FAIL 未预期的异常 — ${String(error?.stack ?? error).slice(0, 600)}`)
  }
} finally {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
}

if (failures > 0) {
  console.log(`\n${failures} FAILURE(S)${skipped === 0 ? '' : `, ${skipped} skipped`}`)
  process.exit(1)
}
console.log(`\nALL PASS${skipped === 0 ? '' : ` (${skipped} skipped: 需显式 TM_SKIP_INSTALL 才有 skip)`}`)
