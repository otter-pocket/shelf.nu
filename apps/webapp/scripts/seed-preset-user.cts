/**
 * Preset User Seeder
 *
 * Creates a ready-to-login user without going through any email-based flow
 * (no OTP, no signup-confirmation email, no team invite). Useful for local
 * development and CI where the Supabase built-in email service is rate-limited
 * (2 emails/hour) and no custom SMTP is configured.
 *
 * It performs the same two writes the app does on a normal OTP first-login,
 * but driven from the Supabase admin API so no email is ever sent:
 *
 *   1. `createEmailAuthAccount()` → Supabase `auth.admin.createUser` with
 *      `email_confirm: true` (a pre-confirmed auth account + password).
 *   2. `createUser()` → the Prisma `User` row plus a "Personal" organization,
 *      default categories, owner team-member, and asset-index settings.
 *
 * Both halves are required: a Supabase auth account alone (e.g. one made in the
 * Dashboard) has no matching Prisma `User`, so password login fails downstream.
 *
 * Idempotent upsert. If the email already exists — as an "orphaned" auth
 * account (e.g. an earlier OTP attempt), and/or as a Prisma `User` — the script
 * repairs it: resets the password, confirms the account, and creates/updates
 * the Prisma `User` instead of failing. Safe to re-run.
 *
 * It also sets `user_metadata.signup_method = "email-password"` on the auth
 * account. Without it, the onboarding screen treats the user as password-less
 * and runs a password-RESET on Submit, which destroys the session and can
 * strand the user on /onboarding (see the inline `why:` note in `main`).
 *
 * Pass `--first-name` AND `--last-name` to also mark the user `onboarded`, so
 * login lands straight on /assets and skips onboarding entirely.
 *
 * Unlike `createUserAccountForTesting` (which swallows errors and returns
 * `null`), this script calls the underlying helpers directly so real failures
 * (duplicate email, bad service-role key, DB error) surface with their cause.
 *
 * Invocation (local dev, from monorepo root):
 *   pnpm webapp:seed:preset-user -- --email you@example.com --password "Sup3rSecret"
 *   pnpm webapp:seed:preset-user -- --email you@example.com --password "Sup3rSecret" \
 *     --first-name Carlos --last-name Virreira
 *
 * Design notes:
 * - Uses the real app service functions via the `~/` path alias — tsx resolves
 *   it from `tsconfig.json`. `NODE_ENV` must be set (the package script does).
 * - Lives as `.cts` (CommonJS) on purpose: `apps/webapp` is `"type": "module"`,
 *   and under ESM tsx the transitive `@markdoc/markdoc` import (a CJS module)
 *   fails its named-export interop. `.cts` forces CJS loading, where it works.
 * - With `--first-name`/`--last-name` the user is marked onboarded and skips
 *   the onboarding step; without them they complete it once. No email either way.
 *
 * @see {@link file://./../app/routes/_welcome+/onboarding.tsx} — the signup_method branch
 * @see {@link file://./../app/modules/auth/service.server.ts} — createEmailAuthAccount
 * @see {@link file://./../app/modules/user/service.server.ts} — createUser
 * @see {@link file://./../app/utils/user.ts} — randomUsernameFromEmail
 */

import { db } from "~/database/db.server";
import { getSupabaseAdmin } from "~/integrations/supabase/client";
import {
  confirmExistingAuthAccount,
  createEmailAuthAccount,
} from "~/modules/auth/service.server";
import { createUser } from "~/modules/user/service.server";
import { randomUsernameFromEmail } from "~/utils/user";

/** Parsed command-line options for the seeder. */
type PresetUserOptions = {
  email: string;
  password: string;
  firstName?: string;
  lastName?: string;
};

const USAGE = `
Create a ready-to-login user with no email flow (no OTP / no invite).

Usage:
  pnpm webapp:seed:preset-user -- --email <email> --password <password> [options]

Required:
  --email <email>          Email address for the new user
  --password <password>    Password (min 8 characters)

Optional:
  --first-name <name>      Pre-fill first name (otherwise set during onboarding)
  --last-name <name>       Pre-fill last name
  --help                   Show this message
`;

/** Sentinel thrown by {@link parseArgs} when the user passed `--help`. */
class HelpRequested extends Error {}

/**
 * Detects Supabase's "email already registered" rejection (HTTP 422 /
 * `email_exists`), walking the `cause` chain since the app wraps the raw
 * `AuthApiError` in a `ShelfError`.
 *
 * @param error - The error thrown by `createEmailAuthAccount`
 * @returns `true` if the auth account already exists in Supabase
 */
function isEmailExistsError(error: unknown): boolean {
  let current: unknown = error;
  // Walk up to a few levels of `cause` to find the underlying AuthApiError.
  for (let depth = 0; depth < 5 && current; depth++) {
    if (typeof current === "object" && current !== null) {
      const e = current as {
        code?: unknown;
        status?: unknown;
        cause?: unknown;
      };
      if (e.code === "email_exists" || e.status === 422) {
        return true;
      }
      current = e.cause;
    } else {
      break;
    }
  }
  return false;
}

/**
 * Generates a `username` that is not already taken in the `User` table.
 *
 * Mirrors what the app does on OTP first-login but without importing
 * `~/modules/user/utils.server` (which transitively pulls `@markdoc/markdoc`,
 * a module that fails to load under a plain tsx script). Retries on the rare
 * random-suffix collision.
 *
 * @param email - Used as the human-readable base of the username
 * @returns A username unique within the `User` table
 * @throws {Error} If a unique username can't be found after several attempts
 */
