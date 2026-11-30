import { describe, expect, it } from 'vitest'
import { filterShareTargetTasks, splitShareFiles } from '@/lib/share-target'

const tasks = [
  { id: 45313, title: 'APP 的分享内容能力。', repoName: 'beecodeai', teamName: 'beecodeai' },
  { id: 45318, title: '评估上下文装载容量', repoName: 'beecodeai', teamName: 'beecodeai' },
  {
    id: 45286,
    title: '产品的使用场景及效果宣传',
    repoName: 'demo-site',
    teamName: 'beecodeai',
  },
  { id: 9001, title: 'RSS 订阅源发现', repoName: 'feed-lib', teamName: 'feed-lib' },
]

describe('filterShareTargetTasks', () => {
  it('空查询返回全部，保持传入顺序', () => {
    expect(filterShareTargetTasks(tasks, '   ').map((task) => task.id)).toEqual([
      45313, 45318, 45286, 9001,
    ])
  })

  it('按标题子串命中，忽略大小写', () => {
    expect(filterShareTargetTasks(tasks, 'rss').map((task) => task.id)).toEqual([9001])
    expect(filterShareTargetTasks(tasks, '分享').map((task) => task.id)).toEqual([45313])
  })

  it('按代码库名与团队名命中', () => {
    expect(filterShareTargetTasks(tasks, 'demo-site').map((task) => task.id)).toEqual([45286])
    expect(filterShareTargetTasks(tasks, 'feed-lib').map((task) => task.id)).toEqual([9001])
  })

  it('纯数字按编号前缀匹配', () => {
    expect(filterShareTargetTasks(tasks, '4531').map((task) => task.id)).toEqual([45313, 45318])
    expect(filterShareTargetTasks(tasks, '#4528').map((task) => task.id)).toEqual([45286])
  })

  it('多词按 AND：每个词都要命中', () => {
    expect(filterShareTargetTasks(tasks, 'beecodeai 分享').map((task) => task.id)).toEqual([45313])
    expect(filterShareTargetTasks(tasks, 'beecodeai 不存在的词')).toEqual([])
  })
})

describe('splitShareFiles', () => {
  it('按 10 MiB 分成附件与大文件，边界值算附件', () => {
    const limit = 10 * 1024 * 1024
    const { attachments, large } = splitShareFiles(
      [{ size: 1 }, { size: limit }, { size: limit + 1 }],
      limit,
    )
    expect(attachments.map((file) => file.size)).toEqual([1, limit])
    expect(large.map((file) => file.size)).toEqual([limit + 1])
  })
})
