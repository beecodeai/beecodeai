/**
 * 「图片标注」入口图标：四角取景框 + 居中铅笔（定稿构图）。
 *
 * 笔和框都是描边（fill=none、stroke=currentColor、线宽 1.9），笔不填充——空心笔是定稿。
 * 笔的渲染包围盒中心是 (13.265, 12.845)，平移 (-1.265, -0.845) 后落在画布中心 (12,12)：
 * 按包围盒算，不靠目测。取景框是四角（不是圆角矩形）。默认 22px，与工具行其它图标视觉齐平。
 */
const PEN_PATH = 'M15.2 8.6 9.4 14.4l-.7 2.9 2.9-.7 5.8-5.8a1.4 1.4 0 0 0-2-2z'

export function ImageAnnotateIcon({ size = 22 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.9}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {/* 四角取景框（定稿是四角，不是圆角矩形），用描边 */}
      <path d="M3 9.5V6a3 3 0 0 1 3-3h3.5" />
      <path d="M14.5 3H18a3 3 0 0 1 3 3v3.5" />
      <path d="M21 14.5V18a3 3 0 0 1-3 3h-3.5" />
      <path d="M9.5 21H6a3 3 0 0 1-3-3v-3.5" />
      {/* 空心笔：继承 svg 的 fill=none + stroke，和框同一线宽 */}
      <g transform="translate(-1.265 -0.845)">
        <path d={PEN_PATH} />
      </g>
    </svg>
  )
}
