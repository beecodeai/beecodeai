/**
 * MarkdownContent — shared, stateless Markdown rendering core.
 *
 * Parsing, element rendering, Mermaid dispatch and URL filtering live here so
 * task comments, chat messages and Markdown attachments cannot drift apart.
 */

import { GitPullRequest, Loader2 } from 'lucide-react'
import { createContext, isValidElement, memo, useContext, useEffect, useRef, useState } from 'react'
import ReactMarkdown, { type ExtraProps } from 'react-markdown'
import rehypeKatex from 'rehype-katex'
import rehypeRaw from 'rehype-raw'
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize'
import remarkBreaks from 'remark-breaks'
import remarkCjkFriendly from 'remark-cjk-friendly/parseOnly'
import remarkCjkFriendlyGfmStrikethrough from 'remark-cjk-friendly-gfm-strikethrough/parseOnly'
import remarkMath from 'remark-math'
import {
  type ActionSheetTarget,
  fileActionSheetActions,
  useActionSheetStore,
} from '@/components/attachment-preview/action-sheet-store'
import type { AttachmentPreviewRequestHandler } from '@/components/attachment-preview/types'
import type { PullRequestLink } from '@/lib/schemas/task-events'
import { resolveLang } from '@/lib/shiki'
import { cn } from '@/lib/utils'
import type { ProjectedPullRequestLink } from '@/services/pull-request-projection'
import {
  buildFileResourceUrl,
  extractStoredFilename,
  getFileResourceUrl,
  isFileResourceUrl,
  withExtensionFallback,
} from '@/utils/file-resource-url'
import { linkActionTarget, openLinkContextMenu } from '@/utils/link-context-menu'
import { openFileRef } from '@/utils/open-file-ref'
import { needsDownload } from '@/utils/open-link'
import { CodeBlock } from './code-block'
import { DiffBlock } from './diff-block'
import { InlineCode } from './inline-code'
import { transformMarkdownUrl } from './markdown-url'
import { MermaidBlock } from './mermaid-block'
import { remarkGfmWithoutAutolinks } from './remark-gfm-without-autolinks'
import { MARKDOWN_RAW_HTML_TAGS, remarkHtmlTagPolicy } from './remark-html-tag-policy'
import { remarkRawSvgToCode } from './remark-raw-svg-to-code'
import { SvgBlock } from './svg-block'

export type MentionInfo =
  | { type: 'agent' | 'user' | 'task' | 'credential' | 'repo' | 'team' | 'memory'; id: string }
  | { type: 'taskevent'; taskId: number; eventId: number }

/** mention://taskevent/<taskId>/<eventId>：两段都必须是正整数，否则按未知 mention 处理。 */
function parseTaskEventMention(
  id: string,
): { type: 'taskevent'; taskId: number; eventId: number } | null {
  const segments = id.split('/')
  if (segments.length !== 2) return null
  const taskSegment = segments[0]
  const eventSegment = segments[1]
  if (taskSegment === undefined || eventSegment === undefined) return null
  if (!/^[1-9]\d*$/.test(taskSegment) || !/^[1-9]\d*$/.test(eventSegment)) return null
  return { type: 'taskevent', taskId: Number(taskSegment), eventId: Number(eventSegment) }
}

interface MarkdownContentProps {
  content: string
  className?: string
  variant?: 'compact' | 'document'
  enableMermaid?: boolean
  enableImagePreview?: boolean
  onMentionClick?: (mention: MentionInfo) => void
  onPreviewRequest?: AttachmentPreviewRequestHandler
  pullRequestLinks?: ProjectedPullRequestLink[]
  onPullRequestClick?: (link: PullRequestLink) => void
  fileAccessPaths?: Record<string, string>
  imagePreviewKeyPrefix?: string
  /** 轻量只读：所有链接点击只弹「复制链接」Sheet，mermaid/svg 按普通代码块。 */
  readonly?: boolean
  /**
   * 文件链接动作。'preview'（默认，任务详情）：按 fileActionKind 分流，可 App 内预览 / 专用查看器；
   * 'download'（会话详情）：一切按文件处理，只下载 / 打开，不加播放器或专用查看器。
   */
  fileAttachmentMode?: 'preview' | 'download'
  /** 是否把 svg 代码块渲染为内联 SVG；只读模式关闭。 */
  enableSvg?: boolean
}

