// Shared user authentication, ban, and email-verification guard for Supabase Edge Functions.

import type { SupabaseClient, User } from "https://esm.sh/@supabase/supabase-js@2";

export const EMAIL_VERIFY_CUTOFF_MS = Date.parse("2026-12-02T00:00:00Z");

export type AuthCheckResult =
  | { ok: true; user: User; userId: string }
  | { ok: false; status: number; error: string; message: string };

export async function verifyAuthenticatedUser(
  admin: SupabaseClient,
  req: Request,
): Promise<AuthCheckResult> {
  const authHeader = req.headers.get("Authorization") ?? "";
  const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  if (!bearer) {
    return { ok: false, status: 401, error: "unauthorized", message: "Missing bearer token" };
  }

  const { data: userData, error: userErr } = await admin.auth.getUser(bearer);
  if (userErr || !userData?.user) {
    return { ok: false, status: 401, error: "unauthorized", message: "Invalid or expired token" };
  }

  const user = userData.user;
  const bannedUntil = (user as { banned_until?: string | null }).banned_until;
  if (bannedUntil && Date.parse(bannedUntil) > Date.now()) {
    return {
      ok: false,
      status: 403,
      error: "account_banned",
      message: "This account has been suspended by an administrator.",
    };
  }

  const createdAtMs = user.created_at ? Date.parse(user.created_at) : 0;
  const authProvider = String(user.app_metadata?.provider ?? "email");
  if (
    authProvider === "email" &&
    Number.isFinite(createdAtMs) &&
    createdAtMs >= EMAIL_VERIFY_CUTOFF_MS &&
    !user.email_confirmed_at
  ) {
    return {
      ok: false,
      status: 403,
      error: "email_not_verified",
      message: "Please confirm your email address to activate your Openmi account.",
    };
  }

  return { ok: true, user, userId: user.id };
}
