import { APIError } from "better-auth/api";
import { organization } from "better-auth/plugins/organization";
import { and, eq } from "drizzle-orm";

import { project, projectMember } from "./schema";
import { loadWorkspace, type HostProject } from "./workspace";

export const projectOrganizations = (host: HostProject) =>
  organization({
    allowUserToCreateOrganization: false,
    requireEmailVerificationOnInvitation: true,
    schema: {
      invitation: {
        additionalFields: {
          projectId: { type: "string", required: true, input: false },
        },
      },
    },
    organizationHooks: {
      async beforeCreateInvitation({ invitation }) {
        if (invitation.role !== "member") throw new APIError("FORBIDDEN");
        return { data: { projectId: host.currentProjectId } };
      },
      async beforeAcceptInvitation({ invitation }) {
        if (invitation.projectId !== host.currentProjectId || invitation.role !== "member") {
          throw new APIError("FORBIDDEN");
        }
        // A recipient has no workspace yet. Check the host against the project registry.
        const [registered] = await host.database
          .select({ id: project.id })
          .from(project)
          .where(
            and(
              eq(project.id, host.currentProjectId),
              eq(project.organizationId, invitation.organizationId),
              eq(project.url, host.baseURL),
            ),
          );
        if (!registered) throw new APIError("FORBIDDEN");
      },
      async afterAcceptInvitation({ member }) {
        await host.database.insert(projectMember).values({
          organizationId: member.organizationId,
          memberId: member.id,
          projectId: host.currentProjectId,
        });
      },
      async beforeCancelInvitation({ invitation }) {
        if (invitation.projectId !== host.currentProjectId) throw new APIError("FORBIDDEN");
      },
      async beforeRemoveMember({ member }) {
        if (member.role !== "member") throw new APIError("FORBIDDEN");
      },
    },
  });

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// The organization plugin also exposes mutation routes that do not belong in
// the console, including role changes. Expose only the operations used here.
export const allowsOrganizationRequest = async (
  request: Request,
  host: HostProject,
  userId: string,
  allowsEmail: (email: string) => boolean,
) => {
  const { pathname, searchParams } = new URL(request.url);
  const post = request.method === "POST";
  if (
    post &&
    (request.headers.get("origin") !== host.baseURL ||
      request.headers.get("content-type")?.split(";")[0] !== "application/json")
  ) {
    return false;
  }

  if (post && pathname === "/api/auth/organization/accept-invitation") return true;
  const workspace = await loadWorkspace(host, userId);
  if (!workspace?.canManageMembers) return false;
  const current = workspace.projects.find(({ id }) => id === host.currentProjectId);
  if (!current) return false;

  if (request.method === "GET") {
    return (
      (pathname === "/api/auth/organization/list-members" ||
        pathname === "/api/auth/organization/list-invitations") &&
      searchParams.size === 1 &&
      searchParams.get("organizationId") === current.organizationId
    );
  }
  if (!post) return false;
  if (pathname === "/api/auth/organization/cancel-invitation") return true;

  const body = await request
    .clone()
    .json()
    .catch(() => null);
  if (!isObject(body) || body.organizationId !== current.organizationId) return false;
  if (pathname === "/api/auth/organization/invite-member") {
    return (
      body.role === "member" &&
      !body.resend &&
      typeof body.email === "string" &&
      allowsEmail(body.email)
    );
  }
  return pathname === "/api/auth/organization/remove-member";
};
