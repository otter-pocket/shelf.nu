# Seeding a Preset User (No Email Flow) 👤

This guide documents **why** it can be hard to create a usable login on a fresh
Shelf.nu install, the **investigation** that traced the root cause through the
source, and the **tooling** added to fix it: a one-command seeder that creates a
ready-to-login user without sending any email.

> **TL;DR**
>
> ```bash
> pnpm webapp:seed:preset-user -- --email you@example.com --password "Sup3rSecret" \
>   --first-name Carlos --last-name Virreira
> ```
>
> Then log in at `http://localhost:3000/login` with that email + password. No
> OTP, no signup-confirmation email, no team invite, no SMTP required.

---

## The Problem 🧩

On a fresh, default-configured install, **you can't easily get a working login**:

1. **`/join` (signup) confirmation email never arrives** — even though the
   `/login` "Continue with OTP" email did arrive (at first).
2. **Team invites** (Settings → Team) require the app's own SMTP to be
   configured, which the default `.env` does not have.

This guide focuses on (1) and the workaround for getting a login without any
email at all. For the SMTP side of (2), see [App Configuration](./app-configuration.md).

---

## Investigation Log 🔍

The following is the actual path taken through the codebase, preserved so the
reasoning is reproducible.

### Step 1 — Where is the login code?

Two locations own authentication:

- **Routes:** `apps/webapp/app/routes/_auth+/`
  - `login.tsx` (email + password, plus "Continue with OTP")
  - `join.tsx` (signup)
  - `otp.tsx`, `send-otp.tsx`, `resend-otp.tsx` (OTP)
  - `oauth.callback.tsx`, `sso-login.tsx`, `forgot-password.tsx`,
    `logout.tsx`, `accept-invite.$inviteId.tsx`, `_auth.tsx` (layout)
- **Business logic:** `apps/webapp/app/modules/auth/`
  - `service.server.ts` (the core — Supabase Auth calls, sessions)
  - `mappers.server.ts`, `components/`

### Step 2 — Is signup disabled by default?

Checked the `DISABLE_SIGNUP` flag:

- `apps/webapp/app/utils/env.ts:297` → `DISABLE_SIGNUP` defaults to **`false`**.
- `apps/webapp/app/config/shelf.config.ts:17` → `disableSignup: DISABLE_SIGNUP || false`.

So signup is **enabled** by default. Disabled signup was **not** the cause.

### Step 3 — Does "add a user" go through email?

Team invites do. `apps/webapp/app/modules/invite/service.server.ts:289` always
calls `sendEmail(...)` with a JWT invite link — there is **no non-email path**.
And the app's SMTP env vars are required but unset by default
(`apps/webapp/app/utils/env.ts:177–183`): `SMTP_HOST`, `SMTP_PORT`, `SMTP_FROM`
have **no** `allowEmpty`. So invites can't deliver on a default install.

> This is the app's **own** SMTP (`apps/webapp/app/emails/transporter.server.ts`,
> nodemailer), used for invites, booking notices, etc. It is **separate** from
> Supabase Auth email (below).

### Step 4 — Why does OTP email arrive but `/join` email doesn't?

Traced both flows to Supabase Auth — **neither uses the app's SMTP**:

| Screen                       | Method            | Source                               | Supabase email template |
| ---------------------------- | ----------------- | ------------------------------------ | ----------------------- |
| `/login` → Continue with OTP | `signInWithOtp()` | `modules/auth/service.server.ts:281` | Magic Link / OTP        |
| `/join` → signup             | `signUp()`        | `modules/auth/service.server.ts:95`  | Confirm signup          |

`/join`'s action (`routes/_auth+/join.tsx:122–126`) calls
`signUpWithEmailPass()` then redirects to `/otp?mode=confirm_signup`.

Since **both** are sent by Supabase, only one failing pointed at **Supabase's
project-level email**, not the app.

### Step 5 — Root cause: Supabase built-in email rate limit ⏱️

The user reported: **the first 2 OTP emails arrived, then nothing.**

