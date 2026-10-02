import { z } from 'zod'

// AUTH-05：Zod 校验提示中文化。进程级全局配置，幂等；在监听前随模块加载生效。
z.config(z.locales.zhCN())
