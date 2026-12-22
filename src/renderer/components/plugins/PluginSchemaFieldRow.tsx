import { FolderOpen, RotateCcw } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { isValidPluginSettingKey } from '@cherrystudio/plugin-sdk'
import type { SettingsFieldSchema } from '@cherrystudio/plugin-sdk/ui'
import {
  Button,
  Input,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  Tooltip
} from '@cherrystudio/ui'
import {
  settingsControlClasses,
  settingsFlatDividerClassName,
  settingsFlatGroupClassName,
  settingsSelectContentClassName
} from '@renderer/components/settingsLayoutStyles'
import {
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingTitle
} from '@renderer/components/SettingsPrimitives'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { clearPluginUiPersistCache, usePluginNamespaceTranslation } from '@renderer/services/plugins/uiPluginRegistry'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'
import type { OutputFor } from '@shared/ipc/types'
import { AbsoluteFilePathSchema } from '@shared/types/file'

export interface PluginSchemaFieldRowProps {
  readonly pluginId: string
  readonly field: SettingsFieldSchema
  readonly value: unknown
  readonly generation: number
  readonly disabled?: boolean
  readonly controlClassName?: string
  readonly onEdit: (key: string, generation: number, editing: boolean) => void
  readonly onChange: (nextValue: unknown) => void
}

