/**
 * Android SDK 定位与 jar 编译（screen-service.jar / vtree.jar）。
 *
 * javac 用 android.jar 当 bootclasspath，d8 把 class 转 dex；缺 SDK/javac 直接失败，不降级。
 */

import { tmpdir } from 'node:os'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { APP_ANDROID_ASSETS_DIR, REPO_ROOT, SCREEN_SOURCE_DIR, VTREE_SOURCE_DIR, fail, listFiles, log, runCapture } from './build-common.mjs'

/**
 * 找编译 jar 用的 Android SDK：android.jar（API 35）与 d8（build-tools 里版本最高的那份）。
 *
 * 依次看 $ANDROID_HOME、$ANDROID_SDK_ROOT，最后回落到这台机器的默认安装位置；每一处都要求
 * platform 与 build-tools 同时存在。缺哪个在错误信息里点名，不做降级、不猜替代品。
 */
export function resolveAndroidSdk({ env = process.env, fallback = '/home/ubuntu/opt/android-sdk' } = {}) {
	const roots = []
	for (const key of ['ANDROID_HOME', 'ANDROID_SDK_ROOT']) {
		const value = env[key]
		if (value) roots.push({ label: key, root: resolve(value) })
	}
	roots.push({ label: '默认路径', root: fallback })
	const problems = []
	for (const { label, root } of roots) {
		const androidJar = join(root, 'platforms/android-35/android.jar')
		const buildToolsRoot = join(root, 'build-tools')
		const d8 = existsSync(buildToolsRoot) ? pickD8(buildToolsRoot) : null
		const lambdaStubs = d8 ? join(buildToolsRoot, d8.name, 'core-lambda-stubs.jar') : null
		const missing = []
		if (!existsSync(androidJar)) missing.push('platforms/android-35/android.jar')
		if (!existsSync(buildToolsRoot)) missing.push('build-tools/')
		else if (!d8) missing.push('build-tools/*/d8')
		else if (!existsSync(lambdaStubs)) missing.push(`build-tools/${d8.name}/core-lambda-stubs.jar`)
		if (missing.length === 0) return { root, androidJar, d8, lambdaStubs }
		problems.push(`${label}（${root}）缺 ${missing.join('、')}`)
	}
	fail(
		`找不到 Android SDK 编译 jar：${problems.join('；')}。` +
			'装上 platforms;android-35 与 build-tools，或用 ANDROID_HOME / ANDROID_SDK_ROOT 指向 SDK 根目录。',
	)
}

/** build-tools 可能有多个版本（34/35/36 并存），取版本号最大的那份。 */
function pickD8(buildToolsRoot) {
	const candidates = []
	for (const name of readdirSync(buildToolsRoot)) {
		if (!/^\d+(\.\d+)*$/.test(name)) continue
		const path = join(buildToolsRoot, name, 'd8')
		if (existsSync(path)) candidates.push({ name, path })
	}
	if (candidates.length === 0) return null
	candidates.sort((left, right) => compareVersions(right.name, left.name))
	return candidates[0]
}

function compareVersions(left, right) {
	const a = left.split('.').map(Number)
	const b = right.split('.').map(Number)
	for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
		const x = a[index] ?? 0
		const y = b[index] ?? 0
		if (x !== y) return x - y
	}
	return 0
}

/**
 * 把一组 Java 源码编成「只含 classes.dex」的 jar：设备上 dalvikvm / uiautomator runtest 都按 dex 加载 jar。
 *
 * - javac 用 android.jar 当 bootclasspath：宿主 JDK 的 java.* 和 Android 的签名对不上，不能混用；
 * - d8 把 class 转 dex（--min-api 26），--classpath 让 d8 看到只参与编译、不进产物的类；
 * - 中间目录用 mktemp 建，结束删掉，仓库里只留最终 jar。
 */
