import type { Metadata } from "next";
import { CommandCenter } from "@/components/ops/command-center";

export const metadata: Metadata = { title: "Command center" };

export default function Page() {
  return <CommandCenter />;
}
