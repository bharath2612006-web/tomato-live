"use client";

import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Center } from "@astryxdesign/core/Center";
import { Divider } from "@astryxdesign/core/Divider";
import { FormLayout } from "@astryxdesign/core/FormLayout";
import { Heading } from "@astryxdesign/core/Heading";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { LogoMark } from "@/components/brand/logo";
import { ApiError, api, type Role, type Session } from "@/lib/api";
import { googleButton } from "@/lib/google";
import { useMode } from "@/lib/mode";
import { useNotify } from "@/lib/notify";
import { DEMO_ACCOUNTS, DEMO_PASSWORD, useSessions } from "@/lib/session";

type Linking = { credential: string; email: string };

/** What to say at a field that the API refused. The rules themselves are the API's. */
const FIX = { name: "Enter a name of up to 100 characters.", email: "Enter a valid email address.", password: "Use 8 to 200 characters." };
type Problems = Partial<Record<keyof typeof FIX, string>>;

function problemsOf(e: unknown): Problems | null {
  if (!(e instanceof ApiError)) return null;
  if (e.code === "EMAIL_TAKEN") return { email: "This email already has an account. Sign in instead." };
  if (e.code !== "VALIDATION_ERROR") return null;
  const { issues = [] } = e.details as { issues?: Array<{ path: string }> };
  const fields = issues.map((i) => i.path).filter((p): p is keyof typeof FIX => p in FIX);
  return fields.length ? Object.fromEntries(fields.map((f) => [f, FIX[f]])) : null;
}

