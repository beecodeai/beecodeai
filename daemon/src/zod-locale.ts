import { z } from 'zod'

// AUTH-05：daemon 侧 Zod 校验提示中文化（与 server 同一机制）。进程级全局、幂等。
z.config(z.locales.zhCN())
