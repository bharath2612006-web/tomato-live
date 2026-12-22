"use client";

import { useToast } from "@astryxdesign/core/Toast";
import { useMemo } from "react";
import type { ApiError } from "./api";

/** Short messages after an action. Errors carry the API's error code so they can be looked up. */
export function useNotify() {
  const toast = useToast();
  return useMemo(
    () => ({
      info: (body: string) => void toast({ body }),
      error: (e: unknown) => {
        const { message, code } = e as ApiError;
        void toast({ body: typeof e === "string" ? e : code ? `${message} (${code})` : message, type: "error" });
      },
    }),
    [toast],
  );
}
