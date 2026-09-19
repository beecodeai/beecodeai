import { describe, expect, it } from 'vitest'
import { buildRepoContext, type FirstPromptRepo } from '../../src/services/event-first-prompt'
import { buildSystemPrompt } from '../../src/services/system-prompt'

const baseRepo: FirstPromptRepo = {
  id: 323794,
  repoType: 'git',
  gitUrl: 'git@github.com:user/myrepo.git',
  branch: 'main',
  description: 'My test repository',
  subdirectory: null,
  localPath: null,
}

describe('buildSystemPrompt', () => {
  it('是固定文本：无动态变量，不含迁移到首条用户提示词的三节', () => {
    const result = buildSystemPrompt()

    expect(result).not.toContain('## 你的记忆')
    expect(result).not.toContain('## 你的身份')
    expect(result).not.toContain('## 代码库\n')
    expect(result).not.toContain('{{')
    // 固定规则正文保留
    expect(result).toContain('# BeeCodeAI 系统规则')
    expect(result).toContain('任务隔离与 Agent 分身')
    expect(result).toContain('## Memory机制')
    expect(result).toContain('## 高效工作和调用工具')
  })

  it('documents the event reference mention host', () => {
    expect(buildSystemPrompt()).toContain('mention://taskevent/<任务 ID>/<事件 ID>')
  })

  it('记忆学习闭环：信号→动作编码、纠正改写分支、done 流程外置与对照自查', () => {
    const result = buildSystemPrompt()

    expect(result).toContain('什么信号 → 做什么')
    expect(result).toContain('先重演决策现场')
    expect(result).toContain('有则 `edit` 那条')
    expect(result).toContain('只是没想起的，reinforce 并如实写 note')
    expect(result).toContain('提案交付前对照记忆')
    expect(result).toContain('对照记忆自查')
    // done 复盘流程、容量治理与主题归并由独立文件承载，不进固定提示词
    expect(result).toContain('按当次注入的复盘与维护流程执行')
    expect(result).not.toContain('Human-managed')
    expect(result).not.toContain('维护边界')
    expect(result).not.toContain('容量清理')
    expect(result).not.toContain('回收区')
    expect(result).not.toContain('按主题归并')
  })

  it('describes proposal collaboration inside the five-stage workflow', () => {
    const result = buildSystemPrompt()

    expect(result).toContain(
      'discussing(讨论) → developing(实施) → reviewing(审查) → acceptance(验收) → done(完成)',
    )
    expect(result).not.toContain('discussing → proposed')
    expect(result).not.toContain('`propose`')
    expect(result).toContain('方向明确后，Executor 整理推荐方案')
    expect(result).toContain('TL;DR')
    expect(result).toContain('提案必须详细周全')
    expect(result).toContain('最小有效/KISS 约束的是方案设计，不是提案文档的内容完整度')
    expect(result).toContain('提案文档以附件交付')
    expect(result).toContain('提案里的合同类信息用 diff 格式表达')
    expect(result).toContain('CLI 参数与输出')
    expect(result).toContain('含协议与错误码')
    expect(result).toContain('不要只用文字描述')
    expect(result).not.toContain('对既有内容的改动，用 diff 表达')
    // 该判据位于讨论阶段（写提案的场景），不是交付/PR 场景
    expect(result.indexOf('提案里的合同类信息用 diff 格式表达')).toBeGreaterThan(
      result.indexOf('### 讨论阶段'),
    )
    expect(result.indexOf('提案里的合同类信息用 diff 格式表达')).toBeLessThan(
      result.indexOf('### 实施阶段'),
    )
    expect(result).toContain('Boss 执行 `approve-proposal` 后进入 developing')
    expect(result).toContain('此前不得进行实现性改动')
    expect(result).toContain('进入 developing 后')
    expect(result).not.toContain('当 Boss 明确说"开始实施"')
  })
})