function buildDexJar({ label, sources, androidJar, lambdaStubs, d8, destination, dexFilter = () => true }) {
	// 源码为空说明打包落点写错了；不产出空 jar 让问题留到设备上。
	if (sources.length === 0) fail(`${label}: 没有可编译的 Java 源码`)
	const temp = mkdtempSync(join(tmpdir(), `bee-${label.replace(/\.jar$/, '')}-`))
	try {
		const classesDir = join(temp, 'classes')
		const dexDir = join(temp, 'dex')
		mkdirSync(classesDir, { recursive: true })
		// android.jar 里没有 LambdaMetafactory：lambda 语法要靠 build-tools 的 core-lambda-stubs
		// 参与编译（d8 会把 invokedynamic 脱糖，设备上不需要这个 jar）。
		runCapture('javac', [
			'-source',
			'8',
			'-target',
			'8',
			'-encoding',
			'UTF-8',
			'-bootclasspath',
			androidJar,
			'-classpath',
			lambdaStubs,
			'-d',
			classesDir,
			...sources,
		])
		const classFiles = listFiles(classesDir)
			.filter((path) => path.endsWith('.class') && dexFilter(path))
			.map((path) => join(classesDir, path))
		if (classFiles.length === 0) fail(`${label}: javac 没有产出 class 文件`)
		mkdirSync(dexDir, { recursive: true })
		runCapture(d8.path, [
			'--lib',
			androidJar,
			'--classpath',
			classesDir,
			'--min-api',
			'26',
			'--output',
			dexDir,
			...classFiles,
		])
		if (!existsSync(join(dexDir, 'classes.dex'))) fail(`${label}: d8 没有产出 classes.dex`)
		mkdirSync(dirname(destination), { recursive: true })
		rmSync(destination, { force: true })
		runCapture('jar', ['--create', '--file', destination, '-C', dexDir, 'classes.dex'])
		const sizeKb = Math.round(statSync(destination).size / 1024)
		log(`${label}: ${sizeKb} KB（${classFiles.length} 个 class）`)
	} finally {
		rmSync(temp, { recursive: true, force: true })
	}
}

/**
 * 编 App 拉起虚拟屏幕服务、取元素树要用的两个 jar，放进 App 的 assets。
 *
 * - screen-service.jar：screen/src 下全部 Java（虚拟屏幕服务进程），给 App 从 assets 复制；
 * - vtree.jar：DisplayDump + uiautomator stub。stub 只参与编译，不进 dex——设备上由
 *   uiautomator 框架提供真实实现，把假类打进产物会遮蔽真类。
 *
 * assets/android/ 给 App 用（被 gitignore 忽略，每次构建重新生成）；vtree.jar 另外装进
 * runtime 的 usr/share/vision/——vision 命令在 runtime 里跑，按前缀路径取 jar 推到设备。
 * 缺 SDK / javac 直接失败，不降级。
 */
export function installAndroidJars({
	runtimeRoot,
	assetsDir = APP_ANDROID_ASSETS_DIR,
	screenSourceDir = SCREEN_SOURCE_DIR,
	vtreeSourceDir = VTREE_SOURCE_DIR,
} = {}) {
	if (!runtimeRoot) fail('installAndroidJars 需要 runtimeRoot：vtree.jar 要装进 usr/share/vision')
	const { root, androidJar, d8, lambdaStubs } = resolveAndroidSdk()
	log(`Android SDK: ${root}（build-tools ${d8.name}）`)
	const screenRoot = join(screenSourceDir, 'src')
	if (!existsSync(screenRoot)) fail(`虚拟屏幕服务源码目录不存在：${relative(REPO_ROOT, screenRoot)}`)
	const screenSources = listFiles(screenRoot)
		.filter((path) => path.endsWith('.java'))
		.map((path) => join(screenRoot, path))
	buildDexJar({
		label: 'screen-service.jar',
		sources: screenSources,
		androidJar,
		lambdaStubs,
		d8,
		destination: join(assetsDir, 'screen-service.jar'),
	})
	// vtree 的包名是 com.beecodeai.vision；stub 在 com.android.* / android.test.*，只编译不 dex。
	for (const dir of [join(vtreeSourceDir, 'com'), join(vtreeSourceDir, 'stub')]) {
		if (!existsSync(dir)) fail(`元素树源码目录不存在：${relative(REPO_ROOT, dir)}`)
	}
	const vtreeSources = listFiles(join(vtreeSourceDir, 'com'))
		.filter((path) => path.endsWith('.java'))
		.map((path) => join(vtreeSourceDir, 'com', path))
	const stubRoot = join(vtreeSourceDir, 'stub')
	const stubSources = listFiles(stubRoot)
		.filter((path) => path.endsWith('.java'))
		.map((path) => join(stubRoot, path))
	buildDexJar({
		label: 'vtree.jar',
		sources: [...vtreeSources, ...stubSources],
		androidJar,
		lambdaStubs,
		d8,
		destination: join(assetsDir, 'vtree.jar'),
		// uiautomator 的旧 test runner 在 Android 15 上会解析 android.test.RepetitiveTest；
		// 系统里已经删掉这个类，带上编译用的 stub 才能跑起来。
		dexFilter: (path) =>
			path.startsWith('com/beecodeai/vision/') || path === 'android/test/RepetitiveTest.class',
	})
	const visionJar = join(runtimeRoot, 'usr/share/vision/vtree.jar')
	mkdirSync(dirname(visionJar), { recursive: true })
	cpSync(join(assetsDir, 'vtree.jar'), visionJar)
	log('vtree.jar: 装进 usr/share/vision（vision 命令从这里推给设备）')
}