Supabase Cloud's **built-in** email sender is limited to **~2 emails per hour**,
counted **across all templates** (OTP + signup-confirm + reset combined) for the
whole project. The first two OTP sends consumed the hourly quota, so the
subsequent `/join` confirmation was silently dropped. It's not an OTP-vs-signup
asymmetry — it's first-come-first-served against a tiny shared budget.

**Verification:** Supabase Dashboard → Authentication → Logs shows
`429 / email rate limit exceeded`.

**Permanent fix:** configure **Custom SMTP** in Supabase
(Dashboard → Authentication → Emails → SMTP Settings). Resend/SendGrid/Mailgun/
SES all work. Built-in email is for development only.

### Step 6 — A better idea: a preset user with no email at all 💡

Rather than fight the email quota for local dev, create a **pre-confirmed**
user directly. Investigated how the app provisions users:

- `modules/auth/service.server.ts:19` — `createEmailAuthAccount()` calls
  `auth.admin.createUser({ email_confirm: true })` → a confirmed Supabase auth
  account **with no email sent**.
- `modules/user/service.server.ts:648` — `createUser()` creates the Prisma
  `User` **plus** a "Personal" organization, default categories, an owner
  `TeamMember`, and asset-index settings (only when `!disableSignup`).
- `modules/user/service.server.ts:1258` — `createUserAccountForTesting()`
  already chains both, but **swallows errors** (`.catch(() => null)`).

**Key finding — auto-provisioning is OTP-only:**

- `routes/_auth+/otp.tsx:92–99` — on OTP verify, if no Prisma `User` exists, the
  app **auto-creates** it via `createUser()`.
- `routes/_auth+/login.tsx:125–140` — **password** login does **not**
  auto-create; it calls `signInWithEmail()` then `getSelectedOrganization()`,
  which assumes the Prisma `User` already exists.

> **Consequence:** Creating only a Supabase auth account (e.g. via the Dashboard
> "Add user") is **not enough** — password login fails because the Prisma `User`
> is missing. Both halves are required.

### Step 7 — Can a standalone script import the app's service functions?

The existing `scripts/seed-reporting-demo.ts` deliberately avoids app modules
(it uses `@shelf/database` directly), so this was uncertain. Probed it:

1. `npx tsx /tmp/_probe.ts` importing `~/modules/user/service.server` →
   **resolved** (the `~/` alias works via `tsconfig.json`); only failed on
   missing env (`SESSION_SECRET`, `NODE_ENV`).
2. With `dotenv -e ../../.env` + `NODE_ENV=development` → printed `IMPORT_OK`. ✅

So app service functions **can** be driven from a script.

### Step 8 — Two real pitfalls hit while wiring it up ⚠️

1. **`@markdoc/markdoc` ESM/CJS interop crash.**
   Importing `generateUniqueUsername` from `~/modules/user/utils.server`
   transitively loads `app/utils/md.ts`, which does
   `import { parse, transform } from "@markdoc/markdoc"`. Because
   `apps/webapp/package.json` is `"type": "module"`, tsx loads files as **ESM**,
   and the named import against that CJS module fails:
   `SyntaxError: ... does not provide an export named 'parse'`.

   **Fix (two parts):**

   - Don't import `utils.server`. Replace `generateUniqueUsername` with a local
     helper built on the lightweight `randomUsernameFromEmail`
     (`app/utils/user.ts:7`) plus a DB uniqueness check.
   - Name the script **`.cts`** (CommonJS). A `.cts` probe inside `apps/webapp`
     loaded the whole graph fine, because CJS `require` interop handles the
     markdoc module. The package script points at `seed-preset-user.cts`.

2. **`email_exists` — the orphaned auth account.**
   First real run failed with `AuthApiError: A user with this email address has
already been registered` (`status: 422`, `code: 'email_exists'`). The email
   existed in Supabase `auth.users` (leftover from an earlier OTP attempt) but
   had **no** Prisma `User` — so the script's Prisma-only duplicate check passed,
   yet Supabase rejected the create.

   **Fix:** mirror what the app does during invite acceptance.
   `modules/auth/service.server.ts:55` `confirmExistingAuthAccount(email,
password)` looks up the existing `auth.users` row, resets its password, and
   confirms it. On `email_exists`, the seeder now repairs the account instead of
   failing — making it **idempotent**.

