/**
 * 从 dsh 源码仓库重新生成一个 mod 的代码级补丁与子包产物。
 *
 * 为什么需要这个脚本：mod 的补丁是打在 **npm 发布产物**（打包后的 lib/index.js）上的，
 * 而 dsh 每发一版那些文件都会变，补丁十有八九贴不上。上游一升级就得重做一遍 ——
 * 之前这一步没有脚本，全靠手工比对，于是每次升级都变成一场事故。
 *
 * 做法：把「源码仓库构建出的产物」和「同版本 npm 发布的产物」对比。
 * 两边用同一套工具链构建，差异就只剩 mod 自己的改动 —— 实测四个包分别只差
 * 39 / 48 / 14 / 4 行，干净得可以直接当补丁用。
 *
 * 前提：源码仓库已经 rebase 到目标版本并构建过（npm run build:lib）。
 *
 * 用法：
 *   node scripts/gen-mod-patches.mjs \
 *     --source ~/deepseek-harness/dsh-source \
 *     --stock  "~/Library/Application Support/Krill/dsh" \
 *     --pack   ~/.dsh/desktop-plugins/@dsh-external/dsh-vision-pack
 */
import { spawnSync } from 'node:child_process'
import {
  readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync, copyFileSync, statSync, rmSync,
} from 'node:fs'
import { join, basename } from 'node:path'

const argv = process.argv.slice(2)
const arg = (name) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 ? argv[i + 1] : undefined
}
const SOURCE = arg('source')
const STOCK = arg('stock')
const PACK = arg('pack')
if (SOURCE === undefined || STOCK === undefined || PACK === undefined) {
  console.error('用法：--source <dsh-source> --stock <未打补丁的运行时根> --pack <mod 目录>')
  process.exit(2)
}

/** 扫源码仓库，建「包名 → 目录」的映射，不写死路径。 */
function sourcePackageMap(root) {
  const map = new Map()
  const packages = join(root, 'packages')
  for (const group of readdirSync(packages)) {
    const groupDir = join(packages, group)
    try { if (!statSync(groupDir).isDirectory()) continue } catch { continue }
    for (const name of readdirSync(groupDir)) {
      const dir = join(groupDir, name)
      try {
        const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
        if (typeof pkg.name === 'string') map.set(pkg.name, dir)
      } catch { /* 不是包，跳过 */ }
    }
  }
  return map
}

/** 读某个包在 stock 运行时里的版本。 */
function stockVersion(pkgName) {
  try {
    const p = join(STOCK, 'node_modules', ...pkgName.split('/'), 'package.json')
    return JSON.parse(readFileSync(p, 'utf8')).version ?? null
  } catch { return null }
}

const packManifestPath = join(PACK, 'package.json')
const packManifest = JSON.parse(readFileSync(packManifestPath, 'utf8'))
const decls = packManifest.krill?.corePatches ?? []
if (decls.length === 0) {
  console.error('mod 的 package.json 里没有 krill.corePatches')
  process.exit(2)
}

const srcMap = sourcePackageMap(SOURCE)
let target = null
let failed = 0
const stagedPatches = []

