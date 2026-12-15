import { parseArgs } from "node:util";

/**
 * 构建入口统一的参数解析。
 *
 * - `-h` / `--help` 在任何校验和副作用之前打印用法并退出 0，帮助永远可用；
 * - 未知参数、缺少取值、多余的位置参数直接失败，不再静默按缺省值继续构建。
 *
 * 用法文本由各入口自己维护：各入口的选项集不同，和选项声明放在同一个文件里，
 * 加参数时不容易漏改帮助。选项值支持 `--name value` 与 `--name=value` 两种写法。
 */
export function parseBuildArgs({ argv, command, usage, options = {}, allowPositionals = false }) {
	if (argv.includes("--help") || argv.includes("-h")) {
		console.log(usage);
		process.exit(0);
	}
	try {
		return parseArgs({ args: argv, options, allowPositionals }).values;
	} catch (error) {
		// 只包装解析错误；参数声明写错这类程序缺陷保持原样，不伪装成用户参数问题。
		if (!(typeof error.code === "string" && error.code.startsWith("ERR_PARSE_ARGS"))) {
			throw error;
		}
		// 保留 Node 的原始错误细节（未知的是哪个参数），前面补中文说明和用法指引。
		throw new Error(`参数错误：${error.message}\n运行 ${command} --help 查看用法`);
	}
}