// 虚拟行重挂时按原图尺寸占位。只记尺寸，不复用可能失效的签名地址。
export const ImageSizeContext = createContext<Map<
  string,
  { width: number; height: number }
> | null>(null)

const IMAGE_MAX_HEIGHT = 200

function MarkdownImage({
  src,
  fileRef,
  alt,
  className,
  unavailableOnError,
  filename,
  fileAccessPaths,
  onResolvedClick,
}: {
  src?: string
  /** 原始文件引用：签名链接失效时用它重新签发，而不是复用可能过期的映射。 */
  fileRef?: string
  alt?: string
  className: string
  unavailableOnError: boolean
  filename?: string
  fileAccessPaths?: Record<string, string>
  onResolvedClick?: (url: string) => void
}) {
  const sizes = useContext(ImageSizeContext)
  const size = fileRef ? sizes?.get(fileRef) : undefined
  const [unavailable, setUnavailable] = useState(false)
  // 同一次挂载只重签一次；失败才落到“无法预览”。
  const retried = useRef(false)
  const generation = useRef(0)
  const [resolvedSrc, setResolvedSrc] = useState(() => {
    if (!src || !isFileResourceUrl(src)) return src
    const mapped = buildFileResourceUrl(src, { filename }, fileAccessPaths)
    return isFileResourceUrl(mapped) ? undefined : mapped
  })

  useEffect(() => {
    generation.current += 1
    retried.current = false
    setUnavailable(false)
    if (!src || !isFileResourceUrl(src)) {
      setResolvedSrc(src)
      return
    }
    const mapped = buildFileResourceUrl(src, { filename }, fileAccessPaths)
    if (!isFileResourceUrl(mapped)) {
      setResolvedSrc(mapped)
      return
    }
    let active = true
    setResolvedSrc(undefined)
    void getFileResourceUrl(src, { filename }, fileAccessPaths).then(
      (url) => {
        if (active) setResolvedSrc(url)
      },
      () => {
        if (active) setUnavailable(true)
      },
    )
    return () => {
      active = false
    }
  }, [fileAccessPaths, filename, src])

  if (unavailable) {
    // 保留点击入口：附件图片只能从这里进入预览与下载；可点时用既有可点内联样式，让用户看得出能点。
    if (!onResolvedClick || !resolvedSrc) {
      return <span className="text-sm text-muted-foreground">无法预览此图片</span>
    }
    return (
      <button
        type="button"
        className="not-prose cursor-pointer border-0 bg-transparent p-0 text-sm text-primary underline hover:opacity-80 active:opacity-75"
        onClick={() => onResolvedClick(resolvedSrc)}
      >
        无法预览此图片
      </button>
    )
  }
  // 投影里的签名链接可能已过期：丢弃旧映射，重新签发一次再试。
  const handleError = () => {
    if (!unavailableOnError) return
    if (!fileRef || retried.current) {
      setUnavailable(true)
      return
    }
    retried.current = true
    const current = generation.current
    setResolvedSrc(undefined)
    void getFileResourceUrl(fileRef, { filename }).then(
      (url) => {
        if (generation.current !== current) return
        if (url) setResolvedSrc(url)
        else setUnavailable(true)
      },
      () => {
        if (generation.current === current) setUnavailable(true)
      },
    )
  }

  if (!resolvedSrc && !size)
    return <span className="text-sm text-muted-foreground">文件加载中…</span>
  const image = (
    <img
      src={resolvedSrc}
      onLoad={
        fileRef && sizes
          ? (event) => {
              const { naturalWidth: width, naturalHeight: height } = event.currentTarget
              if (width && height) sizes.set(fileRef, { width, height })
            }
          : undefined
      }
      alt={resolvedSrc ? alt : '文件加载中…'}
      className={className}
      // 高度受限时宽度也要等比收缩。窄屏再由 max-w-full 和 h-auto 一起缩放。
      style={{
        maxHeight: IMAGE_MAX_HEIGHT,
        width: size && size.width * Math.min(1, IMAGE_MAX_HEIGHT / size.height),
        aspectRatio: size && `auto ${size.width} / ${size.height}`,
      }}
      onError={unavailableOnError ? handleError : undefined}
    />
  )
  if (!onResolvedClick || !resolvedSrc) return image
  return (
    <button
      type="button"
      className="not-prose p-0 border-0 bg-transparent"
      onClick={() => onResolvedClick(resolvedSrc)}
    >
      {image}
    </button>
  )
}