console.log('=== 生成补丁 ===')
for (const d of decls) {
  const srcDir = srcMap.get(d.package)
  if (srcDir === undefined) {
    console.error(`  ✗ ${d.package}：源码仓库里找不到这个包`)
    failed += 1
    continue
  }
  const rel = d.verify?.file ?? 'lib/index.js'
  const stockFile = join(STOCK, 'node_modules', ...d.package.split('/'), rel)
  const builtFile = join(srcDir, rel)
  if (!existsSync(stockFile) || !existsSync(builtFile)) {
    console.error(`  ✗ ${d.package}：缺 ${!existsSync(stockFile) ? stockFile : builtFile}`)
    failed += 1
    continue
  }

  // diff 的退出码：0=无差异，1=有差异，>1=出错。有差异才是我们要的正常情况
  const r = spawnSync('diff', ['-u', '--label', `a/${rel}`, '--label', `b/${rel}`, stockFile, builtFile],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (r.status === 0) {
    console.error(`  ✗ ${d.package}：两份产物完全相同。要么源码仓库没构建，`
      + '要么 --stock 指向的运行时已经打过补丁了 —— 它必须是干净的发布版')
    failed += 1
    continue
  }
  if (r.status !== 1) {
    console.error(`  ✗ ${d.package}：diff 出错 ${r.stderr ?? ''}`)
    failed += 1
    continue
  }

  const out = join(PACK, d.file)
  const lines = r.stdout.split('\n').filter((l) => /^[+-][^+-]/.test(l)).length
  const v = stockVersion(d.package)
  if (v !== null) target = v
  stagedPatches.push({ pkg: d.package, file: d.file, out, content: r.stdout, lines, v })
}

// 子包产物先做完整校验，收集后再统一写入，防止失败留下混合产物
const stagedSubs = []
const subs = join(PACK, 'packages')
for (const name of existsSync(subs) ? readdirSync(subs) : []) {
  const subDir = join(subs, name)
  let subName
  try { subName = JSON.parse(readFileSync(join(subDir, 'package.json'), 'utf8')).name } catch { continue }
  const srcDir = srcMap.get(subName)
  if (srcDir === undefined) {
    console.error(`  ✗ ${subName}：源码仓库里找不到`)
    failed += 1
    continue
  }
  const srcLib = join(srcDir, 'lib')
  if (!existsSync(srcLib)) {
    console.error(`  ✗ ${subName}：源码里没有 lib/，先构建`)
    failed += 1
    continue
  }
  const files = []
  for (const f of readdirSync(srcLib)) {
    if (f.endsWith('.tsbuildinfo')) continue
    const s = join(srcLib, f)
    try { if (statSync(s).isDirectory()) continue } catch { continue }
    files.push({ src: s, name: f })
  }
  stagedSubs.push({ subName, srcBase: basename(srcDir), dstLib: join(subDir, 'lib'), files })
}

if (failed > 0) {
  console.error(`\n${failed} 项检查未通过，中止 —— 未改动任何补丁或子包产物`)
  process.exit(1)
}

for (const p of stagedPatches) {
  mkdirSync(join(p.out, '..'), { recursive: true })
  writeFileSync(p.out, p.content, 'utf8')
  console.log(`  ✓ ${p.pkg} → ${p.file}（${p.lines} 行改动，针对 ${p.v ?? '未知版本'}）`)
}

// 版本声明跟着一起更新，否则装的时候会拿旧版本号去比范围
if (target !== null) {
  for (const d of packManifest.krill.corePatches) {
    d.authoredFor = target
    delete d.appliesTo
  }
  writeFileSync(packManifestPath, `${JSON.stringify(packManifest, null, 2)}\n`, 'utf8')
  console.log(`\n=== 版本声明已更新为 ${target} ===`)
}

console.log('\n=== 同步子包产物 ===')
for (const sub of stagedSubs) {
  const tmpLib = `${sub.dstLib}.tmp-${Date.now()}`
  rmSync(tmpLib, { recursive: true, force: true })
  mkdirSync(tmpLib, { recursive: true })
  for (const f of sub.files) {
    copyFileSync(f.src, join(tmpLib, f.name))
  }
  rmSync(sub.dstLib, { recursive: true, force: true })
  mkdirSync(join(sub.dstLib, '..'), { recursive: true })
  for (const f of sub.files) {
    mkdirSync(sub.dstLib, { recursive: true })
    copyFileSync(join(tmpLib, f.name), join(sub.dstLib, f.name))
  }
  rmSync(tmpLib, { recursive: true, force: true })
  console.log(`  ✓ ${sub.subName} ← ${sub.srcBase}/lib（${sub.files.length} 个文件）`)
}

console.log('\n完成。接下来：node scripts/pack-mod.mjs 重新打包，再重装 mod。')
