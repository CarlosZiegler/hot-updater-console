import { integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

const id = () => text("id").primaryKey();
const userId = () =>
  text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" });
const date = (name: string) => integer(name, { mode: "timestamp_ms" });
const timestamps = () => ({
  createdAt: date("created_at").notNull(),
  updatedAt: date("updated_at").notNull(),
});

export const user = sqliteTable("user", {
  id: id(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: integer("email_verified", { mode: "boolean" }).notNull(),
  image: text("image"),
  ...timestamps(),
});

export const account = sqliteTable("account", {
  id: id(),
  accountId: text("account_id").notNull(),
  providerId: text("provider_id").notNull(),
  userId: userId(),
  accessToken: text("access_token"),
  refreshToken: text("refresh_token"),
  idToken: text("id_token"),
  accessTokenExpiresAt: date("access_token_expires_at"),
  refreshTokenExpiresAt: date("refresh_token_expires_at"),
  scope: text("scope"),
  password: text("password"),
  ...timestamps(),
});

export const session = sqliteTable("session", {
  id: id(),
  expiresAt: date("expires_at").notNull(),
  activeOrganizationId: text("active_organization_id"),
  token: text("token").notNull().unique(),
  userId: userId(),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  ...timestamps(),
});

export const verification = sqliteTable("verification", {
  id: id(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: date("expires_at").notNull(),
  ...timestamps(),
});

export const organization = sqliteTable("organization", {
  id: id(),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  logo: text("logo"),
  createdAt: date("created_at").notNull(),
  metadata: text("metadata"),
});

const organizationId = () =>
  text("organization_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" });

export const member = sqliteTable("member", {
  id: id(),
  organizationId: organizationId(),
  userId: userId(),
  role: text("role").notNull(),
  createdAt: date("created_at").notNull(),
});

export const project = sqliteTable("project", {
  id: id(),
  organizationId: organizationId(),
  name: text("name").notNull(),
  url: text("url").notNull().unique(),
});

export const projectMember = sqliteTable(
  "project_member",
  {
    organizationId: text("organization_id").notNull(),
    projectId: text("project_id").notNull(),
    memberId: text("member_id").notNull(),
  },
  (table) => [primaryKey({ columns: [table.projectId, table.memberId] })],
);

export const invitation = sqliteTable("invitation", {
  id: id(),
  organizationId: organizationId(),
  projectId: text("project_id").notNull(),
  email: text("email").notNull(),
  role: text("role").notNull(),
  status: text("status").notNull(),
  expiresAt: date("expires_at").notNull(),
  createdAt: date("created_at").notNull(),
  inviterId: text("inviter_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
});

export const rateLimit = sqliteTable("rate_limit", {
  id: id(),
  key: text("key").notNull().unique(),
  count: integer("count").notNull(),
  lastRequest: integer("last_request").notNull(),
});
