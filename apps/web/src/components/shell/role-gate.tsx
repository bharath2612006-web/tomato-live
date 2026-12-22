"use client";

import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Center } from "@astryxdesign/core/Center";
import { FormLayout } from "@astryxdesign/core/FormLayout";
import { Heading } from "@astryxdesign/core/Heading";
import { Spinner } from "@astryxdesign/core/Spinner";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { useState, type ReactNode } from "react";
import { LogoMark } from "@/components/brand/logo";
import type { Role, Session } from "@/lib/api";
import { useNotify } from "@/lib/notify";
import { DEMO_ACCOUNTS, DEMO_PASSWORD, useRoleSession, useSessions } from "@/lib/session";

/** Renders children with the role's session, or a real sign-in form. */
export function RoleGate({ role, children }: { role: Role; children: (s: Session) => ReactNode }) {
  const { ready, session } = useRoleSession(role);
  if (!ready) return <Center minHeight="100svh"><Spinner label="Loading" /></Center>;
  if (!session) return <SignIn role={role} />;
  return <>{children(session)}</>;
}

function SignIn({ role }: { role: Role }) {
  const demo = DEMO_ACCOUNTS.find((a) => a.role === role)!;
  const { login } = useSessions();
  const notify = useNotify();
  const [email, setEmail] = useState(demo.email);
  const [password, setPassword] = useState(DEMO_PASSWORD);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const s = await login(email, password);
      if (s.user.role !== role) notify.info(`Signed in as ${s.user.role.toLowerCase()}. This page needs a ${role.toLowerCase()} account.`);
    } catch (err) {
      notify.error(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Center minHeight="100svh" className="bg-body p-4">
      <Card padding={6} width={400} maxWidth="100%">
        <VStack gap={5}>
          <HStack gap={3} vAlign="center">
            <LogoMark size={36} />
            <VStack gap={0}>
              <Heading level={1} type="display-3">Sign in</Heading>
              <Text color="secondary">This page needs a {role.toLowerCase()} account.</Text>
            </VStack>
          </HStack>
          <form onSubmit={submit}>
            <FormLayout>
              <TextInput label="Email" type="email" autoComplete="username" value={email} onChange={setEmail} isRequired />
              <TextInput label="Password" type="password" autoComplete="current-password" value={password} onChange={setPassword} isRequired />
              <Button type="submit" variant="primary" label="Sign in" isLoading={busy} width="100%" />
            </FormLayout>
          </form>
          <Text type="supporting">The local demo account is filled in for you. It exists only in local and evaluation setups.</Text>
        </VStack>
      </Card>
    </Center>
  );
}