/** Email and password for every role. Customers can also create an account here, or use Google, which creates it at the first sign-in. */
export function SignIn({ role, own = false, create = false, onDone }: { role: Role; own?: boolean; create?: boolean; onDone?: () => void }) {
  const demo = DEMO_ACCOUNTS.find((a) => a.role === role)!;
  const { login, google, register, privateDemos } = useSessions();
  const notify = useNotify();
  const [email, setEmail] = useState(own ? "" : demo.email);
  const isPrivate = privateDemos.includes(demo.email);
  const demoPassword = own || isPrivate ? "" : DEMO_PASSWORD;
  const [password, setPassword] = useState(demoPassword);
  const [linking, setLinking] = useState<Linking | null>(null);
  const [busy, setBusy] = useState(false);
  const [wantsNew, setWantsNew] = useState(create);
  const creating = wantsNew && !linking; // connecting Google is for an account that exists already
  const [name, setName] = useState("");
  const [problems, setProblems] = useState<Problems>({});
  const at = (field: keyof typeof FIX) => (problems[field] ? { type: "error" as const, message: problems[field] } : undefined);
  /** A field's message goes as soon as the field is edited. */
  const edit = (field: keyof typeof FIX, set: (v: string) => void) => (v: string) => {
    set(v);
    setProblems((p) => ({ ...p, [field]: undefined }));
  };

  /** Between signing in and creating an account. A typed email stays; the demo account is only for signing in. */
  function toggle() {
    const next = !creating;
    const mail = next ? (email === demo.email ? "" : email) : email || (own ? "" : demo.email);
    setWantsNew(next);
    setProblems({});
    setEmail(mail);
    setPassword(!next && mail === demo.email ? demoPassword : "");
  }

  async function run(signIn: () => Promise<Session>) {
    setBusy(true);
    try {
      const s = await signIn();
      if (s.user.role !== role) notify.info(`Signed in as ${s.user.role.toLowerCase()}. This page needs a ${role.toLowerCase()} account.`);
      else onDone?.();
    } finally {
      setBusy(false);
    }
  }

  async function withGoogle(credential: string) {
    try {
      await run(() => google(credential));
    } catch (e) {
      if (!(e instanceof ApiError) || e.code !== "PASSWORD_REQUIRED_TO_LINK") return notify.error(e);
      setPassword("");
      setLinking({ credential, email: (e.details as { email: string }).email });
    }
  }

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (creating) {
      setProblems({});
      return void run(() => register(name.trim(), email, password)).catch((err) => {
        const found = problemsOf(err);
        if (found) setProblems(found);
        else notify.error(err);
      });
    }
    void run(() => (linking ? google(linking.credential, password) : login(email, password))).catch((err) => {
      if (password === DEMO_PASSWORD) setPassword(""); // it is not this account's password: ask, do not offer it again
      notify.error(err);
    });
  }

  return (
    <Center minHeight="100svh" className="bg-body p-4">
      <Card padding={6} width={400} maxWidth="100%">
        <VStack gap={5}>
          <HStack gap={3} vAlign="center">
            <LogoMark size={36} />
            <VStack gap={0}>
              <Heading level={1} type="display-3">{linking ? "Connect Google" : creating ? "Create account" : "Sign in"}</Heading>
              <Text color="secondary">{linking ? linking.email : creating ? "For customers. You can order right away." : own ? "Use your own customer account." : `This page needs ${role === "ADMIN" ? "an" : "a"} ${role.toLowerCase()} account.`}</Text>
            </VStack>
          </HStack>
          {linking && <Text>You already have an account with this email. Enter its password once, and Google will open the same account from now on.</Text>}
          {role === "CUSTOMER" && !linking && <Google onCredential={withGoogle} />}
          <form onSubmit={submit}>
            <FormLayout>
              {creating && <TextInput label="Name" autoComplete="name" autoCapitalize="words" value={name} onChange={edit("name", setName)} status={at("name")} hasAutoFocus isRequired />}
              {!linking && <TextInput label="Email" type="email" autoComplete="username" value={email} onChange={edit("email", setEmail)} status={at("email")} isRequired />}
              <TextInput
                label="Password"
                description={creating ? "At least 8 characters" : undefined}
                type="password"
                autoComplete={creating ? "new-password" : "current-password"}
                value={password}
                onChange={edit("password", setPassword)}
                status={at("password")}
                isRequired
              />
              <Button type="submit" variant="primary" label={linking ? "Connect and sign in" : creating ? "Create account" : "Sign in"} isLoading={busy} width="100%" />
              {role === "CUSTOMER" && !linking && <Button variant="ghost" label={creating ? "I already have an account" : "New here? Create an account"} width="100%" onClick={toggle} />}
              {linking && <Button variant="ghost" label="Back" width="100%" onClick={() => { setLinking(null); setPassword(email === demo.email ? demoPassword : ""); }} />}
            </FormLayout>
          </form>
          {creating && <Text type="supporting">This is a public demo: other testers can see your name and delivery address. Choose a password you don&apos;t use anywhere else.</Text>}
          {!own && !linking && !creating && <Text type="supporting">{isPrivate ? "This site has its own password for this account. Ask its owner, or use another demo app." : "The local demo account is filled in for you. It exists only in local and evaluation setups."}</Text>}
        </VStack>
      </Card>
    </Center>
  );
}

/** Google draws its own button. Without a client id on the server there is nothing to show. */
function Google({ onCredential }: { onCredential: (credential: string) => void }) {
  const options = useQuery({ queryKey: ["auth-options"], queryFn: () => api<{ google_client_id: string | null }>("/api/auth/options"), staleTime: Infinity });
  const dark = useMode().mode === "dark";
  const box = useRef<HTMLDivElement>(null);
  const latest = useRef(onCredential);
  latest.current = onCredential;
  const [failed, setFailed] = useState(false);
  const id = options.data?.google_client_id;

  useEffect(() => {
    if (!id || !box.current) return;
    setFailed(false);
    googleButton(id, box.current, dark, (c) => latest.current(c)).catch(() => setFailed(true));
  }, [id, dark]);

  if (!id) return null;
  return (
    <VStack gap={4}>
      <VStack gap={2}>
        <div ref={box} className="min-h-10" hidden={failed} />
        <Text type="supporting">{failed ? "Google sign-in could not load. A blocker may have stopped it." : "New here? This creates your account."}</Text>
      </VStack>
      <Divider label="or" />
    </VStack>
  );
}