function markdownLinkText(node: React.ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(markdownLinkText).join('')
  if (isValidElement<{ children?: React.ReactNode }>(node)) {
    return markdownLinkText(node.props.children)
  }
  return ''
}

/** 链接 Sheet 标题用的锚文本；空白或只有图标时返回 undefined。 */
function markdownLinkLabel(node: React.ReactNode): string | undefined {
  const label = markdownLinkText(node).replace(/\s+/g, ' ').trim()
  return label.length > 0 ? label : undefined
}

export { transformMarkdownUrl } from './markdown-url'

/**
 * 正文 raw HTML 的产品契约（v10）：只认 MARKDOWN_RAW_HTML_TAGS 里的 21 个标签，
 * 非 void 必须配对，br/hr 单个生效，img 必须有允许协议的 src；其余一律文字。
 * 这里只负责安全过滤；哪些标签允许渲染由 remarkHtmlTagPolicy 判断。
 *
 * 默认 schema 与 GitHub 风格同源；mark/u/small 不在默认 tagNames 里，需要补。
 * strip 置空：不删 script/style 内容，插件已把它们转成文字；注释/doctype 显式隐藏。
 * 应用自身的 mention://（含附件、workfile）、attachment:// 与 tel: 不在默认协议
 * 白名单里，必须补进来；与 markdown-url 的 transformMarkdownUrl 保持一致。
 */
export const markdownSanitizeSchema = {
  ...defaultSchema,
  tagNames: [...new Set([...(defaultSchema.tagNames ?? []), ...MARKDOWN_RAW_HTML_TAGS])],
  strip: [],
  allowComments: false,
  allowDoctypes: false,
  protocols: {
    ...defaultSchema.protocols,
    href: [...(defaultSchema.protocols?.href ?? []), 'mention', 'attachment', 'tel'],
    src: [...(defaultSchema.protocols?.src ?? []), 'mention', 'attachment'],
  },
}

interface MarkdownRenderContext {
  readonly readonly: boolean
  readonly enableMermaid: boolean
  readonly enableSvg: boolean
  readonly enableImagePreview: boolean
  readonly onMentionClick?: (mention: MentionInfo) => void
  readonly onPreviewRequest?: AttachmentPreviewRequestHandler
  readonly pullRequestLinks: ProjectedPullRequestLink[]
  readonly onPullRequestClick?: (link: PullRequestLink) => void
  readonly fileAccessPaths?: Record<string, string>
  readonly imagePreviewKeyPrefix?: string
  readonly fileAttachmentMode: 'preview' | 'download'
  readonly requestActionSheet: (target: ActionSheetTarget, anchor?: HTMLElement | null) => void
}

/**
 * 创建 markdown 元素组件映射。
 *
 * 必须在组件生命周期内只创建一次：React 按函数引用判断元素类型，每次渲染新建
 * 这套映射会让 table/a/img/code 等节点被当成新组件整体卸载重挂。重挂发生在同一
 * 次提交的删除阶段，焦点丢失会强制布局，滚动容器被临时缩短后 scrollTop 被夹紧；
 * 滚动锚点节点同时被删，异步内容变高时浏览器无法用滚动锚定补偿，阅读位置就会跳。
 * 会变化的入参统一从 read() 读取，保证组件身份稳定的同时不拿到过期值。
 */
