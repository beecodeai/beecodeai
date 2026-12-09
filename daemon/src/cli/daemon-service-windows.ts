// Windows 计划任务服务：统一出口。
//
// 拆分前是单个 1191 行的 daemon-service-windows.ts；按职责拆成 8 个文件，
// 这里 re-export 保持原有导出名与导入路径不变（daemon/tests/cli 的
// vi.mock('../../src/cli/daemon-service-windows') 针对的就是这个路径）。
//
// 来源行区间：
// - types 45–174、199–203、638–643；status 20–44、55–76；task-definition 16–19、175–198、204–318
// - task-parse 319–505；runtime 506–637；create-service 644–723；service 724–888、979–1191
// - sharing-rules 889–978（从类里搬成函数，逻辑逐行不变）

export * from './daemon-service-windows/types'
export * from './daemon-service-windows/status'
export * from './daemon-service-windows/task-definition'
export * from './daemon-service-windows/task-parse'
export * from './daemon-service-windows/runtime'
export * from './daemon-service-windows/create-service'
export * from './daemon-service-windows/service'
