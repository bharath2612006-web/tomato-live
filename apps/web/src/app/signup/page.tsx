"use client";

import { useRouter } from "next/navigation";
import { SignIn } from "@/components/shell/sign-in";

/** A new customer account. */
export default function SignUpPage() {
  const router = useRouter();
  return <SignIn role="CUSTOMER" own create onDone={() => router.push("/customer")} />;
}