function createMarkdownComponents(read: () => MarkdownRenderContext) {
  return {
    code(props: React.HTMLAttributes<HTMLElement> & ExtraProps) {
      const { readonly, enableMermaid, enableSvg, onPreviewRequest } = read()
      const { children, className: codeClassName, ...rest } = props
      const match = /language-([\w-]+)/.exec(codeClassName || '')
      const lang = match?.[1] || ''
      const rawCode = String(children || '').replace(/\n$/, '')
      const isBlock = /language-/.test(codeClassName || '') || String(children).includes('\n')

      if (isBlock) {
        if (resolveLang(lang) === 'diff') {
          return <DiffBlock source={rawCode} />
        }
        if (!readonly && enableMermaid && lang.toLowerCase() === 'mermaid') {
          const prefix = read().imagePreviewKeyPrefix
          const offset = props.node?.position?.start?.offset
          const cacheKey = prefix && offset !== undefined ? `${prefix}:${offset}` : undefined
          return (
            <MermaidBlock
              cacheKey={cacheKey}
              definition={rawCode}
              onPreviewRequest={onPreviewRequest}
            />
          )
        }
        if (!readonly && enableSvg && lang.toLowerCase() === 'svg') {
          return <SvgBlock source={rawCode} onPreviewRequest={onPreviewRequest} />
        }
        return (
          <CodeBlock className={codeClassName} {...rest}>
            {children}
          </CodeBlock>
        )
      }
      return <InlineCode {...rest}>{children}</InlineCode>
    },
    pre(props: React.HTMLAttributes<HTMLElement>) {
      return <>{props.children}</>
    },
    a(props: React.HTMLAttributes<HTMLAnchorElement> & { href?: string }) {
      const {
        readonly,
        requestActionSheet,
        onMentionClick,
        fileAttachmentMode,
        onPreviewRequest,
        pullRequestLinks,
        onPullRequestClick,
        fileAccessPaths,
      } = read()
      const { href, ...anchorProps } = props
      if (!href) return <a {...anchorProps}>{props.children}</a>

      // 只读：所有链接点击只弹「复制链接」小 Sheet，不跳转、不预览。
      if (readonly) {
        return (
          <a
            href={href}
            onClick={(event) => {
              event.preventDefault()
              requestActionSheet(
                {
                  kind: 'link',
                  href,
                  label: markdownLinkLabel(props.children),
                  actions: ['copy-link'],
                },
                event.currentTarget,
              )
            }}
            onContextMenu={(event) =>
              openLinkContextMenu(event, {
                kind: 'link',
                href,
                label: markdownLinkLabel(props.children),
                actions: ['copy-link'],
              })
            }
            className="text-primary underline hover:opacity-80 cursor-pointer"
          >
            {props.children}
          </a>
        )
      }

      const mentionMatch = href.match(
        /^mention:\/\/(agent|user|task|credential|repo|team|memory|taskevent)\/(.+)$/i,
      )
      if (mentionMatch) {
        const mentionType = mentionMatch[1].toLowerCase()
        const mention =
          mentionType === 'taskevent'
            ? parseTaskEventMention(decodeURIComponent(mentionMatch[2]))
            : {
                type: mentionType as
                  | 'agent'
                  | 'user'
                  | 'task'
                  | 'credential'
                  | 'repo'
                  | 'team'
                  | 'memory',
                id: decodeURIComponent(mentionMatch[2]),
              }
        if (mention) {
          // 没有打开目标时渲染普通文本（不带主色），避免「看着像链接、点了没反应」。
          if (!onMentionClick) return <span>{props.children}</span>
          return (
            <span
              role="link"
              tabIndex={0}
              onClick={() => onMentionClick(mention)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  onMentionClick(mention)
                }
              }}
              className="text-primary cursor-pointer align-baseline"
            >
              {props.children}
            </span>
          )
        }
      }

      if (isFileResourceUrl(href)) {
        const linkText = markdownLinkText(props.children)
        const filename = withExtensionFallback(linkText, href)
        const typeFilename = extractStoredFilename(href)
        const url = buildFileResourceUrl(href, { filename }, fileAccessPaths)
        // 分流逻辑与输入区里的内联文件条共用一处实现
        const handleClick = (event: React.MouseEvent<HTMLAnchorElement>) => {
          event.preventDefault()
          openFileRef({
            attachmentSrc: href,
            linkText,
            onPreviewRequest,
            preferDownload: fileAttachmentMode === 'download',
            // 桌面操作面板贴着这个文件链接展开。
            anchor: event.currentTarget,
          })
        }
        return (
          <a
            href={url}
            onClick={handleClick}
            onContextMenu={(event) =>
              openLinkContextMenu(event, {
                kind: 'file',
                attachmentSrc: href,
                filename,
                typeFilename,
                actions: fileActionSheetActions(),
              })
            }
            className="text-primary underline hover:opacity-80 cursor-pointer"
          >
            {props.children}
          </a>
        )
      }

      const pullRequest = pullRequestLinks.find((link) => link.href === href)
      if (pullRequest) {
        const platform =
          pullRequest.platform === 'github'
            ? 'GitHub'
            : pullRequest.platform === 'gitlab'
              ? 'GitLab'
              : pullRequest.platform === 'gitee'
                ? 'Gitee'
                : pullRequest.platform === 'gitea'
                  ? 'Gitea'
                  : pullRequest.platform
        return (
          <button
            type="button"
            onClick={() => onPullRequestClick?.(pullRequest)}
            aria-label={`${platform} 变更 ${pullRequest.repositoryPath} ${pullRequest.number}`}
            className="not-prose inline-flex max-w-full items-start gap-1.5 text-left text-sm font-medium text-primary hover:underline active:opacity-75"
          >
            <GitPullRequest className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
              <span className="shrink-0 font-semibold">变更 #{pullRequest.number}</span>
              {pullRequest.merging ? (
                <span className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-primary">
                  <Loader2 className="size-3 animate-spin" aria-hidden="true" />
                  合并中
                </span>
              ) : pullRequest.state ? (
                <PullRequestState state={pullRequest.state} />
              ) : null}
              <span aria-hidden="true">·</span>
              <span className="min-w-0 break-all" title={pullRequest.repositoryPath}>
                {pullRequest.repositoryPath}
              </span>
            </span>
          </button>
        )
      }

      return (
        <a
          href={href}
          onClick={(event) => {
            event.preventDefault()
            // 任务详情页：外链直接进内容区预览（输入栏保持可用），不再弹操作面板。
            // 有宿主（onPreviewRequest 只在任务详情页传入）才成立；桌面 / 网页 / 手机同一行为。
            // 下载类链接不进 iframe：二进制在 WebView 里渲染不了，改为弹下载面板。
            if (onPreviewRequest && /^https?:/i.test(href) && !needsDownload(href)) {
              onPreviewRequest({
                kind: 'url',
                url: href,
                label: markdownLinkLabel(props.children),
              })
              return
            }
            requestActionSheet(
              linkActionTarget(href, markdownLinkLabel(props.children)),
              event.currentTarget,
            )
          }}
          onContextMenu={(event) =>
            openLinkContextMenu(event, linkActionTarget(href, markdownLinkLabel(props.children)))
          }
          className="text-primary underline hover:opacity-80 cursor-pointer"
        >
          {props.children}
        </a>
      )
    },
    table(props: React.HTMLAttributes<HTMLTableElement>) {
      return (
        <div className="not-prose overflow-x-auto my-2 max-w-full">
          <table className="min-w-full border-collapse border border-border text-sm">
            {props.children}
          </table>
        </div>
      )
    },
    th(props: React.HTMLAttributes<HTMLTableCellElement>) {
      return (
        <th className="border border-border px-3 py-1.5 bg-muted/50 text-left font-semibold">
          {props.children}
        </th>
      )
    },
    td(props: React.HTMLAttributes<HTMLTableCellElement>) {
      return <td className="border border-border px-3 py-1.5">{props.children}</td>
    },
    blockquote(props: React.HTMLAttributes<HTMLQuoteElement>) {
      return (
        <blockquote className="border-l-[3px] border-border pl-3 text-muted-foreground my-2">
          {props.children}
        </blockquote>
      )
    },
    ul(props: React.HTMLAttributes<HTMLUListElement>) {
      return <ul className="list-disc pl-5 my-1 space-y-0.5">{props.children}</ul>
    },
    ol(props: React.HTMLAttributes<HTMLOListElement>) {
      return <ol className="list-decimal pl-5 my-1 space-y-0.5">{props.children}</ol>
    },
    img(props: React.ImgHTMLAttributes<HTMLImageElement>) {
      const { enableImagePreview, onPreviewRequest, fileAccessPaths, imagePreviewKeyPrefix } =
        read()
      const offset = (
        props as React.ImgHTMLAttributes<HTMLImageElement> & {
          node?: { position?: { start?: { offset?: number } } }
        }
      ).node?.position?.start?.offset
      const filename = isFileResourceUrl(props.src)
        ? withExtensionFallback(props.alt ?? '', props.src)
        : undefined
      const src = isFileResourceUrl(props.src)
        ? buildFileResourceUrl(props.src, { filename }, fileAccessPaths)
        : props.src
      return (
        <MarkdownImage
          src={src}
          fileRef={isFileResourceUrl(props.src) ? props.src : undefined}
          alt={props.alt}
          filename={filename}
          fileAccessPaths={fileAccessPaths}
          className={cn(
            'max-w-full h-auto rounded',
            enableImagePreview &&
              onPreviewRequest &&
              'cursor-pointer hover:opacity-80 transition-opacity',
          )}
          unavailableOnError={isFileResourceUrl(props.src)}
          onResolvedClick={
            enableImagePreview && onPreviewRequest
              ? (resolvedUrl) =>
                  onPreviewRequest({
                    kind: 'image',
                    url: resolvedUrl,
                    attachmentSrc: isFileResourceUrl(props.src) ? props.src : undefined,
                    filename: filename || undefined,
                    alt: props.alt ?? undefined,
                    galleryKey:
                      imagePreviewKeyPrefix && offset !== undefined
                        ? `${imagePreviewKeyPrefix}:${offset}`
                        : undefined,
                  })
              : undefined
          }
        />
      )
    },
  }
}

