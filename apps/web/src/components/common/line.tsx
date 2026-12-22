import { HStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import type { ReactNode } from "react";

/** A label with its value on the right, as on a receipt. */
export function Line({ label, value, isStrong = false }: { label: string; value: ReactNode; isStrong?: boolean }) {
  return (
    <HStack hAlign="between" vAlign="center" gap={3}>
      <Text color={isStrong ? "primary" : "secondary"} weight={isStrong ? "semibold" : "normal"} maxLines={1}>{label}</Text>
      {typeof value === "string" ? <Text weight={isStrong ? "semibold" : "normal"} hasTabularNumbers>{value}</Text> : value}
    </HStack>
  );
}
