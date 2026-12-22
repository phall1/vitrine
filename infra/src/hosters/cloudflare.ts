// cloudflare hoster: Worker + D1 + R2 + custom domain (+ optional content
// hostname and Cloudflare Access login federation), one-shot on any account.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import {
  accessEnabled,
  accessIncludeRules,
  defaultAdmins,
  originFromDomain,
  parseList,
  vitrineAccessApps,
  vitrineWorkerEnv,
} from "../../../packages/shared/src/hosting.ts";
import { bootstrapToken } from "../bootstrap.ts";
import { defineHoster, type HostInput } from "../hosting.ts";

export const CLOUDFLARE_ENV = [
  "VITRINE_DOMAIN",
  "VITRINE_CONTENT_DOMAIN",
  "VITRINE_ACCESS_EMAILS",
  "VITRINE_ACCESS_DOMAINS",
  "VITRINE_ACCESS_TEAM_DOMAIN",
  "VITRINE_ACCESS_BYPASS",
  "VITRINE_ADMINS",
  "VITRINE_TRUST_IDENTITY_HEADER",
] as const;

export const cloudflareHoster = defineHoster({
  name: "cloudflare",
  description: "Worker + D1 + R2 + custom domain + Access login federation on Cloudflare.",
  env: CLOUDFLARE_ENV,
  deploy: (input: HostInput) =>
    Effect.gen(function* () {
      const appDomain = process.env.VITRINE_DOMAIN;
      const contentDomain = process.env.VITRINE_CONTENT_DOMAIN;
      const accessEmails = parseList(process.env.VITRINE_ACCESS_EMAILS);
      const accessDomains = parseList(process.env.VITRINE_ACCESS_DOMAINS);
      const accessOn = accessEnabled({ emails: accessEmails, domains: accessDomains });
      const teamDomain = process.env.VITRINE_ACCESS_TEAM_DOMAIN?.trim();
      const bypassPaths = process.env.VITRINE_ACCESS_BYPASS === undefined
        ? undefined
        : parseList(process.env.VITRINE_ACCESS_BYPASS);
      const admins = defaultAdmins(process.env.VITRINE_ADMINS, accessEmails);
      const trustIdentityHeader = process.env.VITRINE_TRUST_IDENTITY_HEADER?.trim() || undefined;

      if (accessOn && !appDomain) {
        return yield* Effect.die(new Error("VITRINE_DOMAIN is required to put Cloudflare Access in front of the app"));
      }
      if (accessOn && !teamDomain) {
        return yield* Effect.die(
          new Error(
            "VITRINE_ACCESS_TEAM_DOMAIN is required when VITRINE_ACCESS_EMAILS or VITRINE_ACCESS_DOMAINS is set " +
              "(your Zero Trust team domain, e.g. acme.cloudflareaccess.com)",
          ),
        );
      }

      const db = yield* Cloudflare.D1.Database("DB", {
        migrations: input.migrationsDir ? { dir: input.migrationsDir } : undefined,
      });
      const blobs = yield* Cloudflare.R2.Bucket("Blobs");
      const token = yield* bootstrapToken;

      const apps = accessOn
        ? vitrineAccessApps({
            hostname: appDomain!,
            emails: accessEmails,
            domains: accessDomains,
            bypassPaths,
          })
        : undefined;

      // Humans sign in through Cloudflare Access. Policies live inline on the app, so
      // the deploy token only needs Access Apps and Policies Edit (like phux ops).
      const access = apps
        ? yield* Cloudflare.Access.Application("Access", {
            type: "self_hosted",
            name: apps.allow.name,
            domain: apps.allow.domain,
            ...(apps.allow.destinations ? { destinations: apps.allow.destinations } : {}),
            sessionDuration: apps.allow.sessionDuration,
            appLauncherVisible: apps.allow.appLauncherVisible,
            autoRedirectToIdentity: apps.allow.autoRedirectToIdentity,
            policies: apps.allow.policies.map((p) => ({
              name: p.name,
              decision: p.decision,
              include: p.include.map((rule) => (rule === "everyone" ? ("everyone" as const) : rule)),
            })),
          })
        : undefined;

      // Agent/machine clients use bearer tokens and artifact content is sandboxed, so
      // those paths bypass the Access login while still resolving the browser's
      // CF_Authorization cookie to an email on the server. More specific paths win.
      const bypassApp = apps?.bypass;
      const bypass = bypassApp
        ? yield* Cloudflare.Access.Application("AccessBypass", {
            type: "self_hosted",
            name: bypassApp.name,
            destinations: bypassApp.destinations,
            sessionDuration: bypassApp.sessionDuration,
            appLauncherVisible: bypassApp.appLauncherVisible,
            autoRedirectToIdentity: bypassApp.autoRedirectToIdentity,
            policies: bypassApp.policies.map((p) => ({
              name: p.name,
              decision: p.decision,
              include: p.include.map((rule) => (rule === "everyone" ? ("everyone" as const) : rule)),
            })),
          })
        : undefined;

      const appOrigin = appDomain ? originFromDomain(appDomain) : undefined;
      const contentOrigin = contentDomain ? originFromDomain(contentDomain) : undefined;
      const worker = yield* Cloudflare.Worker("Server", {
        main: input.serverEntry,
        compatibility: { date: input.compatibility.date, flags: [...input.compatibility.flags] },
        env: {
          DB: db,
          BLOBS: blobs,
          BOOTSTRAP_TOKEN: token,
          ...vitrineWorkerEnv({
            appOrigin,
            contentOrigin,
            admins,
            accessTeamDomain: access ? teamDomain : undefined,
            trustIdentityHeader,
          }),
          ...(access ? { ACCESS_AUD: access.aud } : {}),
          BEHIND_CLOUDFLARE: "1",
        },
        ...(appDomain
          ? { domain: { name: appDomain, ...(contentDomain ? { aliases: [contentDomain] } : {}) } }
          : {}),
      });

      return {
        hoster: "cloudflare",
        url: worker.url,
        appOrigin: appOrigin ?? "(workers.dev; set VITRINE_DOMAIN)",
        contentOrigin: contentOrigin ?? "(none; sandboxed same-origin)",
        database: db.databaseName,
        bucket: blobs.bucketName,
        access: access
          ? {
              applicationId: access.applicationId,
              aud: access.aud,
              teamDomain,
              bypass: bypass ? bypass.applicationId : "(disabled)",
              signIn: appOrigin,
            }
          : "(disabled; set VITRINE_ACCESS_EMAILS or VITRINE_ACCESS_DOMAINS)",
        admins: admins.length ? admins : "(none; bootstrap token only)",
        bootstrapToken: "bun run --cwd infra token:cloudflare",
      };
    }),
});

// Keep accessIncludeRules re-exported for external stack authors importing through this module.
export { accessIncludeRules };