3. **`signup_method` — onboarding silently strands the user.** _(the big one)_
   After logging in, the user reached `/onboarding`, pressed **Submit**, and
   then **no navigation happened** — stuck on the same screen, even though the
   data saved. See the dedicated section below.

---

## ⚠️ The `signup_method` Gotcha (why onboarding strands preset users)

This is the subtlest issue, and the reason the seeder does more than create rows.

### Symptom

Log in as a freshly-seeded preset user → land on `/onboarding` → fill the form →
press **Submit**. The request succeeds (the DB shows `onboarded: true`), but the
browser **never navigates** to `/assets` or anywhere else. It just sits there.

### Root cause

The onboarding action keys its behaviour off the Supabase auth user's
`user_metadata.signup_method`:

- `routes/_welcome+/onboarding.tsx:246` —
  `userSignedUpWithPassword = authUser.user_metadata.signup_method === "email-password"`.
- The normal signup path sets it: `signUpWithEmailPass()` passes
  `options.data.signup_method = "email-password"`
  (`modules/auth/service.server.ts:100`).
- **But `auth.admin.createUser()` does NOT set it.** So an admin-created
  (preset) account has `signup_method = null` →
  `userSignedUpWithPassword = false`.

When the app thinks the user has **no** password, Submit runs the password-**reset**
branch (`onboarding.tsx:404–440`):

1. `updateUser({ ...password })` → `updateAccountPassword()` →
   `auth.admin.updateUserById(id, { password })`. Per the inline comment
   (`modules/auth/service.server.ts:379`), **this invalidates the current
   Supabase session.**
2. The action then calls `signInWithEmail()` to mint a **new** session and
   `context.setSession(...)`.
3. It redirects to `/welcome` (→ `/assets` when premium is off).

The DB write in step 1 is why `onboarded` flips to `true`. But the
session teardown/re-create straddling the redirect leaves the browser without a
valid session cookie, so the post-redirect page can't authenticate and the user
appears frozen on `/onboarding`.

### Diagnosis that confirmed it

A throwaway query showed the exact fingerprint:

```text
USER: { onboarded: true, firstName: "...", lastName: "..." }   # action DID run
AUTH: { signup_method: null, confirmed: true }                 # the trigger
```

`onboarded: true` (action completed) + `signup_method: null` (took the
password-reset branch) = stranded.

### Fix (in the seeder)

Two changes so preset users never enter that branch:

1. **Stamp the metadata.** After ensuring the auth account, set
   `user_metadata.signup_method = "email-password"` via
   `auth.admin.updateUserById`. Now `userSignedUpWithPassword = true`, so Submit
   skips the password-reset/session-destroy path entirely.
2. **Skip onboarding when possible.** If `--first-name` **and** `--last-name`
   are supplied, mark the Prisma `User` `onboarded: true`. Login then lands
   directly on `/assets` — onboarding never runs.

> **Note for app maintainers:** this is a latent rough edge in the onboarding
> flow itself — _any_ admin-created or externally-provisioned account (not just
> this seeder) hits it. A more robust app-side fix would be to treat “user
> already has a password” (independent of `signup_method`) as the signal, or to
> re-issue the session cookie atomically with the redirect.

---

## The Solution 🛠️

### Files added / changed

| File                                       | Change                                   |
| ------------------------------------------ | ---------------------------------------- |
| `apps/webapp/scripts/seed-preset-user.cts` | **New** seeder script                    |
| `apps/webapp/package.json`                 | Added `seed:preset-user` script          |
| `package.json` (root)                      | Added `webapp:seed:preset-user` shortcut |

### What the script does

```text
parse args (--email, --password, [--first-name], [--last-name])
  │
  ├─ db.user.findFirst({ email })          # Prisma user present? → upsert, don't fail
  │
  ├─ createEmailAuthAccount(email, pwd)    # Supabase admin, email_confirm:true
  │     └─ on email_exists (422):
  │          confirmExistingAuthAccount(email, pwd)   # repair: reset pwd + confirm
  │
  ├─ admin.updateUserById(id, {            # ← the signup_method fix
  │     user_metadata: { signup_method: "email-password" } })
  │
  └─ existing?
       ├─ yes → db.user.update({ firstName?, lastName?, onboarded? })
       └─ no  → createUser({ userId, email, username, firstName?, lastName? })
                # Prisma User + Personal org + categories + owner member + index settings
                + onboarded:true when both names given
```