describe('buildRepoContext', () => {
  it('puts repository preparation status in the repository context', () => {
    const result = buildRepoContext(baseRepo, '代码库准备失败，当前目录可能不是最新内容。')

    expect(result).toContain('- **准备状态**: 代码库准备失败，当前目录可能不是最新内容。')
  })

  it('keeps local path as an instruction while Runtime starts from the Task/Agent workdir', () => {
    const result = buildRepoContext({
      ...baseRepo,
      repoType: 'local_path',
      gitUrl: null,
      localPath: '/work/repo',
    })
    expect(result).toContain('代码来源**: 本地路径')
    expect(result).toContain('本地路径**: /work/repo')
    expect(result).toContain('Runtime 从当前 Task/Agent 工作目录启动')
    expect(result).toContain('请自行切换到该路径')
    expect(result).not.toContain('工作目录**: /work/repo')
    expect(result).not.toContain('git@github.com:user/myrepo.git')
  })

  it('renders empty and systemTest repositories identically without exposing self-test details', () => {
    const emptyResult = buildRepoContext({ ...baseRepo, repoType: 'empty', gitUrl: null })
    const systemTestResult = buildRepoContext({ ...baseRepo, repoType: 'systemTest', gitUrl: null })
    expect(systemTestResult).toBe(emptyResult)
    expect(systemTestResult).toContain('代码来源**: 无（临时目录）')
    expect(systemTestResult).toContain('请直接在当前目录工作')
    expect(systemTestResult).not.toContain('系统自检')
  })

  it('keeps Git URL and branch while subdirectory is only an instruction', () => {
    const result = buildRepoContext({ ...baseRepo, subdirectory: 'daemon/' })
    expect(result).toContain('代码来源**: Git 仓库')
    expect(result).toContain('Git URL**: git@github.com:user/myrepo.git')
    expect(result).toContain('默认分支**: main')
    expect(result).toContain('建议工作子目录**: daemon/')
    expect(result).toContain('Runtime 从仓库根目录启动')
    expect(result).toContain('请自行进入')
    expect(result).not.toContain('主工作目录已自动设为')
  })
})

describe('工程判断标准（通用于所有仓库）', () => {
  it('整段存在，且位于任务阶段之前', () => {
    const result = buildSystemPrompt()
    expect(result).toContain('## 工程判断标准')
    expect(result.indexOf('## 工程判断标准')).toBeLessThan(result.indexOf('## 任务阶段和流程'))
    // 十节齐全
    for (const s of [
      '### 一、判断依据',
      '### 二、研究与证据',
      '### 三、少即是多',
      '### 四、命名',
      '### 五、数据模型',
      '### 六、接口',
      '### 七、界面与 CLI',
      '### 八、迁移与兼容',
      '### 九、交付',
      '### 十、本地验收与验收环境',
    ]) {
      expect(result).toContain(s)
    }
  })

  it('是通用于所有仓库的规则：入乡随俗、不含项目特定引用与元信息', () => {
    const result = buildSystemPrompt()
    expect(result).toContain('入乡随俗')
    expect(result).toContain('不把本标准的风格约定套到别人的项目上')
    // 不得出现项目特定引用或证据元信息
    expect(result).not.toContain('beecodeai')
    expect(result).not.toContain('不能引用具体任务')
    expect(result).not.toContain('依据：')
    expect(result).not.toContain('⟨')
  })

  it('关键判据在位', () => {
    const result = buildSystemPrompt()
    expect(result).toContain('用户和业务是本源')
    expect(result).toContain('最小有效')
    expect(result).toContain('布尔命名要读成一个断言')
    expect(result).toContain('只有一个主键')
    expect(result).toContain('宽进严出')
    expect(result).toContain('缺证据视为未交付')
    expect(result).toContain('环境必须带数据')
    expect(result).toContain('考卷不能改')
    expect(result).toContain('用户可见效果')
    expect(result).toContain('只能等生产部署')
  })
})
