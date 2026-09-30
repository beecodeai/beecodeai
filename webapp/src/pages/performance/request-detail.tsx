import type { FC, ReactNode } from 'react'
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui'
import type { PerformanceRecord } from '@/lib/sdk/modules/model-performance'
import {
  COMPRESSION_LABELS,
  ENDPOINT_LABELS,
  formatBytes,
  formatDateTime,
  formatErrorClass,
  formatMs,
  formatTextField,
  formatTokens,
  OUTCOME_LABELS,
  PROXY_LABELS,
  PROXY_SOURCE_LABELS,
} from './format'

const Row: FC<{ label: string; value: string }> = ({ label, value }) => (
  <div className="flex items-start justify-between gap-3 py-1">
    <span className="shrink-0 text-xs text-muted-foreground">{label}</span>
    <span className="min-w-0 break-all text-right text-xs text-foreground">{value}</span>
  </div>
)

const Group: FC<{ title: string; children: ReactNode }> = ({ title, children }) => (
  <section className="rounded-2xl bg-muted/40 px-3 py-2">
    <p className="mb-1 text-[11px] font-semibold text-muted-foreground">{title}</p>
    {children}
  </section>
)

const boolText = (value: boolean | null): string =>
  value === null ? '—' : value ? '流式' : '非流式'

/** 请求详情：完整记录视图，展示全部 36 个 per-record 字段（空值「—」）。 */
export const RequestDetailDrawer: FC<{
  record: PerformanceRecord | null
  onClose: () => void
}> = ({ record, onClose }) => (
  <Drawer
    open={record !== null}
    onOpenChange={(next) => {
      if (!next) onClose()
    }}
  >
    <DrawerContent className="min-h-0">
      <DrawerHeader className="space-y-1 text-left">
        <DrawerTitle>请求详情</DrawerTitle>
        <DrawerDescription className="break-words text-xs">
          {record
            ? `${record.requestedModel ?? '未知模型'} · ${OUTCOME_LABELS[record.outcome]}`
            : ''}
        </DrawerDescription>
      </DrawerHeader>
      {record && (
        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto px-4 pb-6">
          <Group title="标识 / 归因">
            <Row label="id" value={formatTextField(record.id)} />
            <Row label="startedAt" value={formatDateTime(record.startedAt)} />
            <Row label="sessionId" value={formatTextField(record.sessionId)} />
            <Row label="taskId" value={formatTextField(record.taskId)} />
            <Row label="agentId" value={formatTextField(record.agentId)} />
            <Row label="runtimeType" value={formatTextField(record.runtimeType)} />
            <Row label="providerId" value={formatTextField(record.providerId)} />
            <Row label="modelApi" value={formatTextField(record.modelApi)} />
            <Row label="requestedModel" value={formatTextField(record.requestedModel)} />
            <Row label="responseModel" value={formatTextField(record.responseModel)} />
            <Row label="endpointClass" value={ENDPOINT_LABELS[record.endpointClass]} />
          </Group>
          <Group title="阶段耗时">
            <Row label="upstreamHeadersMs" value={formatMs(record.upstreamHeadersMs)} />
            <Row label="firstBodyByteMs" value={formatMs(record.firstBodyByteMs)} />
            <Row label="firstModelEventMs（首字）" value={formatMs(record.firstModelEventMs)} />
            <Row label="generationMs" value={formatMs(record.generationMs)} />
            <Row label="totalMs" value={formatMs(record.totalMs)} />
            <Row label="streamGapMaxMs（最长停顿）" value={formatMs(record.streamGapMaxMs)} />
          </Group>
          <Group title="结果">
            <Row label="outcome" value={OUTCOME_LABELS[record.outcome]} />
            <Row label="httpStatus" value={formatTextField(record.httpStatus)} />
            <Row label="errorClass" value={formatErrorClass(record.errorClass)} />
          </Group>
          <Group title="Token（思考 ⊂ 输出，缓存读 ⊂ 输入）">
            <Row label="inputTokens" value={formatTokens(record.inputTokens)} />
            <Row label="cacheReadTokens" value={formatTokens(record.cacheReadTokens)} />
            <Row label="cacheWriteTokens" value={formatTokens(record.cacheWriteTokens)} />
            <Row label="outputTokens" value={formatTokens(record.outputTokens)} />
            <Row label="reasoningTokens" value={formatTokens(record.reasoningTokens)} />
          </Group>
          <Group title="上下文">
            <Row label="proxyMode" value={PROXY_LABELS[record.proxyMode]} />
            <Row
              label="proxySource"
              value={
                record.proxySource
                  ? (PROXY_SOURCE_LABELS[record.proxySource] ?? record.proxySource)
                  : '—'
              }
            />
            <Row label="isStream" value={boolText(record.isStream)} />
            <Row label="requestPath" value={formatTextField(record.requestPath)} />
            <Row label="upstreamRequestId" value={formatTextField(record.upstreamRequestId)} />
            <Row label="timezone" value={formatTextField(record.timezone)} />
          </Group>
          <Group title="流量（wire bytes，压缩后；头只记长度）">
            <Row label="requestBytes" value={formatBytes(record.requestBytes)} />
            <Row label="responseBytes" value={formatBytes(record.responseBytes)} />
            <Row label="requestHeaderBytes" value={formatBytes(record.requestHeaderBytes)} />
            <Row label="responseHeaderBytes" value={formatBytes(record.responseHeaderBytes)} />
            <Row
              label="responseCompression"
              value={COMPRESSION_LABELS[record.responseCompression] ?? record.responseCompression}
            />
          </Group>
        </div>
      )}
    </DrawerContent>
  </Drawer>
)
