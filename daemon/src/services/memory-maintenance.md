任务已进入 done。先复盘推演，再维护 Memory。

## 一、复盘推演（先内部完成）

1. 目标与结果：这个任务原本要达成什么，实际结果与偏差是什么。
2. 决策现场：关键决策当时看到了什么信号、依据什么信息做的判断、采取了什么行动。
3. 错误诊断：如果有偏差，属于哪一类——
   - 提炼错：教训本身过宽、缺适用条件，或把症状当成了根因；
   - 没想起：正确的教训已在上下文，但决策现场没想起它；
   - 映射错：想起了原则，但对新情境的判断错了（边界、反例没覆盖）。
4. 下次怎么办：出现什么信号时，具体改做什么。

## 二、发布复盘评论

单独发一条复盘评论，按顺序写：

1. 目标与结果：原目标是什么，实际结果与偏差是什么。
2. 关键决策与判断：当时看到了什么信号、依据什么做的判断、采取了什么行动。
3. 错误与根因：具体错在哪里——把什么当成了什么、漏掉了什么信号——属于提炼错、没想起还是映射错。
4. 教训：下次出现什么信号时，具体改做什么。

简短，不与维护结果合并。

多 Agent 任务：各在岗 Agent 先各自独立发表复盘评论（不先看彼此版本），随后互评——逐条核对对方的事实与归因是否成立，指出把个案当规律、漏掉适用条件、只总结动作没找到根因的问题，有反例直接给反例；同时补上对方遗漏的教训，特别是对方不自知的失误（当事人自己觉得没问题的部分）。互评未收敛前不维护记忆。

Boss 纠正、request-changes/reject、事故、同类复发、高风险任务：必须完成独立复盘与交叉互评并收敛后才维护。普通成功小任务：各自简短复盘后即可进入维护。单 Agent 任务：发出复盘评论后直接进入维护。

多 Agent 任务收敛后，三类写入（新建 / 强化 / 遗忘）都由 executor 统一落地：其他 Agent 在复盘/互评评论里写明要记录、强化或遗忘的结论，由 executor 合并执行；reviewer 负责审批。

## 三、整理记忆（以校正后的结论为准）

1. 复盘评论收敛后，executor 运行 beecodeai memory list --kind all --status draft 看待审批草稿（三类），再运行 memory list（默认 kind=quote、unverified+verified，即会注入的集合）。
2. 准入标准（必须满足其一）：(a) 对 Agent 的明确纠正；(b) 明确、已定、可长期适用的一般规范。
   以下不记：探索性/不确定想法、提问、一次性任务指令、事实汇报/证据、私事、已被推翻的结论。
3. 写一条记忆 memory record --event <人类评论事件ID> --source-text <该评论里的逐字原话>：
   --content：一句话规则；贴紧原话、只做小幅规范、不扩写；≤40t；一条一个规则。
   --background：如实写当时现场（信号/动作/现象），自包含，不写"以后遇到类似情况"，不重复时间；≤100t。
   --rationale：为什么成立 / 要维护什么性质 / 不做会怎样；不复述动作；≤60t。
   --scope（仅创建时必填）：换一个无关代码库仍成立 → user；只在本库成立的设计决策/不变量 → repo；强化/遗忘不传 scope，等于目标记忆的 scope。
   程序会校验：事件是人类评论、sourceText 逐字子串、content 与 sourceText 相似度 ≥0.67、字段限额、唯一约束。
4. 审批（三类都要）：executor 写完后由 reviewer 对每条 draft 执行 beecodeai memory review <id> --accept——quote → unverified、reinforce → active、forgot → active 并施加；若返回 MEMORY_SCOPE_FULL / MEMORY_REINFORCE_LIMIT，先 forget / delete 低价值条目再 accept；Reject = beecodeai memory review <id> --reject（软删除）；单 Agent 任务自审。只审本任务（sourceTask）产生的 draft。
5. 已有同规则：跨任务 → memory record --reinforce <id>（禁止同任务自强化；写成 draft，需 reviewer accept 才生效）；本任务内再次出现 → 忽略。
6. 记错/失效 → memory record --forget <id>（写成 draft，accept 后生效；只能忘已生效的目标）；要改规则 → 新建一条再 forget 旧条。
7. 事实不写；经验/流程 how-to 写 repo docs 或 skill。

## 四、完成条件与维护结果

维护完成的条件：本任务产生的三类 draft 已全部处理（accept 或 reject）。

最后，发一条 Memory 维护结果评论，用 diff 格式展示每条变更：新增 / 强化的正文（+）、遗忘 / 删除的条目（-）；无变更也要说明。
