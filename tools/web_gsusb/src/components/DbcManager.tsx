/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import { FileCode2, Upload, X } from "lucide-react"
import { useRef } from "react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { parseDbc, type DbcDatabase } from "@/gsusb/dbc"

interface DbcManagerProps {
  dbc: DbcDatabase | null
  fileName: string
  onLoad: (dbc: DbcDatabase, name: string, text: string) => void
  onClear: () => void
  onError: (msg: string) => void
}

/** DBC import control. The file text is persisted by the app (localStorage). */
export function DbcManager({ dbc, fileName, onLoad, onClear, onError }: DbcManagerProps) {
  const fileRef = useRef<HTMLInputElement>(null)

  const handleFile = async (file: File) => {
    try {
      const text = await file.text()
      const parsed = parseDbc(text)
      onLoad(parsed, file.name, text)
    } catch (e) {
      onError(e instanceof Error ? `DBC parse failed: ${e.message}` : String(e))
    }
    if (fileRef.current) fileRef.current.value = ""
  }

  return (
    <div className="flex items-center gap-2">
      <input
        ref={fileRef}
        type="file"
        accept=".dbc,text/plain"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0]
          if (f) void handleFile(f)
        }}
      />
      {dbc ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <Badge variant="secondary" className="h-8 gap-1.5 border border-border px-2.5 font-normal">
              <FileCode2 className="size-3" />
              <span className="max-w-40 truncate">{fileName || "DBC"}</span>
              <span className="text-muted-foreground">· {dbc.messages.length} msgs</span>
              <button
                type="button"
                onClick={onClear}
                className="ml-0.5 rounded hover:bg-accent"
                aria-label="Unload DBC"
              >
                <X className="size-3" />
              </button>
            </Badge>
          </TooltipTrigger>
          <TooltipContent>
            {dbc.name ? `${dbc.name} · ` : ""}
            {dbc.messages.length} messages, {dbc.messages.reduce((n, m) => n + m.signals.length, 0)} signals. Click × to
            unload.
          </TooltipContent>
        </Tooltip>
      ) : (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button variant="outline" size="sm" className="gap-1.5" onClick={() => fileRef.current?.click()}>
              <Upload className="size-3.5" />
              Import DBC
            </Button>
          </TooltipTrigger>
          <TooltipContent>Map CAN IDs to message names and decode signals to physical values</TooltipContent>
        </Tooltip>
      )}
    </div>
  )
}
