// The sentences Axyon uses to refuse a page. A refusal has no mark of its own in the page (ErrorNote
// shows every kind of error the same way), so these are whole sentences, matched as written. A page
// that merely says "owner" or "ask" is not a refusal. Add a sentence here when the app gains one.
const SENTENCES = [
  // The API's answer (services/permissions.ts and others), shown by ErrorNote.
  /Your role does not allow you to [^.]+\./,
  /Your role does not allow adding files (?:here|to projects)\./,
  /Only the (?:company )?owner(?:, or [^.]+?,)? (?:can|adds or changes|brings in|approves|links or unlinks) [^.]+(?:\.|$)/,
  /Only people (?:allowed to|who approve) [^.]+\./,
  /You can’t see payments(?!\w)/,
  /(?:Your employee record|That [a-z]+(?: [a-z]+)?|[A-Z][a-z]+(?: [a-z]+){0,2}) was not found(?!\w)/,
  // The page gate (web, lib/access.ts), and the API's words where the company holds no goods.
  /Your role can’t [^.]+\. Ask your company admin if you need to\./,
  /This company doesn’t sell or hold goods, so it has no stock or purchase orders\./,
  // The web app's own.
  /Your role doesn’t include [^.]+\. Ask your company admin\./,
  /Your role can’t make what this step brings in\. Ask the company owner\./,
  /Only your company’s owners and admins can [^.]+\./,
  /Your role can’t raise requests\. Ask your company admin if you need to\./,
  /Your role can’t write help articles\. Ask your company admin if you need to\./,
  /Your role does not show clients’ requests, and none is assigned to you\./,
  /You can see bills but not record them\./,
  /Your account isn’t linked to an employee record here\./,
];

export const isRefusal = (text) => SENTENCES.some((s) => s.test(text));
