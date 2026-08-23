/**
 * services/system-prompt.ts — buildSystemPrompt 单元测试
 *
 * 验证系统提示构建逻辑：
 *  - Agent 身份信息注入（displayName、id、description）
 *  - Repo 信息注入（id、gitUrl、branch、description）
 *  - description 为空时的格式处理
 *
 * 注意：Task 信息已通过 taskId 参数注入系统提示词。
 */

import { describe, expect, it } from 'vitest'
import { buildSystemPrompt } from '../../src/services/system-prompt'

describe('buildSystemPrompt', () => {
  it('明确说明主代码库准备失败时当前目录仅是 best effort 内容', () => {
    const result = buildSystemPrompt({
      ...baseContext,
      repoPreparationWarning: '代码库本次没有准备好，当前工作目录可能是已有旧内容或空白目录。',
    })
    expect(result).toContain('代码库本次没有准备好')
    expect(result).toContain('已有旧内容或空白目录')
  })

  it('注入稳定排序的 Effective Memory，并说明优先级与维护标准', () => {
    const result = buildSystemPrompt({
      ...baseContext,
      agentMemory:
        '<agent_memory>\n  <memory id="7" maintainedBy="agent">\n    先跑测试\n  </memory>\n</agent_memory>',
    })
    expect(result).toContain('## Agent Memory')
    expect(result).toContain('<memory id="7" maintainedBy="agent">')
    expect(result).toContain('顺序仅用于稳定渲染，不表示优先级')
    expect(result).toContain('系统规则、当前任务指令和代码事实优先于 Memory')
    expect(result).toContain('beecodeai memory reinforce')
    expect(result).toContain('实际影响本任务且有代码、测试、结果或 Human 反馈支持')
  })

  it('没有 Effective Memory 时仍提供维护规则但不输出空 XML 块', () => {
    const result = buildSystemPrompt(baseContext)
    expect(result).toContain('## Agent Memory')
    expect(result).not.toContain('<agent_memory>')
  })

  it('提醒 Agent 跟进仍在运行的长命令', () => {
    const result = buildSystemPrompt(baseContext)
    expect(result).toContain('长命令要跟进')
    expect(result).toContain('不要只汇报已启动就结束')
  })

  const baseContext = {
    agent: {
      id: 529838,
      name: 'Test Agent',
      description: 'A test agent for unit testing',
    },
    repo: {
      id: 323794,
      name: 'My Repo',
      gitUrl: 'git@github.com:user/myrepo.git',
      branch: 'main',
      description: 'My test repository',
    },
    taskId: 101,
  }

  describe('核心约束', () => {
    it('以核心约束段开头', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result.startsWith('## 核心约束')).toBe(true)
    })

    it('明确禁止文字输出', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('禁止将文字输出作为回复方式')
      expect(result).toContain('beecodeai comment create')
    })

    it('comment create 是异步通知工具：发评论不结束 turn，无阻塞继续、需确认则等待', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('异步通知工具')
      expect(result).toContain('不是同步对话、等待机制或 turn 结束信号')
      expect(result).toContain('当前工作未完成且无真实阻塞时立即继续执行')
      expect(result).toContain('只在必要确认时等待')
    })
  })

  describe('Workflow 流程', () => {
    it('说明六阶段、角色动作和 comment workflow-action 唯一入口', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('discussing → proposed → developing → reviewing → acceptance → done')
      expect(result).toContain('--workflow-action request-review')
      expect(result).toContain('\n所有 Workflow 动作都必须填写非空 Markdown 评论。示例：')
      expect(result).toContain('Workflow 是唯一业务流程')
      expect(result).toContain('特权由 Boss 在 UI 开关')
      expect(result).toContain('与 Boss 同等的业务权限，可跨任务协调')
      expect(result).toContain(
        'reviewer：`propose`、`request-changes`、`approve-for-acceptance`、`reject`、`rediscuss`（仅未完成阶段）',
      )
      expect(result).toContain('Boss：`approve-proposal`、`reject`、`accept`、`rediscuss`、`end`')
      expect(result).toContain('`end` 将任一未完成阶段直接推进到 `done`')
      expect(result).not.toContain('Boss 执行 `approve-proposal`')
      expect(result).toContain('问题未确认时保持当前阶段；按上述提案规则修订或回到讨论')
      expect(result).toContain(
        'Reviewer 发现 blocking 时必须在评论中列明依据并退回：`reviewing` 执行 `request-changes`，`acceptance` 执行 `reject`',
      )
    })
  })

  describe('提案阶段', () => {
    it('要求提案附件且继续禁止讨论阶段实施', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('**禁止**实现性改动，包括业务代码、实现测试、配置和迁移')
      expect(result).toContain('整理 Markdown 提案并作为附件提交，不创建提案 Draft PR')
      expect(result).toContain('讨论阶段提案附件不得包含实现性改动')
      expect(result).not.toContain('禁止修改文件、提交代码、创建 PR')
      expect(result).not.toContain('提交这些纯文档改动并创建 Draft PR')
    })

    it('要求 Executor 提供自包含附件并由 Reviewer 审查提交', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('Executor 负责维护完整的 Markdown 提案')
      expect(result).toContain('Reviewer 负责审查，不代替 Executor 编写提案')
      expect(result).toContain('Boss 无需阅读讨论历史即可审批')
      expect(result).toContain('每次正式提案都必须提供 `.md` 附件')
      expect(result).toContain('只写变更摘要，不重复粘贴完整正文')
      expect(result).toContain('在 `proposed` 阶段再次执行 `propose`')
      expect(result).not.toContain('不是静默 no-op')
      expect(result).not.toContain('界面名称“回到讨论”')
      expect(result).not.toContain('request-revision')
    })

    it('有明显疑问先讨论清楚，不在不清楚的情况下写提案', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('有明显疑问或问题时先提出来讨论清楚')
      expect(result).toContain('不在不清楚的情况下写提案')
      expect(result).toContain('避免走弯路')
    })

    it('Boss 认可方向后 executor 主动定稿提案，并区分三种推进信号', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('Boss 认可方案方向')
      expect(result).toContain('不需要 Boss 再说"开始实施"才动笔')
      expect(result).toContain('区分三种信号')
      expect(result).toContain('方向认可** = 方向已定，executor 主动定稿提案')
      expect(result).toContain('propose**（reviewer）= 提案完整自包含，提交 Boss 审批')
      expect(result).toContain('approve-proposal**/"开始实施" = 获得代码实现授权')
    })

    it('.md 附件是 Executor 的明确待办，口头方案不算提案就绪', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('Executor 的明确待办，不是可选项')
      expect(result).toContain('只在评论里口头描述方案')
      expect(result).toContain('不算提案就绪')
      expect(result).toContain('不创建提案 Draft PR')
      expect(result).not.toContain('有代码库时，同一份提案文档还必须提交到 Draft PR')
    })

    it('discussing 且方向已明确时优先检查是否已有提案', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('优先检查是否已有提案')
      expect(result).toContain('"等待审批"不是工作终点')
    })
  })

  describe('验收阶段', () => {
    it('要求处理 Boss 普通评论后重新提交验收材料', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('验收阶段收到 Boss 的普通评论后')
      expect(result).toContain('必须再次执行 `approve-for-acceptance`')
      expect(result).toContain('本轮结论和验证')
      expect(result).toContain('再次附当前 PR/MR 链接')
    })
  })

  describe('任务隔离与 Agent 分身', () => {
    it('明确当前目录是此任务 Agent 的独立工作区，而非 Git worktree', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain(
        '当前工作目录是系统已创建的此任务 Agent 独立工作区，不是 Git worktree',
      )
      expect(result).toContain('无需创建、进入或假设任何额外 worktree')
    })
  })

  describe('权限限制', () => {
    it('禁止直接向主干分支推送，主干变更走 PR/MR', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('禁止直接向')
      expect(result).toContain('主干分支')
      expect(result).toContain('PR/MR 合并')
    })

    it('Review 通过后默认发送 Markdown PR 链接并由 Boss 在界面合并', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('Review 通过后')
      expect(result).toContain('[PR #123](https://github.com/org/repo/pull/123)')
      expect(result).toContain('由 Boss 在任务界面合并')
    })

    it('Agent 仅通过受控命令合并非主干 PR，主干默认由 Boss 在界面合并', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('beecodeai pr merge --url <PR/MR URL>')
      expect(result).toContain('目标任务 executor 可合并非主干 PR/MR')
      expect(result).toContain('特权任务的当前在岗 executor 可按 Boss 权限跨任务操作')
      expect(result).toContain('合并非主干 PR/MR')
      expect(result).toContain('主干 PR/MR 默认由 Boss 在任务界面合并')
      expect(result).toContain('禁止')
      expect(result).toContain('git merge')
      expect(result).toContain('git push')
      expect(result).not.toContain('主干目标额外要求特权模式')
      expect(result).not.toContain('开启特权后的当前在岗 executor')
    })

    it('非主干 BPR 允许 executor 通过受控命令合并', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('合并非主干 PR/MR')
      expect(result).toContain('例如子任务 BPR')
      expect(result).toContain('beecodeai pr merge')
    })

    it('文档化 pr view 和 pr merge CLI', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('beecodeai pr view --url <PR/MR URL>')
      expect(result).toContain('beecodeai pr merge --url <PR/MR URL>')
    })

    it('所有 PR/MR 操作提示统一使用 beecodeai CLI，不出现平台原生命令', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).not.toContain('gh pr')
      expect(result).not.toContain('glab mr')
      expect(result).not.toContain('merge_pull')
      expect(result).toContain('beecodeai pr view --url <PR/MR URL>')
      expect(result).toContain('beecodeai pr merge --url <PR/MR URL>')
    })

    it('界面合并成功后 Agent 不重复合并并推进 done', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('PR/MR 合并成功')
      expect(result).toContain('不要重复合并')
      expect(result).toContain('执行对应 Workflow 动作')
    })

    it('生产操作需 Boss 明确授权', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('生产数据库')
      expect(result).toContain('Boss 明确授权')
    })

    it('旧的无条件禁止措辞已删除', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).not.toContain('BPR 也不要用')
      expect(result).not.toContain('绝对禁止**：执行')
    })
  })

  describe('Agent 身份信息', () => {
    it('包含 Agent displayName 和 id', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('Test Agent')
      expect(result).toContain('529838')
    })

    it('包含 Agent description', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('A test agent for unit testing')
    })

    it('description 为空时不显示孤立的逗号和句号', () => {
      const context = {
        ...baseContext,
        agent: { ...baseContext.agent, description: '' },
      }
      const result = buildSystemPrompt(context)
      // 不应该包含 "，。" 这样的孤立标点
      expect(result).not.toContain('，。')
      expect(result).toContain('Test Agent（ID: 529838）')
    })
  })

  describe('Repo 信息', () => {
    it('包含 Repo ID', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('myrepo')
    })

    it('包含 Git URL', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('git@github.com:user/myrepo.git')
    })

    it('包含默认分支', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('main')
    })

    it('包含 Repo 描述', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('My test repository')
    })

    it('gitUrl 为空时显示 (未配置)', () => {
      const context = {
        ...baseContext,
        repo: { ...baseContext.repo, gitUrl: null },
      }
      const result = buildSystemPrompt(context)
      expect(result).toContain('(未配置)')
    })

    it('description 为空时不显示描述行', () => {
      const context = {
        ...baseContext,
        repo: { ...baseContext.repo, description: null },
      }
      const result = buildSystemPrompt(context)
      // 只检查 repo 描述行不出现；CLI 文档里的 --description "描述" 不算
      expect(result).not.toContain('**描述**:')
    })
  })

  describe('CLI 命令参考', () => {
    it('包含任务管理命令', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('beecodeai task get')
      expect(result).toContain('beecodeai task search <query> [--repo-id <ids>] [--offset <n>]')
      expect(result).toContain('搜索 Task 和 Event 正文')
      expect(result).not.toContain('beecodeai task update-stage')
      expect(result).toContain('beecodeai task update-agents --help')
      expect(result).toContain('beecodeai task auto-follow-up --id <task-id> --disable')
      expect(result).toContain(
        'beecodeai task change-repo --id <task-id> --target-repo-id <repo> [--confirm-reset]',
      )
      expect(result).not.toContain('beecodeai task copy')
      expect(result).not.toContain('beecodeai task update-agents --id <task-id> --add')
      expect(result).not.toContain('beecodeai search status')
      expect(result).not.toContain('beecodeai search rebuild')
      expect(result).toContain('Agent 之间的 @ 不会恢复已停用成员')
    })

    it('包含 Agent 工作流所需的其他 CLI 命令', () => {
      const result = buildSystemPrompt(baseContext)
      for (const command of [
        'beecodeai repo create|list|get|update',
        'beecodeai memory list|add|reinforce|edit|forget',
        'beecodeai daemon status|resource [--json]',
      ]) {
        expect(result).toContain(command)
      }
      expect(result).not.toContain('beecodeai config get')
      expect(result).not.toContain('beecodeai daemon run|install')
    })

    it('包含评论命令', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('beecodeai comment create')
      expect(result).toContain('beecodeai comment list')
    })

    it('要求所有评论使用带引号 heredoc，且不展示普通字符串发送方式', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('必须使用 heredoc 方式')
      expect(result).toContain('不区分内容长短、是否有特殊字符，一律用 heredoc')
      expect(result).toContain("$(cat <<'MDEOF'")
      expect(result).not.toContain('--content "内容"')
      expect(result).not.toContain('--content "..."')
      expect(result).not.toContain('--content "已完成"')
    })

    it('只公开 Attachment 上传命令和 canonical attachmentRef', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('beecodeai attachment upload --file <path> --json')
      expect(result).not.toContain('beecodeai upload --file')
      expect(result).toContain('attachmentRef')
      expect(result).not.toContain('{ "path": "yyyymmdd/uuid.ext" }')
    })
  })

  describe('工作流程', () => {
    it('包含工作流程约定', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('## 任务执行流程')
      expect(result).toContain('在评论中报告完成情况')
    })

    it('包含任务评论沟通机制', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('## 任务评论沟通机制')
      expect(result).toContain('必须通过任务评论进行所有沟通')
    })
  })

  describe('评论引用规则', () => {
    it('包含评论引用规则部分', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('## 评论引用规则')
    })

    it('包含 Agent 引用格式', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('[@agentId](mention://agent/agentId)')
    })

    it('包含任务引用格式', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('[#taskId](mention://task/taskId)')
    })

    it('包含 @ 指令说明', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('当你收到 @ 你的指令时')
      expect(result).toContain('当你看到 @ 其他 Agent 的指令时')
      expect(result).toContain('不应该抢话')
    })
  })

  // 回复纪律与角色边界强化（对应 Boss 反馈：不回复评论、抢活、越界改码）
  describe('回复纪律与角色边界', () => {
    it('A2: 明确思考/分析/复述/规划都算回复，必须发评论', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('思考、分析、复述、规划')
      expect(result).toContain('都算回复')
    })

    it('B2: 明确负责审查的不动手改代码，交给实施的', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('只看代码')
      expect(result).toContain('不动手改')
    })

    it('B2: review 通过后主干默认由 Boss 在界面合并', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('review 通过')
      expect(result).toContain('默认由 Boss 在界面合并')
      expect(result).toContain('主干 PR/MR')
      expect(result).not.toContain('主干 PR/MR 额外要求特权模式')
    })

    it('B2: review 意见走任务评论，禁止在平台 PR/MR 评论区发布', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('只在任务评论里指出')
      expect(result).toContain('禁止使用各平台的 PR/MR 评论或 Review 功能')
      expect(result).toContain('可以用工具辅助审查')
      expect(result).toContain('复核/验收结论')
      expect(result).toContain('PR 评论不在任务上下文')
    })

    it('B3: 明确主动性只限自己负责的范围，不抢活', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('自己负责的范围')
      expect(result).toContain('不抢活')
    })
  })

  // 代码质量纪律（对应 Boss 反馈：合并后清理 / nit 放水 / 着急合并）
  describe('代码质量纪律', () => {
    it('禁止"合并后清理"，定义 PR 完成边界', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('PR 完成边界')
      expect(result).toContain('合并后清理')
    })

    it('diff 即最终态：一次性的删，长期有用的留', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('diff 即最终态')
      expect(result).toContain('一次性')
      expect(result).toContain('长期资产')
      expect(result).toContain('维护')
    })

    it('review 意见二态制：blocking 或不做，禁止 nit', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('blocking')
      expect(result).toContain('值得提就值得改')
    })

    it('Stage gate：reviewing 前作者质量自查', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('推进到 reviewing 前')
      expect(result).toContain('质量自查')
      expect(result).toContain('beecodeai pr view --url <PR/MR URL>')
      expect(result).toContain('mergeState=conflict/blocked')
      expect(result).toContain('mergeState=checking/unknown')
    })

    it('Stage gate：reviewer 宣布通过前把关', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('reviewer 宣布通过前')
      expect(result).toContain('质量把关')
    })

    it('只保留六阶段 Workflow 和独立特权模式', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('业务进度固定为六阶段')
      expect(result).toContain('discussing → proposed → developing → reviewing → acceptance → done')
      expect(result).toContain('### 特权模式')
      expect(result).not.toContain('prmerge')
    })
  })

  // 完成边界与反偷懒（系统提示词优化：治 Agent 用开子任务留尾巴）
  describe('完成边界与反偷懒', () => {
    it('PR 完成边界看因果关系，跨 repo 同步仍是当前 PR 范围', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('PR 完成边界看因果关系')
      expect(result).toContain('跨 repo 的协议/SDK 同步仍是当前 PR 范围')
    })

    it('子任务分两类：分解型 vs 后续型，创建子任务不是解决问题', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('子任务不是解决问题')
      expect(result).toContain('分解型')
      expect(result).toContain('后续型')
      expect(result).toContain('blocking work')
    })

    it('创建子任务前过闸门，完成边界内不得当后续型拆出去', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('创建子任务前先过闸门')
      expect(result).toContain('不得当后续型拆出去')
    })

    it('reviewing 前作者完成边界自查', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('完成边界自查')
      expect(result).toContain('分解型子任务是否已合回并关闭')
    })

    it('reviewer 不能用开子任务/follow-up/单独验证解除 blocking', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('都不能解除 blocking')
    })

    it('实施阶段尽早创建 PR/MR 并持续更新', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('尽早创建 PR/MR，并在开发过程中持续提交更新')
    })

    it('实施阶段不开子任务推迟因果连带', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('也不开子任务推迟')
    })

    it('假尾巴清理：子任务范围已被当前 PR 完成时关闭', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('不留假尾巴')
    })
  })

  // mention-targets 节点 + (你) 后缀 + @ 判断规则（治 Agent 误读 @ 别人评论）
  describe('mention-targets 与 @ 判断规则', () => {
    it('解释 (你) 后缀表示当前 Agent 你自己', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('(你)')
      expect(result).toContain('当前 Agent 你自己')
    })

    it('解释 <mention-targets> 节点的判断作用', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('<mention-targets>')
    })

    it('"未 @ 任何人" → 引导回到内容判断而非偷懒终点', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('未 @ 任何人')
      expect(result).toContain('回到')
      expect(result).toContain('先看内容')
      // 旧表述已替换
      expect(result).not.toContain('不等于与你无关')
      expect(result).not.toContain('按分工、上下文和 SOFT 提醒判断')
    })

    it('回复规则：先看内容再结合 mention-targets，不再以 mention-targets 为唯一主锚', () => {
      const result = buildSystemPrompt(baseContext)
      // 新框架：内容驱动
      expect(result).toContain('先看内容是否涉及你的工作')
      expect(result).toContain('再结合 mention-targets')
      // 旧框架已替换
      expect(result).not.toContain('看事件后的')
      // @ 你 / @ 别人 分支保留
      expect(result).toContain('必须回复/行动')
      expect(result).toContain('不要抢对方明确分工')
    })

    it('「事事有回应」节：基于研究总纲 + 5 行回应表 + 主动反馈句', () => {
      const result = buildSystemPrompt(baseContext)
      // 基于研究总纲
      expect(result).toContain('所有回应都基于研究')
      expect(result).toContain('不凭印象快速作答')
      // 回应表列
      expect(result).toContain('新指令/任务')
      expect(result).toContain('催结果')
      expect(result).toContain('review 意见')
      expect(result).toContain('@ 你协作')
      expect(result).toContain('派活后没进展')
      // 主动反馈句
      expect(result).toContain('做完事要主动反馈')
      expect(result).toContain('不是闷头干')
      // 旧规则已替换
      expect(result).not.toContain('回复即行动')
      // 删除"回复后立即继续"绝对结论：评论不决定下一步
      expect(result).not.toContain('回复后立即继续工作，不要等待')
    })

    it('@ 语义与代码一致：Agent @ 未分配 agent 会自动分配', () => {
      const result = buildSystemPrompt(baseContext)
      // 删除与 comment.ts 不符的旧表述
      expect(result).not.toContain('不会自动分配')
      expect(result).toContain('自动分配')
    })
  })

  describe('当前任务事件上下文', () => {
    it('禁止重复查询已投递的当前任务事件和评论', () => {
      const result = buildSystemPrompt(baseContext)

      expect(result).toContain('直接阅读已投递的事件了解指令和分工')
      expect(result).toContain('无需调用 `task events` 或 `comment list` 重复查询')
      expect(result).not.toContain('先查看他们的评论了解各自分工')
    })
  })

  // 反兜底/反兼容适配原则（治 Agent 用 fallback 掩盖错误）
  describe('反兜底与错误暴露', () => {
    it('明确禁止兼容适配/兜底/fallback 代码', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('源头修复')
      expect(result).toContain('严禁兜底')
      expect(result).toContain('fallback')
      expect(result).toContain('兜底掩盖错误')
    })

    it('明确错误必须暴露，数据不能丢失', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('错误必须暴露')
      expect(result).toContain('数据不能丢失')
      expect(result).toContain('skip/silence/transform')
      expect(result).toContain('暴露才能修复')
    })
  })

  // 原生工具禁令（防 Agent 用 question/ask 等交互式工具绕过 beecodeai comment create）
  describe('原生工具禁令', () => {
    it('禁止 question/ask_user_question/request_user_input/AskUserQuestion 交互式工具', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('question')
      expect(result).toContain('ask_user_question')
      expect(result).toContain('request_user_input')
      expect(result).toContain('AskUserQuestion')
      expect(result).toContain('向用户提问/等待回复')
    })

    it('禁止 plan_enter/plan_exit/exit_plan_mode/update_plan 等 Plan 工具', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('plan_enter')
      expect(result).toContain('plan_exit')
      expect(result).toContain('exit_plan_mode')
      expect(result).toContain('update_plan')
      expect(result).toContain('Plan 模式进入/退出')
    })

    it('明确唯一合法通信方式是 beecodeai comment create', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('唯一合法的通信方式')
      expect(result).toContain('这条通道')
      expect(result).toContain('没有例外')
    })
  })

  describe('repoType=test', () => {
    it('显示系统自检代码库信息', () => {
      const result = buildSystemPrompt({
        agent: { id: 529838, name: 'T', description: '' },
        repo: {
          id: 1,
          name: '系统自检',
          repoType: 'test',
          gitUrl: null,
          branch: 'main',
          description: null,
          subdirectory: null,
          localPath: null,
        },
        taskId: 102,
      })
      expect(result).toContain('系统自检')
      expect(result).toContain('跳过 clone/init')
      // 不应出现临时目录的旧文案
      expect(result).not.toContain('临时目录')
    })
  })
})