async function generateUniqueUsername(email: string): Promise<string> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const candidate = randomUsernameFromEmail(email);
    const taken = await db.user.findFirst({
      where: { username: candidate },
      select: { id: true },
    });
    if (!taken) {
      return candidate;
    }
  }
  throw new Error("Could not generate a unique username — please retry.");
}

/**
 * Parses `process.argv` into typed seeder options.
 *
 * @returns The validated options
 * @throws {HelpRequested} If `--help` was passed
 * @throws {Error} If a required flag is missing or invalid
 */
function parseArgs(argv: string[]): PresetUserOptions {
  const args = argv.slice(2);
  const get = (flag: string): string | undefined => {
    const i = args.indexOf(flag);
    return i !== -1 ? args[i + 1] : undefined;
  };

  if (args.includes("--help") || args.includes("-h")) {
    throw new HelpRequested();
  }

  const email = get("--email")?.trim().toLowerCase();
  const password = get("--password");
  const firstName = get("--first-name")?.trim();
  const lastName = get("--last-name")?.trim();

  if (!email || !email.includes("@")) {
    throw new Error("`--email` is required and must be a valid email address.");
  }
  if (!password || password.length < 8) {
    throw new Error(
      "`--password` is required and must be at least 8 characters."
    );
  }

  return { email, password, firstName, lastName };
}

/**
 * Creates the pre-confirmed auth account + Prisma user, or exits with a clear
 * error if the email is already taken or a Supabase/DB write fails.
 */
async function main() {
  let options: PresetUserOptions;
  try {
    options = parseArgs(process.argv);
  } catch (cause) {
    if (cause instanceof HelpRequested) {
      // eslint-disable-next-line no-console
      console.log(USAGE);
      process.exit(0);
    }
    // eslint-disable-next-line no-console
    console.error(`\n❌ ${(cause as Error).message}\n${USAGE}`);
    process.exit(1);
  }

  const { email, password, firstName, lastName } = options;

  // Pre-existing Prisma user (by email) → we upsert rather than fail, so the
  // script doubles as a "repair my stuck preset user" tool.
  const existing = await db.user.findFirst({
    where: { email },
    select: { id: true, username: true },
  });

  // eslint-disable-next-line no-console
  console.log(
    `\n🌱 ${existing ? "Updating" : "Creating"} preset user "${email}"...`
  );

  // 1) Ensure a pre-confirmed Supabase auth account with this password.
  //
  // The email can already exist in `auth.users` (an earlier OTP/signup attempt,
  // or a prior run). In that case Supabase rejects the create with
  // `email_exists`; we repair the existing account instead (reset password +
  // confirm) so the script is idempotent.
  let authUserId: string;
  let repairedAuth = false;
  try {
    const authAccount = await createEmailAuthAccount(email, password);
    authUserId = authAccount.id;
  } catch (cause) {
    if (!isEmailExistsError(cause)) {
      throw cause;
    }
    const confirmed = await confirmExistingAuthAccount(email, password);
    if (!confirmed) {
      throw cause;
    }
    authUserId = confirmed.id;
    repairedAuth = true;
  }

  // 2) Mark the account as a password signup.
  //
  // why: the onboarding action (routes/_welcome+/onboarding.tsx) keys off
  // `user_metadata.signup_method`. When it's missing (the default for
  // admin-created accounts), the app thinks the user has no password and runs
  // the password-RESET branch on Submit — which invalidates the current
  // Supabase session (auth/service.server.ts updateAccountPassword) and can
  // strand the user on /onboarding with no navigation. Setting this makes
  // onboarding treat them as a password user and skip that branch.
  await getSupabaseAdmin().auth.admin.updateUserById(authUserId, {
    user_metadata: { signup_method: "email-password" },
  });

  // When a full name is supplied there's nothing left to collect, so mark the
  // user onboarded and let them land straight on /assets after login.
  const onboarded = Boolean(firstName && lastName);

  // 3) Upsert the Prisma user (+ "Personal" org, categories, owner member,
  // asset-index settings on create).
  let username: string;
  if (existing) {
    if (existing.id !== authUserId) {
      throw new Error(
        `Prisma user id (${existing.id}) does not match the Supabase auth id ` +
          `(${authUserId}) for "${email}". Manual cleanup needed.`
      );
    }
    const updated = await db.user.update({
      where: { id: existing.id },
      data: {
        ...(firstName ? { firstName } : {}),
        ...(lastName ? { lastName } : {}),
        ...(onboarded ? { onboarded: true } : {}),
      },
      select: { username: true },
    });
    username = updated.username;
  } else {
    username = await generateUniqueUsername(email);
    await createUser({
      userId: authUserId,
      email,
      username,
      firstName,
      lastName,
    });
    if (onboarded) {
      await db.user.update({
        where: { id: authUserId },
        data: { onboarded: true },
        select: { id: true },
      });
    }
  }

  // eslint-disable-next-line no-console
  console.log(
    [
      existing
        ? `\n✅ Preset user updated${repairedAuth ? " (password reset)" : ""}.`
        : repairedAuth
        ? `\n✅ Preset user ready (repaired an existing Supabase auth account; password reset).`
        : `\n✅ Preset user created.`,
      `   email:    ${email}`,
      `   password: ${password}`,
      `   username: ${username}`,
      firstName || lastName
        ? `   name:     ${[firstName, lastName].filter(Boolean).join(" ")}`
        : `   name:     (set during first-login onboarding)`,
      onboarded
        ? `   onboarded: yes — login lands directly on /assets`
        : `   onboarded: no — first login completes the short onboarding step`,
      `\n   Log in at http://localhost:3000/login with the email + password above.\n`,
    ].join("\n")
  );
}

main()
  .catch((cause) => {
    // eslint-disable-next-line no-console
    console.error("\n❌ Failed to create preset user:\n", cause);
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.$disconnect();
  });
