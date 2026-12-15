// 只读 CLI：输出产品解析引擎二进制时用的登录环境 PATH，给 CI 矩阵与运维排查取用。
//
// 必须是 .ts + bun：这里 import 的是 TypeScript 源码（与 scripts/verify-*.ts 一致），node 解析不了；
// 写成 .mjs 只有 bun 能跑、且更混淆。跨模块边界只走子进程 / CLI
// （见 webapp/tests/e2e/system-boundaries.test.mjs），调用方不 import daemon 源码。
//
// 解析结果就是 daemon 自己用的那份：getLoginEnvironment 内部用 `bash -lic` 捕获交互登录环境
// （`.bashrc` 追加的 ~/.kimi-code/bin、~/.mimocode/bin 都在里面），再经 mergeProductPath 把产品
// bin 目录前置。CI 用同一份，才不会出现「daemon 看得到、CI 看不到」。
//
// 用法：bun daemon/scripts/print-runtime-path.ts [cwd]
// 输出：{"path":"..."}；捕获失败直接非零退出，不静默退回调用方的 PATH。
import { getLoginEnvironment } from '../src/services/login-shell'

const cwd = process.argv[2] ?? process.cwd()
const environment = await getLoginEnvironment(cwd)
const path = environment.PATH ?? ''
if (!path) throw new Error('登录环境没有 PATH')
process.stdout.write(`${JSON.stringify({ path })}\n`)
