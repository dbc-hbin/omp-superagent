import { type Static, Type } from "@sinclair/typebox/type";
import { sha } from "../pr/pr-github-schema";

const strict = { additionalProperties: false } as const;
export const repository = Type.String({
  pattern: "^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?/(?!\\.{1,2}$)[A-Za-z0-9_.-]{1,100}$",
});
const target = { repo: repository, number: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }) };
const path = Type.String({ maxLength: 1024, pattern: "^(?![./])(?!.*(?:/\\.|//|/$|\\s/|/\\s|\\s$))(?!\\s)[^\\\\\\x00-\\x1f\\x7f]+$" });
const digest = Type.String({ pattern: "^[a-f0-9]{64}$" });
const branch = Type.String({ maxLength: 255,
  pattern: "^(?!.*(?:\\.\\.|//|/\\.|\\.lock(?:/|$)|[./]$))[a-zA-Z0-9_][a-zA-Z0-9_./-]*$" });
export const workspaceCheckSchema = Type.Union([
  Type.Object({ kind: Type.Literal("file_sha256"), path, sha256: digest }, strict),
  Type.Object({ kind: Type.Literal("artifact_exists"), path }, strict),
  Type.Object({ kind: Type.Literal("git_remote_contains"), branch, sha }, strict),
]);
export type WorkspaceCheck = Static<typeof workspaceCheckSchema>;

const numeric = "(?:0|[1-9][0-9]*)";
const identifier = "(?:0|[1-9][0-9]*|[0-9]*[a-zA-Z-][a-zA-Z0-9-]*)";
const version = Type.String({ maxLength: 256,
  pattern: "^" + numeric + "\\." + numeric + "\\." + numeric + "(?:-" + identifier + "(?:\\." + identifier + ")*)?$" });
const packageName = Type.String({ maxLength: 214, pattern: "^(?:@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*$" });
export const checkSchema = Type.Union([
  ...workspaceCheckSchema.anyOf,
  Type.Object({ kind: Type.Literal("github_merged"), ...target }, strict),
  Type.Object({ kind: Type.Literal("github_ci"), ...target, sha }, strict),
  Type.Object({ kind: Type.Literal("github_issue_closed"), ...target }, strict),
  Type.Object({ kind: Type.Literal("npm_published"), package: packageName, version }, strict),
  Type.Object({ kind: Type.Literal("native_tool_success"),
    toolCallId: Type.String({ minLength: 1, maxLength: 512, pattern: "^[^\\s\\x00-\\x1f\\x7f]+$" }) }, strict),
]);
export type CompletionCheck = Static<typeof checkSchema>;

// The worker may only confirm a predicate or identify the locally bound GitHub repository.
export const workspaceProofSchema = Type.Union([
  Type.Object({ status: Type.Union([Type.Literal("matched"), Type.Literal("mismatched"), Type.Literal("missing")]) }, strict),
  Type.Object({ status: Type.Literal("origin"), repo: repository }, strict),
]);
export type WorkspaceProof = Static<typeof workspaceProofSchema>;
