import { and, eq, inArray, isNotNull, or } from "drizzle-orm";

import type { IdentityDatabase } from "./database";
import { member, organization, project, projectMember } from "./schema";

export type HostProject = {
  database: IdentityDatabase;
  currentProjectId: string;
  baseURL: string;
};

const isSecureOrigin = (value: string) => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && value === url.origin;
  } catch {
    return false;
  }
};

export const loadWorkspace = async (
  { database, currentProjectId, baseURL }: HostProject,
  userId: string,
) => {
  const rows = await database
    .select({
      id: project.id,
      name: project.name,
      organizationId: organization.id,
      organizationName: organization.name,
      url: project.url,
      role: member.role,
    })
    .from(member)
    .innerJoin(organization, eq(member.organizationId, organization.id))
    .innerJoin(project, eq(project.organizationId, organization.id))
    .leftJoin(
      projectMember,
      and(
        eq(projectMember.memberId, member.id),
        eq(projectMember.projectId, project.id),
        eq(projectMember.organizationId, organization.id),
      ),
    )
    .where(
      and(
        eq(member.userId, userId),
        or(
          inArray(member.role, ["owner", "admin"]),
          and(eq(member.role, "member"), isNotNull(projectMember.memberId)),
        ),
      ),
    )
    .orderBy(organization.name, project.name, project.id);

  const current = rows.find((row) => row.id === currentProjectId);
  if (!current || current.url !== baseURL || !isSecureOrigin(current.url)) {
    return null;
  }

  return {
    currentProjectId,
    projects: rows
      .filter(({ url }) => isSecureOrigin(url))
      .map(({ role: _role, ...project }) => project),
    canManageMembers: current.role === "owner" || current.role === "admin",
  };
};