export const MarkdownContent = memo(function MarkdownContent({
  content,
  className,
  variant = 'compact',
  enableMermaid = true,
  enableImagePreview = false,
  onMentionClick,
  onPreviewRequest,
  pullRequestLinks = [],
  onPullRequestClick,
  fileAccessPaths,
  imagePreviewKeyPrefix,
  readonly = false,
  fileAttachmentMode = 'preview',
  enableSvg = true,
}: MarkdownContentProps) {
  const requestActionSheet = useActionSheetStore((state) => state.request)

  // 组件映射只创建一次（见 createMarkdownComponents 的说明）；props 通过 ref 提供最新值。
  const renderContext: MarkdownRenderContext = {
    readonly,
    enableMermaid,
    enableSvg,
    enableImagePreview,
    onMentionClick,
    onPreviewRequest,
    pullRequestLinks,
    onPullRequestClick,
    fileAccessPaths,
    imagePreviewKeyPrefix,
    fileAttachmentMode,
    requestActionSheet,
  }
  const renderContextRef = useRef(renderContext)
  renderContextRef.current = renderContext
  const componentsRef = useRef<ReturnType<typeof createMarkdownComponents> | null>(null)
  if (componentsRef.current === null) {
    componentsRef.current = createMarkdownComponents(() => renderContextRef.current)
  }
  const components = componentsRef.current

  return (
    <div
      className={cn(
        'markdown-body prose max-w-none min-w-0 overflow-hidden prose-headings:font-semibold',
        variant === 'document'
          ? 'markdown-body-document prose-lg prose-h1:text-3xl prose-h2:text-2xl prose-h3:text-xl prose-h4:text-lg'
          : 'prose-base prose-h1:text-2xl prose-h2:text-xl prose-h3:text-lg prose-h4:text-base',
        className,
      )}
    >
      <ReactMarkdown
        remarkPlugins={[
          remarkGfmWithoutAutolinks,
          remarkCjkFriendly,
          // 单个 ~ 不当作删除线：与 remark-gfm-without-autolinks 里
          // gfmStrikethrough({ singleTilde: false }) 保持一致，避免中文文本里的
          // 区间写法（如 0.4~2.7s、中文~文字~中文）被误判为删除线。
          [remarkCjkFriendlyGfmStrikethrough, { singleTilde: false }],
          // 单个 `$` 不解析为行内公式：$HOME、$5 这类字面美元在技术内容里常见，
          // 误触发会把变量/文字吞进 KaTeX。`$$...$$` 公式不受影响。
          [remarkMath, { singleDollarTextMath: false }],
          remarkBreaks,
          remarkRawSvgToCode,
          // raw HTML 的产品白名单/配对判断（sanitize 只负责安全过滤）。
          remarkHtmlTagPolicy,
        ]}
        rehypePlugins={[
          // 顺序敏感：raw 先把 HTML 解析成节点，sanitize 做安全过滤，最后才跑 katex。
          // 若 katex 在 sanitize 之前，KaTeX 生成的 span/style 会被过滤掉，公式消失。
          rehypeRaw,
          [rehypeSanitize, markdownSanitizeSchema],
          [rehypeKatex, { throwOnError: false }],
        ]}
        components={components}
        urlTransform={transformMarkdownUrl}
      >
        {content}
      </ReactMarkdown>
    </div>
  )
})

function PullRequestState({ state }: { state: NonNullable<PullRequestLink['state']> }) {
  if (state === 'merged') {
    return <span className="shrink-0 text-xs font-medium text-violet-600">已合并</span>
  }
  if (state === 'closed') {
    return <span className="shrink-0 text-xs font-medium text-muted-foreground">已关闭</span>
  }
  return <span className="shrink-0 text-xs font-medium text-emerald-600">进行中</span>
}
