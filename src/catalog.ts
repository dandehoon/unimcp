import type { Client, Resource, ResourceTemplateType as ResourceTemplate } from "@modelcontextprotocol/client";
import { SkillsClient, type Skill } from "@modelcontextprotocol/client/ext/skills";
import { log } from "./utils.js";

// What an upstream publishes besides tools: listed once it connects, and again when it says its resources changed.

/** Resources, resource templates and skills (SEP-2640), as the upstream names them. */
export type Content = { resources: Resource[]; templates: ResourceTemplate[]; skills: Skill[] };

export const EMPTY_CONTENT: Content = { resources: [], templates: [], skills: [] };

const SKILL_SCHEME = "skill://";

/** `failures`: the listings that failed, each keeping `previous`'s part. */
export type ContentListing = { content: Content; failures: unknown[] };

type ListContentOptions = { label: string; previous: Content };

/**
 * Each listing apart, so one a server fails (templates it never implemented, say) doesn't cost it the
 * others; throws only when all fail. Bypasses the SDK's response cache: a re-read must reach the server.
 * A server without the capability lists nothing: the SDK answers empty rather than asking it.
 */
export async function listContent(client: Client, { label, previous }: ListContentOptions): Promise<ContentListing> {
  const fresh = { cacheMode: "refresh" } as const;
  const [resources, templates, skills] = await Promise.allSettled([
    client.listResources(undefined, fresh).then((r) => r.resources),
    client.listResourceTemplates(undefined, fresh).then((r) => r.resourceTemplates),
    listSkills(client, label),
  ]);
  const failures = [resources, templates, skills].flatMap((r) => r.status === "rejected" ? [r.reason] : []);
  if (failures.length === 3) throw failures[0];
  const content = {
    resources: resources.status === "fulfilled" ? resources.value : previous.resources,
    templates: templates.status === "fulfilled" ? templates.value : previous.templates,
    skills: skills.status === "fulfilled" ? skills.value : previous.skills,
  };
  return { content, failures };
}

// --- helpers ---

/** Only `skill://` skills: their URIs gain the server's name, which keeps two servers' skills apart. */
async function listSkills(client: Client, label: string): Promise<Skill[]> {
  const { skills, invalid } = await new SkillsClient(client, { skipInvalid: true }).list();
  for (const entry of invalid) log(`${label} invalid skill ${entry.uri ?? `#${entry.index}`} skipped: ${entry.reason}`);
  return skills.filter((skill) => {
    if (skill.uri.startsWith(SKILL_SCHEME)) return true;
    log(`${label} skill ${skill.uri} skipped: not a ${SKILL_SCHEME} URI`);
    return false;
  });
}
