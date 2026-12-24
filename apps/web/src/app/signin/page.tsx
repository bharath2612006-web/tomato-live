"use client";

import { useRouter } from "next/navigation";
import { SignIn } from "@/components/shell/sign-in";

/** Your own customer account, also while a demo customer is signed in: it takes that session's place. */
export default function SignInPage() {
  const router = useRouter();
  return <SignIn role="CUSTOMER" own onDone={() => router.push("/customer")} />;
}
