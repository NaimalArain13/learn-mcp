// Reads one company's policy documents from db/policies/<folder>/*.md.
// The file name (without .md) is the document id that citations name, the
// first "# " line is the title, and src/policies.ts splits the numbered rules.
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { splitIntoPassages, type Passage } from "../src/policies.ts";

export const POLICIES_DIR = path.join(import.meta.dirname, "..", "db", "policies");

export interface PolicyFile {
  document_id: string;
  title: string;
  passages: Passage[];
}

export async function readPolicyFolder(folder: string): Promise<PolicyFile[]> {
  if (!/^[a-z0-9-]+$/.test(folder)) throw new Error(`"${folder}" isn't a policy folder name (lower-case letters, digits and hyphens).`);
  const dir = path.join(POLICIES_DIR, folder);
  const files = (await readdir(dir)).filter((f) => f.endsWith(".md")).sort();
  if (files.length === 0) throw new Error(`No .md documents in db/policies/${folder}/.`);
  const docs: PolicyFile[] = [];
  for (const file of files) {
    const text = await readFile(path.join(dir, file), "utf8");
    const split = splitIntoPassages(text);
    if (!split.ok) throw new Error(`db/policies/${folder}/${file}: ${split.message}`);
    const title = /^#\s+(.+)$/m.exec(text)?.[1]?.trim() ?? file.replace(/\.md$/, "");
    docs.push({ document_id: file.replace(/\.md$/, ""), title, passages: split.passages });
  }
  return docs;
}
