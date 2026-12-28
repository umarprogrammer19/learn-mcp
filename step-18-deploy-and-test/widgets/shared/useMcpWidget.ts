import { useCallback, useEffect, useState } from "react";
import { useApp, useDocumentTheme, useHostStyleVariables } from "@modelcontextprotocol/ext-apps/react";

export interface ToolResultLike {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content?: Array<{ type?: string; text?: string }>;
}

export function useMcpWidget<TData extends Record<string, unknown>>(appName: string) {
  const [data, setData] = useState<TData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [safeAreaInsets, setSafeAreaInsets] = useState<{
    top?: number;
    right?: number;
    bottom?: number;
    left?: number;
  }>();

  const applyToolResult = useCallback((result: ToolResultLike | undefined) => {
    if (!result) return;
    if (result.isError) {
      const msg = result.content?.[0]?.text ?? "Tool call failed.";
      setError(msg);
      return;
    }
    setError(null);
    if (result.structuredContent) {
      setData(result.structuredContent as TData);
    } else if (result.content?.[0]?.text) {
      try {
        setData(JSON.parse(result.content[0].text) as TData);
      } catch {
        // Non-JSON text fallback ignored when structuredContent is absent
      }
    }
  }, []);

  const { app, isConnected, error: connectError } = useApp({
    appInfo: { name: appName, version: "0.1.0" },
    capabilities: {},
    onAppCreated: (created) => {
      created.ontoolresult = (params) => {
        applyToolResult(params as ToolResultLike);
      };
      created.onhostcontextchanged = (ctx) => {
        if (ctx.safeAreaInsets) setSafeAreaInsets(ctx.safeAreaInsets);
      };
    },
  });

  useHostStyleVariables(app);
  const theme = useDocumentTheme();

  useEffect(() => {
    if (theme === "light" || theme === "dark") {
      document.documentElement.setAttribute("data-theme", theme);
    }
  }, [theme]);

  useEffect(() => {
    const ctx = app?.getHostContext();
    if (ctx?.safeAreaInsets) setSafeAreaInsets(ctx.safeAreaInsets);
  }, [app, isConnected]);

  const callTool = useCallback(
    async <TRes extends Record<string, unknown> = TData>(
      name: string,
      args: Record<string, unknown>,
    ): Promise<TRes | null> => {
      if (!app) {
        setError("MCP host is not connected.");
        return null;
      }
      setBusy(true);
      setError(null);
      try {
        const res = (await app.callServerTool({ name, arguments: args })) as ToolResultLike;
        if (res?.isError) {
          setError(res.content?.[0]?.text ?? `${name} failed.`);
          return null;
        }
        const payload = (res?.structuredContent ?? null) as TRes | null;
        return payload;
      } catch (err) {
        setError(err instanceof Error ? err.message : `Failed to call ${name}.`);
        return null;
      } finally {
        setBusy(false);
      }
    },
    [app],
  );

  return {
    app,
    isConnected,
    data,
    setData,
    busy,
    error: error ?? connectError?.message ?? null,
    setError,
    safeAreaInsets,
    callTool,
    applyToolResult,
  };
}
