// The tenant module: one tenant context per request, the router that picks
// each company's database, and the helpers that put the company into every
// name and message. See TENANCY.md.
export { type Role, type TenantContext, type Tier, tenantFromAuthInfo } from "./context";
export { DEDICATED_DATABASES, type DedicatedDatabase, isDedicatedDatabase } from "./databases";
export { parseEnvelope, TenantEnvelope, tenantKey, tenantObjectName, toEnvelope } from "./names";
export { resolveTenant, type TenantResolution, toRole } from "./resolve";
export { connectionStringFor, type TenantRoute, TenantRoutingError } from "./router";