### Idempotency / upsert matrix

| State of the email          | Behaviour                                                                   |
| --------------------------- | --------------------------------------------------------------------------- |
| Brand-new everywhere        | Create auth account + Prisma user + stamp `signup_method`                   |
| In Supabase only (orphaned) | **Repair**: reset password + confirm + create Prisma user + stamp           |
| Has a Prisma `User` too     | **Update**: reset password + refresh name/`onboarded` + stamp (re-runnable) |

Passing `--first-name` **and** `--last-name` additionally marks the user
`onboarded`, so login skips onboarding and lands on `/assets`. This also makes
the script a **repair tool** for a user already stranded by the `signup_method`
gotcha above — just re-run it with the same email.

### Why `.cts` (important) 📌

`apps/webapp` is `"type": "module"`, so tsx treats scripts as ESM, and a
transitive `@markdoc/markdoc` import breaks under ESM named-export interop. The
`.cts` extension forces CommonJS loading, where it works. This is documented
inline in the script header so it isn't "fixed" back to `.ts` later.

---

## Usage 📖

```bash
# Minimal — user completes the (now working) onboarding once
pnpm webapp:seed:preset-user -- --email you@example.com --password "Sup3rSecret"

# Recommended — marks the user onboarded; login lands straight on /assets
pnpm webapp:seed:preset-user -- --email you@example.com --password "Sup3rSecret" \
  --first-name Carlos --last-name Virreira

# Repair a user stranded on /onboarding (re-run with the same email; safe)
pnpm webapp:seed:preset-user -- --email you@example.com --password "Sup3rSecret" \
  --first-name Carlos --last-name Virreira

# Help
pnpm webapp:seed:preset-user -- --help
```

> **Stuck on `/onboarding` with no navigation?** Re-run the command with
> `--first-name` and `--last-name` (as above), then **log out / clear cookies**
> and log in again. The seeder resets the password, stamps `signup_method`, and
> marks the user onboarded, so you land directly on `/assets`. See
> [The `signup_method` Gotcha](#️-the-signup-method-gotcha-why-onboarding-strands-preset-users).

Requirements:

- A valid `.env` at the **monorepo root** with `SUPABASE_URL`,
  `SUPABASE_SERVICE_ROLE`, and `DATABASE_URL`/`DIRECT_URL`.
- `NODE_ENV` is set by the package script (`cross-env NODE_ENV=development`); you
  don't need to set it yourself.

On success it prints the login email/password and the generated username.

---

## Two Email Systems — Don't Confuse Them ✉️

| System                    | Sends                               | Configured by                    | Affects                 |
| ------------------------- | ----------------------------------- | -------------------------------- | ----------------------- |
| **Supabase Auth**         | OTP, signup-confirm, password reset | Supabase Dashboard → Custom SMTP | `/login` OTP, `/join`   |
| **App SMTP** (nodemailer) | Team invites, booking notices, etc. | `.env` `SMTP_*` vars             | Settings → Team invites |

The preset-user seeder bypasses **both** by using the Supabase **admin** API
(`email_confirm: true`), so it needs neither configured.

---

## Recommendations 🧭

- **Local dev / CI:** use `webapp:seed:preset-user`. No email infra needed.
- **Real signups/OTP to work:** configure **Custom SMTP in Supabase** to lift
  the ~2/hour built-in limit.
- **Team invites to work:** configure the **app's** `SMTP_*` vars in `.env`
  (see [App Configuration](./app-configuration.md)). Note the `.env.example`
  `SMTP_FROM` line has the closing quote misplaced — wrap the whole value:
  `SMTP_FROM="Your Name <noreply@yourdomain>"`.

---

## See Also 🔗

- [Supabase Setup](./supabase-setup.md)
- [Local Development](./local-development.md)
- [App Configuration](./app-configuration.md)
- Script source: `apps/webapp/scripts/seed-preset-user.cts`
