import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/client";
import { embed, EmbeddingUnavailableError } from "../embeddings/embed";
import { type ParsedDocument, parsePolicyDocument } from "../embeddings/model";
import { LIMITS, sizeProblem } from "../policies/limits";
import { replacePolicyDocument } from "../policies/store";
import type { TenantContext } from "../tenant";
import { databaseFailure, forbidden, toolError } from "./errors";

// Admins add or replace one of their company's policy documents (step 8,
// prompt 6). The document is split into one passage per numbered rule,
// each passage is embedded with the AI binding, and the old version of the
// document is replaced by the new one in ONE transaction: a search sees
// either the old rules or the new ones, never a mix, and a failure halfway
// leaves the old version in place.
//
// The company is ctx's, from the verified token, as for every tool; the
// role was read from the database on this request, so a demoted admin is
// refused at once.

const AddPolicyDocumentInput = z.strictObject({
  document_id: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,62}$/, "Use lowercase letters, digits and hyphens, such as \"returns\" or \"credit-terms\".")
    .describe("A short name for the document, such as \"discounts\" or \"credit-terms\" (lowercase letters, digits, hyphens). Using an existing name replaces that document."),
  text: z
    .string()
    // A hard cap for the request itself. The real limit (LIMITS) is
    // checked in the handler, so the model gets a clear sentence about it.
    .max(200_000)
    .describe(
      `The whole document as Markdown: a "# Title" first line, optional prose, then numbered rules ("1. ...", "2. ..."), one rule per number. Each rule becomes one searchable passage, cited by its line. At most ${LIMITS.documentChars.toLocaleString("en-US")} characters and ${LIMITS.passages} rules.`,
    ),
});

const AddPolicyDocumentOutput = z.object({
  document_id: z.string(),
  title: z.string(),
  file: z.string().describe("The file name searches cite for this document."),
  replaced: z.boolean().describe("true when an earlier version of this document was replaced; false when it is new."),
  passages: z.number().int().describe("How many rules were stored and can now be searched."),
  lines: z.array(z.number().int()).describe("The line each rule starts on, as search_sales_policy will cite them."),
  model: z.string().describe("The embeddings model used."),
});

type Output = z.infer<typeof AddPolicyDocumentOutput>;

export function registerAddPolicyDocument(server: McpServer, ctx: TenantContext): void {
  server.registerTool(
    "add_policy_document",
    {
      title: "Add or replace a policy document",
      description:
        "Add one of the company's sales policy documents, or replace an existing one with the same document_id, so search_sales_policy can find and cite its rules. Only company admins may use this. The text must start with a \"# Title\" line and hold numbered rules (\"1. ...\"); each rule becomes one searchable passage. Replacing a document removes every rule of the old version, so before calling, show the user the document_id and the text and get their confirmation. Use the user's own text: don't invent or reword rules.",
      inputSchema: AddPolicyDocumentInput,
      outputSchema: AddPolicyDocumentOutput,
      // Writes, and replacing a document deletes its old rules (destructive).
      // Sending the same document twice leaves the same result (idempotent).
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ document_id: documentId, text }) => {
      // 1. The role first, before anything is read, parsed or embedded.
      if (ctx.role !== "admin") return forbidden("add_policy_document", "add or change the company's policy documents");

      // 2. Size and shape, before spending anything on embeddings.
      const tooBig = sizeProblem(text);
      if (tooBig) return toolError(`Document too large: ${tooBig}`);
      let parsed: ParsedDocument;
      try {
        parsed = parsePolicyDocument(text);
      } catch (error) {
        return toolError(`${(error as Error).message} Fix the text and call add_policy_document again.`);
      }
      const tooMany = sizeProblem(text, parsed);
      if (tooMany) return toolError(`Document too large: ${tooMany}`);

      // 3. Embed every rule, outside the transaction (it takes a moment and
      //    needs no data). Nothing has been written yet if this fails.
      let model: string;
      let vectors: number[][];
      try {
        ({ model, vectors } = await embed(parsed.passages.map((p) => p.content)));
      } catch (error) {
        if (error instanceof EmbeddingUnavailableError) {
          return toolError(`${error.message} Nothing was changed. Call add_policy_document again in a few seconds; if it keeps failing, tell the user.`);
        }
        return toolError("Couldn't embed the rules, so nothing was changed. Don't retry; tell the user it failed.");
      }

      // 4. Replace the document in one transaction with the company set.
      const fileName = `${documentId}.md`;
      let outcome: { replaced: boolean } | { limit: number };
      try {
        outcome = await forTenant(ctx, async (db) => {
          const { rows } = await db.query<{ documents: number; exists: boolean }>(
            `SELECT count(*)::int AS documents, coalesce(bool_or(document_id = $2), false) AS exists
               FROM policy_documents WHERE org_id = $1`,
            [ctx.orgId, documentId],
          );
          const { documents, exists } = rows[0]!;
          if (!exists && documents >= LIMITS.documentsPerCompany) return { limit: documents };
          await replacePolicyDocument(db, { orgId: ctx.orgId, documentId, fileName, text, parsed, model, vectors, updatedBy: ctx.userId });
          return { replaced: exists };
        });
      } catch (error) {
        return databaseFailure("save the policy document (nothing was changed)", error);
      }
      if ("limit" in outcome) {
        return toolError(
          `The company already has ${outcome.limit} policy documents, the most allowed. Replace an existing document (use its document_id) instead of adding a new one, or merge two documents.`,
        );
      }

      // Who changed which document, never its text.
      console.log(
        JSON.stringify({ event: "policy_document_saved", orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId, documentId, passages: parsed.passages.length, replaced: outcome.replaced, model }),
      );

      const result: Output = {
        document_id: documentId,
        title: parsed.title,
        file: fileName,
        replaced: outcome.replaced,
        passages: parsed.passages.length,
        lines: parsed.passages.map((p) => p.line),
        model,
      };
      const verb = outcome.replaced ? "Replaced" : "Added";
      return {
        content: [{ type: "text", text: `${verb} "${parsed.title}" (${fileName}): ${result.passages} rules, now searchable with search_sales_policy, starting on lines ${result.lines.join(", ")}.` }],
        structuredContent: result,
      };
    },
  );
}
