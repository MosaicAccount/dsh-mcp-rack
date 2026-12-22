/** MCP 设置区块：已配置的服务列表及其编辑器。 */

import { useCallback, useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { ServerEditor } from './ServerEditor.tsx'
import type { McpServerRow, McpServersStore, McpServersState } from './store.ts'
import {
  summarizeConnection,
  type McpActionState,
  type McpConnectionSummary,
  type McpConnectionView,
  type McpServerDefinition,
  type McpServerSource,
  type McpTransport,
} from './servers.ts'
import type { McpKey } from './locales.ts'
import css from './McpSection.module.css'

/** 每一行服务名称旁的来源标签。 */
const SOURCE_LABEL: Record<McpServerSource, McpKey> = {
  own: 'sourceOwn',
  deployment: 'sourceDeployment',
  file: 'sourceFile',
  legacy: 'sourceLegacy',
}

/**
 * 一行上最近一次手动操作的结果：测试成功/失败、删除成功/失败。
 * @param props - 操作状态与翻译函数。
 * @returns 结果文案；没有结果或仍在进行时返回 null（进行中由按钮自身显示）。
 */
function ActionNote(props: { action: McpActionState | undefined; t: (key: McpKey) => string }): ReactNode {
  const { action, t } = props
  if (action === undefined) return null
  switch (action.phase) {
    case 'unavailable':
      return <span className={css.actionError}>{t('actionsUnavailable')}</span>
    case 'testing':
    case 'deleting':
      return null
    case 'tested': {
      const result = action.result
      if (!result.ok) {
        const stage = result.stage === 'list' ? t('testStageList') : t('testStageConnect')
        return <span className={css.actionError}>{[t('testFailed'), stage, result.message].join(' · ')}</span>
      }
      const parts = [t('testPassed')]
      parts.push(`${result.toolCount} ${t(result.toolCount === 1 ? 'statusTool' : 'statusTools')}`)
      if (result.durationMs !== undefined) parts.push(`${result.durationMs} ms`)
      if (result.serverName !== undefined) {
        parts.push([result.serverName, result.serverVersion].filter(part => part !== undefined).join(' '))
      }
      if (result.truncated) parts.push(t('testTruncated'))
      return <span className={css.actionOk}>{parts.join(' · ')}</span>
    }
    case 'test-failed':
      return <span className={css.actionError}>{[t('testFailed'), action.message].join(' · ')}</span>
    case 'delete-failed':
      return <span className={css.actionError}>{[t('deleteFailed'), action.message].join(' · ')}</span>
    case 'deleted':
      return <span className={css.actionOk}>{action.restart ? t('deletedRestart') : t('deleted')}</span>
  }
}

/**
 * 一行右侧的操作按钮：编辑（仅可编辑条目）、测试、删除。
 * @param props - 行、操作状态与三个回调。
 * @returns 操作按钮组。
 */
function RowActions(props: {
  row: McpServerRow
  action: McpActionState | undefined
  writable: boolean
  actionsAvailable: boolean
  t: (key: McpKey) => string
  onEdit: () => void
  onTest: () => void
  onConfirm: () => void
}): ReactNode {
  const { row, action, writable, actionsAvailable, t, onEdit, onTest, onConfirm } = props
  const busy = action?.phase === 'testing' || action?.phase === 'deleting'
  // 自己的条目走设置表单，不需要动作令牌；测试与只读行走 Host 路由，令牌缺席时禁用。
  const deleteDisabled = busy || (row.editable ? !writable : !actionsAvailable)
  const deleteBlocked = deleteDisabled
    ? busy
      ? t('deleteBlockedBusy')
      : row.editable ? t('readOnly') : t('actionsUnavailable')
    : undefined
  const removeButton = (
    <Button
      variant="outline"
      size="sm"
      className={css.removeButton}
      disabled={deleteDisabled}
      title={deleteBlocked}
      onClick={onConfirm}
    >
      {action?.phase === 'deleting' ? t('deleting') : t('removeServer')}
    </Button>
  )
  return (
    <span className={css.rowActions}>
      {row.editable ? (
        <Button variant="outline" size="sm" disabled={!writable || busy} onClick={onEdit}>
          {t('editServer')}
        </Button>
      ) : null}
      <Button variant="outline" size="sm" disabled={busy || !actionsAvailable} onClick={onTest}>
        {action?.phase === 'testing' ? t('testing') : t('testServer')}
      </Button>
      {deleteDisabled
        ? <span className={css.removeBlocked} title={deleteBlocked}>{removeButton}</span>
        : removeButton}
    </span>
  )
}

/** 状态色调 → 圆点颜色类。 */
const TONE_DOT: Record<McpConnectionSummary['tone'], string> = {
  ok: css.statusOk ?? '',
  warn: css.statusWarn ?? '',
  error: css.statusError ?? '',
  idle: css.statusIdle ?? '',
}

/**
 * 给一行服务渲染连接状态；没有可展示的状态时什么也不渲染。
 * @param props - Host 发布的状态与翻译函数。
 * @returns 状态徽标或 null。
 */
function RowConnection(props: {
  view: McpConnectionView | undefined
  transport: McpTransport
  t: (key: McpKey) => string
}): ReactNode {
  const summary = summarizeConnection(props.view)
  return summary === undefined
    ? null
    : <ConnectionBadge summary={summary} transport={props.transport} t={props.t} />
}

/**
 * 一行连接状态：一个带色圆点、一句状态文案，以及工具数量/重试次数/错误详情。
 *
 * 状态来自 Host 发布的只读投影；这里不推导任何连接状态，只负责展示。
 * @param props - 已翻译文案的摘要与翻译函数。
 * @returns 状态徽标；摘要为空时不渲染（由调用方决定是否调用）。
 */
function ConnectionBadge(props: {
  summary: McpConnectionSummary
  transport: McpTransport
  t: (key: McpKey) => string
}): ReactNode {
  const { summary, transport, t } = props
  // stdio 的 ENOENT 几乎总是命令没装或不在 harness 的 PATH 里；一条提示比裸错误好用。
  const missingCommand = transport === 'stdio' && summary.error?.includes('ENOENT') === true
  const retry = summary.attempt === undefined
    ? undefined
    : `${t('statusRetry')} ${summary.attempt}`
      + (summary.maxAttempts === undefined ? '' : `/${summary.maxAttempts}`)
  return (
    <span className={css.rowStatus}>
      <span className={css.statusChip}>
        <span className={`${css.statusDot} ${TONE_DOT[summary.tone]}`} aria-hidden="true" />
        <span>{t(summary.label)}</span>
        {summary.toolCount === undefined
          ? null
          : (
              <span className={css.statusMeta}>
                {`${summary.toolCount} ${t(summary.toolCount === 1 ? 'statusTool' : 'statusTools')}`}
              </span>
            )}
        {retry === undefined ? null : <span className={css.statusMeta}>{retry}</span>}
      </span>
      {summary.error === undefined ? null : <span className={css.statusDetail}>{summary.error}</span>}
      {missingCommand ? <span className={css.actionNote}>{t('hintCommandMissing')}</span> : null}
    </span>
  )
}

/** {@link McpSection} 在注册侧依赖的东西。 */
export interface McpSectionInjected {
  hooks: {
    /** 已配置的服务，以及最后一次写入的状态。 */
    servers: SnapshotStore<McpServersState>
  }
  /** 服务清单控制器。 */
  controller: McpServersStore
  /** 区块文案。 */
  t: (key: McpKey) => string
}

/** 设置外壳的 owner props，加上本区块的注入面。 */
export type McpSectionProps = PropsRuntime<'settings.section'> & InjectFace<McpSectionInjected>

/**
 * 渲染已配置的 MCP 服务，并让用户添加、编辑、删除它们。所有写入都发往 Host；
 * 本页面自身从不持有这份清单。
 * @param props - 设置外壳的 owner 状态与 MCP 依赖。
 * @returns MCP 设置页面。
 */
export function McpSection(props: McpSectionProps): ReactNode {
  const { controller, useServers, t } = props
  const state = useServers(snapshot => snapshot)
  // 用两个状态而不是一个哨兵值：服务名可以是任意字符串，因此单个"当前编辑哪个条目"
  // 的值没法再表示"正在新增"。
  const [editingName, setEditingName] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [confirming, setConfirming] = useState<string | null>(null)

  useEffect(() => {
    if (state.status === 'loading') controller.load()
  }, [controller, state.status])

  const closeEditor = useCallback((): void => {
    setEditingName(null)
    setAdding(false)
  }, [])

  const save = useCallback(async (
    name: string,
    definition: McpServerDefinition,
    previousName: string | undefined,
  ): Promise<void> => {
    await controller.save(name, definition, previousName)
    // 写入被拒绝时保持编辑器打开、保留已输入的值，让用户就地修改，而不是从一个已经
    // 关闭的表单重新输入。
    if (controller.store.getSnapshot().error === null) closeEditor()
  }, [controller, closeEditor])

  // 自己的条目走设置表单；部署行 / mcp.json / 旧版 servers 层由 Host 改写它所在的配置层。
  const removeRow = useCallback(async (row: McpServerRow): Promise<void> => {
    if (row.source === 'own') await controller.remove(row.name)
    else await controller.removeRemote(row.name)
    setConfirming(null)
  }, [controller])

  return (
    <section className={css.section} aria-label={t('title')}>
      <h2 className={css.title}>{t('title')}</h2>
      <p className={css.intro}>{t('intro')}</p>
      {state.status === 'unavailable' ? <p className={css.notice} role="alert">{t('loadFailed')}</p> : null}
      {state.status === 'ready' && !state.writable
        ? <p className={css.notice}>{t('readOnly')}</p>
        : null}
      {state.status === 'ready' && !state.actionsAvailable
        ? <p className={css.notice}>{t('actionsUnavailable')}</p>
        : null}
      {state.error === null ? null : <p className={css.error} role="alert">{t(state.error)}</p>}

      {state.status !== 'ready' || (state.rows.length === 0 && adding)
        ? null
        : state.rows.length === 0
        ? <p className={css.empty}>{t('empty')}</p>
        : (
            <ul className={css.rows}>
              {state.rows.map(row => (
                <li key={row.name} className={css.rowCard}>
                  <div className={css.rowHead}>
                    <span className={css.rowIdentity}>
                      <span className={css.rowName}>{row.name}</span>
                      <span className={css.rowTag}>
                        {row.transport === 'stdio' ? t('transportStdio') : t('transportStreamableHttp')}
                      </span>
                      <span className={css.rowTag}>{t(SOURCE_LABEL[row.source])}</span>
                      {row.enabled ? null : <span className={css.rowTag}>{t('disabled')}</span>}
                    </span>
                    <RowActions
                      row={row}
                      action={state.actions[row.name]}
                      writable={state.writable}
                      actionsAvailable={state.actionsAvailable}
                      t={t}
                      onEdit={() => { setEditingName(row.name) }}
                      onTest={() => { void controller.test(row.name) }}
                      onConfirm={() => { setConfirming(row.name) }}
                    />
                  </div>
                  <span className={css.rowTarget}>{row.target}</span>
                  <RowConnection view={row.connection} transport={row.transport} t={t} />
                  <ActionNote action={state.actions[row.name]} t={t} />

                  {confirming !== row.name ? null : (
                    <div className={css.confirm}>
                      <span className={css.confirmText}>{t('removeTitle')}</span>
                      <span className={css.hint}>
                        {row.source === 'own' ? t('removeDescription') : t('removeRemoteDescription')}
                      </span>
                      <div className={css.editorActions}>
                        <Button variant="outline" size="sm" onClick={() => { setConfirming(null) }}>
                          {t('cancel')}
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          className={css.dangerButton}
                          disabled={state.saving || state.actions[row.name]?.phase === 'deleting'}
                          title={
                            state.saving ? t('saving')
                              : state.actions[row.name]?.phase === 'deleting' ? t('deleting')
                                : undefined
                          }
                          onClick={() => { void removeRow(row) }}
                        >
                          {state.actions[row.name]?.phase === 'deleting' ? t('deleting') : t('removeConfirm')}
                        </Button>
                      </div>
                    </div>
                  )}

                  {!row.editable || editingName !== row.name ? null : (
                    <ServerEditor
                      key={`edit:${row.name}`}
                      originalName={row.name}
                      originalDefinition={row.definition}
                      takenNames={state.rows.map(candidate => candidate.name)}
                      t={t}
                      disabled={!state.writable || state.saving}
                      onSave={save}
                      onCancel={closeEditor}
                    />
                  )}
                </li>
              ))}
            </ul>
          )}

      {state.status !== 'ready' || !state.writable ? null : (
        <div className={css.addBlock}>
          {adding ? null : (
            <Button variant="outline" className={css.addButton} onClick={() => { setAdding(true) }}>
              {t('addServer')}
            </Button>
          )}
          {!adding ? null : (
            <ServerEditor
              key="edit:new"
              originalName={undefined}
              originalDefinition={undefined}
              takenNames={state.rows.map(candidate => candidate.name)}
              t={t}
              disabled={state.saving}
              onSave={save}
              onCancel={closeEditor}
            />
          )}
        </div>
      )}
    </section>
  )
}