export function PluginSchemaFieldRow({
  pluginId,
  field,
  value,
  generation,
  disabled,
  controlClassName = settingsControlClasses.field,
  onEdit,
  onChange
}: PluginSchemaFieldRowProps) {
  const { t } = usePluginNamespaceTranslation(pluginId)
  const { t: tApp } = useTranslation()
  const resolvedValue = value !== undefined ? value : field.defaultValue
  const stringValue = typeof resolvedValue === 'string' ? resolvedValue : ''
  const textValue =
    field.type === 'number' ? (typeof resolvedValue === 'number' ? String(resolvedValue) : '') : stringValue
  const [draft, setDraft] = useState(textValue)
  const pendingTimerRef = useRef<number | null>(null)
  useLayoutEffect(() => {
    setDraft(textValue)
  }, [textValue, generation])

  useLayoutEffect(
    () => () => {
      if (pendingTimerRef.current !== null) {
        window.clearTimeout(pendingTimerRef.current)
        pendingTimerRef.current = null
        onEdit(field.key, generation, false)
      }
    },
    [field.key, generation, onEdit]
  )

  const commitText = (raw: string) => {
    if (pendingTimerRef.current !== null) {
      window.clearTimeout(pendingTimerRef.current)
      pendingTimerRef.current = null
    }
    onEdit(field.key, generation, false)
    if (field.type === 'number') {
      const trimmed = raw.trim()
      if (!trimmed) return
      const parsed = Number(trimmed)
      if (Number.isFinite(parsed) && parsed !== resolvedValue) onChange(parsed)
    } else if (raw !== stringValue) {
      onChange(raw)
    }
  }

  const scheduleCommitText = (raw: string) => {
    onEdit(field.key, generation, true)
    setDraft(raw)
    if (pendingTimerRef.current !== null) window.clearTimeout(pendingTimerRef.current)
    pendingTimerRef.current = window.setTimeout(() => {
      pendingTimerRef.current = null
      commitText(raw)
    }, 250)
  }

  const handleReset = () => {
    if (pendingTimerRef.current !== null) {
      window.clearTimeout(pendingTimerRef.current)
      pendingTimerRef.current = null
    }
    if (field.type === 'number') {
      setDraft(typeof field.defaultValue === 'number' ? String(field.defaultValue) : '')
    } else if (field.type === 'string') {
      setDraft(typeof field.defaultValue === 'string' ? field.defaultValue : '')
    }
    onEdit(field.key, generation, false)
    onChange(field.defaultValue)
  }

  const handlePickDirectory = async () => {
    try {
      const parsedPath = AbsoluteFilePathSchema.safeParse(draft.trim())
      const selected = await ipcApi.request(
        'file.select_folder',
        parsedPath.success ? { defaultPath: parsedPath.data } : {}
      )
      if (selected) {
        if (pendingTimerRef.current !== null) {
          window.clearTimeout(pendingTimerRef.current)
          pendingTimerRef.current = null
        }
        setDraft(selected)
        onEdit(field.key, generation, false)
        if (selected !== resolvedValue) onChange(selected)
      }
    } catch {
      // Ignore native folder dialog errors or cancellations.
    }
  }

  const isDefault =
    field.type === 'number'
      ? Number(resolvedValue) === Number(field.defaultValue)
      : field.type === 'string'
        ? (typeof resolvedValue === 'string' ? resolvedValue : '') ===
          (typeof field.defaultValue === 'string' ? field.defaultValue : '')
        : resolvedValue === field.defaultValue
  const canReset = field.type !== 'boolean' && !isDefault
  const isMono = field.inputKind === 'code' || field.inputKind === 'path'

  return (
    <SettingRow>
      <div className="min-w-0 flex-1">
        <SettingRowTitle>{t(field.labelKey)}</SettingRowTitle>
        {field.descriptionKey && (
          <p className="mt-0.5 text-xs leading-4 text-muted-foreground">{t(field.descriptionKey)}</p>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {canReset && (
          <Tooltip content={tApp('settings.plugins.resetField')} asChild>
            <Button
              disabled={disabled}
              variant="ghost"
              size="icon-sm"
              className="size-8 text-muted-foreground hover:text-foreground"
              aria-label={tApp('settings.plugins.resetField')}
              onClick={handleReset}>
              <RotateCcw className="size-3.5" />
            </Button>
          </Tooltip>
        )}
        {field.type === 'boolean' && (
          <Switch
            size="sm"
            checked={Boolean(resolvedValue)}
            disabled={disabled}
            onCheckedChange={(checked) => onChange(checked)}
          />
        )}
        {field.type === 'string' && field.inputKind === 'directory' && (
          <InputGroup className={cn('h-8 bg-transparent dark:bg-input/30', controlClassName)}>
            <InputGroupInput
              className="font-mono text-xs"
              placeholder={field.placeholderKey ? t(field.placeholderKey) : undefined}
              value={draft}
              disabled={disabled}
              onChange={(event) => scheduleCommitText(event.target.value)}
              onBlur={() => commitText(draft)}
            />
            <InputGroupAddon align="inline-end">
              <Tooltip content={tApp('settings.plugins.chooseDirectory')} asChild>
                <InputGroupButton
                  size="icon-xs"
                  aria-label={tApp('settings.plugins.chooseDirectory')}
                  disabled={disabled}
                  onClick={() => void handlePickDirectory()}>
                  <FolderOpen className="size-3.5" />
                </InputGroupButton>
              </Tooltip>
            </InputGroupAddon>
          </InputGroup>
        )}
        {field.type === 'string' && field.inputKind !== 'directory' && (
          <Input
            disabled={disabled}
            className={cn('h-8 text-sm', isMono && 'font-mono', controlClassName)}
            placeholder={field.placeholderKey ? t(field.placeholderKey) : undefined}
            value={draft}
            onChange={(event) => scheduleCommitText(event.target.value)}
            onBlur={() => commitText(draft)}
          />
        )}
        {field.type === 'number' && (
          <Input
            disabled={disabled}
            type="number"
            className={cn('h-8 text-right text-sm tabular-nums', settingsControlClasses.compact)}
            value={draft}
            onChange={(event) => scheduleCommitText(event.target.value)}
            onBlur={() => commitText(draft)}
          />
        )}
        {field.type === 'select' && (
          <Select
            disabled={disabled}
            value={typeof resolvedValue === 'string' ? resolvedValue : ''}
            onValueChange={onChange}>
            <SelectTrigger size="sm" className={cn('h-8', controlClassName)}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent className={settingsSelectContentClassName}>
              {(field.options ?? []).map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {t(option.labelKey)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </div>
    </SettingRow>
  )
}

export interface PluginSchemaSettingsSectionProps {
  readonly id?: string
  readonly pluginId: string
  readonly titleKey?: string
  readonly schema: readonly SettingsFieldSchema[]
  readonly disabled?: boolean
  readonly onSettingSaved?: (key: string, value: unknown) => void
  readonly onStorageCleared?: () => void
}

export function PluginSchemaSettingsSection({
  id,
  pluginId,
  titleKey,
  schema,
  disabled,
  onSettingSaved,
  onStorageCleared
}: PluginSchemaSettingsSectionProps) {
  const { t } = usePluginNamespaceTranslation(pluginId)
  const { t: tApp } = useTranslation()
  const [settings, setSettings] = useState<OutputFor<'plugin.settings.get'> | null>(null)
  const currentSettings = useRef(settings)
  const localEdits = useRef({
    drafts: new Set<string>(),
    saves: 0,
    revision: 0,
    keyRevisions: new Map<string, number>(),
    needsReload: false
  })
  const loadRequestIdRef = useRef(0)
  const aliveRef = useRef(true)

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  const applySettings = useCallback((next: OutputFor<'plugin.settings.get'> | null) => {
    if (next?.generation !== currentSettings.current?.generation) {
      localEdits.current = {
        drafts: new Set<string>(),
        saves: 0,
        revision: 0,
        keyRevisions: new Map<string, number>(),
        needsReload: false
      }
    }
    currentSettings.current = next
    setSettings(next)
  }, [])

  const loadSettings = useCallback(async () => {
    const requestId = ++loadRequestIdRef.current
    const edits = localEdits.current
    const { revision } = edits
    const startedDuringEdit = edits.drafts.size > 0 || edits.saves > 0
    try {
      const loaded = await ipcApi.request('plugin.settings.get', { pluginId })
      if (!aliveRef.current || requestId !== loadRequestIdRef.current) return
      const current = currentSettings.current
      if (current && loaded.generation < current.generation) return
      const latestEdits = localEdits.current
      // A read overlapping an edit can return the pre-edit snapshot after the save settles.
      const overlapsEdit =
        edits === latestEdits ? startedDuringEdit || latestEdits.revision !== revision : latestEdits.revision > 0
      if (loaded.generation !== current?.generation || !overlapsEdit) applySettings(loaded)
    } catch {
      if (aliveRef.current && requestId === loadRequestIdRef.current) applySettings(null)
    }
  }, [applySettings, pluginId])

  useIpcOn('plugin.storage_cleared', (event) => {
    if (event.pluginId !== pluginId || event.scope !== 'data') return
    if (currentSettings.current && event.generation <= currentSettings.current.generation) return
    clearPluginUiPersistCache(pluginId, 'data')
    applySettings({ generation: event.generation, values: {} })
    onStorageCleared?.()
    void loadSettings()
  })

  useEffect(() => {
    void loadSettings()
  }, [loadSettings])

  const handleEdit = useCallback((key: string, generation: number, editing: boolean) => {
    if (generation !== currentSettings.current?.generation) return
    const edits = localEdits.current
    if (editing) {
      edits.drafts.add(key)
      edits.revision += 1
    } else {
      edits.drafts.delete(key)
    }
  }, [])

  const handleSettingChange = useCallback(
    async (key: string, nextValue: unknown) => {
      if (disabled || !isValidPluginSettingKey(key)) return
      const snapshot = currentSettings.current
      if (!snapshot) return
      const generation = snapshot.generation
      const prevValues = snapshot.values
      const hasPrevValue = Object.prototype.hasOwnProperty.call(prevValues, key)
      const prevValue = prevValues[key]
      const edits = localEdits.current
      const writeRevision = ++edits.revision
      edits.keyRevisions.set(key, writeRevision)
      edits.saves += 1
      applySettings({ ...snapshot, values: { ...prevValues, [key]: nextValue } })
      let failed = false
      try {
        await ipcApi.request('plugin.settings.set', { pluginId, key, value: nextValue, generation })
        onSettingSaved?.(key, nextValue)
      } catch (error) {
        failed = true
        edits.needsReload = true
        if (
          aliveRef.current &&
          currentSettings.current?.generation === generation &&
          edits.keyRevisions.get(key) === writeRevision &&
          Object.is(currentSettings.current.values[key], nextValue)
        ) {
          const nextValues = { ...currentSettings.current.values }
          if (hasPrevValue) nextValues[key] = prevValue
          else delete nextValues[key]
          applySettings({ ...currentSettings.current, values: nextValues })
        }
        toast.error(error instanceof Error ? error.message : String(error))
      } finally {
        edits.saves = Math.max(0, edits.saves - 1)
        if (edits.saves === 0 && (failed || edits.needsReload) && aliveRef.current) {
          edits.needsReload = false
          void loadSettings()
        }
      }
    },
    [applySettings, disabled, loadSettings, onSettingSaved, pluginId]
  )

  if (schema.length === 0) return null

  const rowDisabled = disabled || !settings
  const generation = settings?.generation ?? 0
  const values = settings?.values ?? {}

  return (
    <SettingGroup id={id} variant="plain" className={cn(settingsFlatGroupClassName, 'scroll-mt-6')}>
      {titleKey && (
        <SettingTitle role="heading" aria-level={2}>
          {t(titleKey)}
        </SettingTitle>
      )}
      <SettingDivider className={settingsFlatDividerClassName} />
      {schema.map((field) => (
        <div key={field.key}>
          <PluginSchemaFieldRow
            pluginId={pluginId}
            field={field}
            value={values[field.key]}
            generation={generation}
            disabled={rowDisabled}
            controlClassName={settingsControlClasses.text}
            onEdit={handleEdit}
            onChange={(nextValue) => void handleSettingChange(field.key, nextValue)}
          />
          <SettingDivider className={settingsFlatDividerClassName} />
        </div>
      ))}
      {!settings && <span className="sr-only">{tApp('common.loading')}</span>}
    </SettingGroup>
  )
}
