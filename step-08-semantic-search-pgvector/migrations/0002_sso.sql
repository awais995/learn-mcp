-- Adds the ssoProvider table for the @better-auth/sso plugin, generated with
--   npm run auth:generate -- --output migrations/0002_sso.sql

create table "ssoProvider" ("id" text not null primary key, "issuer" text not null, "oidcConfig" text, "samlConfig" text, "userId" text not null references "user" ("id") on delete cascade, "providerId" text not null unique, "organizationId" text, "domain" text not null, "domainVerified" integer);